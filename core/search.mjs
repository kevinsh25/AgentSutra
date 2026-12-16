import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { redact } from './secrets.mjs';
import { HttpError } from './util.mjs';

// Searching the transcripts on disk. Only what a person would look for is read: session titles, prompts, agent
// replies and tool titles. Thinking and tool output are skipped. Each request reads a bounded amount, one
// session at a time, and says when it stopped early.
export const LIMITS = { min: 2, max: 200, words: 8, file: 4 * 1024 * 1024, total: 48 * 1024 * 1024, keyWord: 6, results: 30, snippets: 3, around: 60, width: 170, ms: 2500 };

let running = 0;

export function parseQuery(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (text.length < LIMITS.min) throw new HttpError(400, 'Type at least ' + LIMITS.min + ' characters to search.');
  if (text.length > LIMITS.max) throw new HttpError(400, 'That search is longer than ' + LIMITS.max + ' characters. Shorten it.');
  const words = [...new Set(fold(text).split(' '))];
  if (words.length > LIMITS.words) throw new HttpError(400, 'Use at most ' + LIMITS.words + ' words in a search.');
  return words;
}

// Lower case that never changes the length of the text, so positions found in it hold for the original.
function fold(text) {
  const low = text.toLowerCase();
  if (low.length === text.length) return low;
  return Array.from(text, char => { const one = char.toLowerCase(); return one.length === char.length ? one : char; }).join('');
}

// Where the words occur in a text, as merged [start, end] pairs.
function marks(folded, words) {
  const found = [];
  for (const word of words) {
    for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + word.length)) found.push([at, at + word.length]);
  }
  found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const mark of found) {
    const last = merged.at(-1);
    if (last && mark[0] <= last[1]) last[1] = Math.max(last[1], mark[1]); else merged.push([...mark]);
  }
  return merged;
}

function snippet(item, words) {
  const folded = fold(item.text);
  const first = Math.min(...words.map(word => { const at = folded.indexOf(word); return at < 0 ? Infinity : at; }));
  const start = Math.max(0, first - LIMITS.around);
  const raw = item.text.slice(start, start + LIMITS.width);
  const text = raw.replace(/\s+/g, ' ').trim();
  return { itemId: item.id, kind: item.kind, text, before: start > 0, after: start + LIMITS.width < item.text.length, marks: marks(fold(text), words) };
}

// The searchable items of one transcript: the last snapshot of each id wins, as when the transcript is loaded.
// Saved keys are removed first, so what is searched, sliced and shown is the redacted text.
function itemsOf(text, keys) {
  const order = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!item || typeof item.id !== 'string') continue;
    const body = item.type === 'user' || item.type === 'assistant' ? item.text : item.type === 'tool' ? String(item.title || '').split('\n')[0] : '';
    order.set(item.id, { id: item.id, kind: item.type, text: typeof body === 'string' ? redact(body, ...keys) : '' });
  }
  return [...order.values()].filter(item => item.text);
}

async function readHead(path, room) {
  let handle;
  try { handle = await open(path, 'r'); } catch { return { text: '', bytes: 0, cut: false }; }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, LIMITS.file, room);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    const cut = size > length;
    if (cut) text = text.slice(0, text.lastIndexOf('\n') + 1);   // the last line may be half there
    return { text, bytes: bytesRead, cut };
  } finally { await handle.close(); }
}

// sessions: metas, newest first is not required. dir(id) is the transcript folder of a session.
export async function searchSessions({ query, sessions, dir, projects, agents, keys = [] }) {
  const words = parseQuery(query);
  // Whether a word matches must not tell anything about a saved key: a word that is part of one matches nothing.
  const folds = keys.filter(key => typeof key === 'string' && key.length >= 4).map(fold);
  const guessing = words.some(word => word.length >= LIMITS.keyWord && folds.some(key => key.includes(word)));
  if (running >= 4) throw new HttpError(429, 'Other searches are still running. Try again in a moment.');
  running++;
  try {
    const started = Date.now();
    const list = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    const out = { query: words.join(' '), results: [], scanned: 0, total: list.length, truncated: false, reason: '', partial: 0 };
    let room = LIMITS.total;
    for (const meta of guessing ? [] : list) {
      if (out.results.length >= LIMITS.results) { out.truncated = true; out.reason = 'results'; break; }
      if (room <= 0) { out.truncated = true; out.reason = 'bytes'; break; }
      if (Date.now() - started > LIMITS.ms) { out.truncated = true; out.reason = 'time'; break; }
      const file = await readHead(join(dir(meta.id), 'items.jsonl'), room);
      room -= file.bytes;
      out.scanned++;
      if (file.cut) out.partial++;
      const title = redact(String(meta.title || ''), ...keys);
      const items = itemsOf(file.text, keys);
      const seen = new Set(words.filter(word => fold(title).includes(word)));
      const hits = [];
      for (const item of items) {
        const folded = fold(item.text);
        const here = words.filter(word => folded.includes(word));
        if (!here.length) continue;
        for (const word of here) seen.add(word);
        hits.push({ item, count: here.length, order: hits.length });
      }
      if (seen.size === words.length) {
        const best = hits.sort((a, b) => b.count - a.count || a.order - b.order).slice(0, LIMITS.snippets).sort((a, b) => a.order - b.order);
        out.results.push({
          id: meta.id, title, titleMarks: marks(fold(title), words), projectId: meta.projectId,
          project: projects.find(project => project.id === meta.projectId)?.name || '', provider: meta.provider,
          agent: agents.get(meta.provider) || meta.provider, updatedAt: meta.updatedAt, archived: !!meta.archived,
          partial: file.cut || undefined, snippets: best.map(hit => snippet(hit.item, words))
        });
      }
      await new Promise(done => setImmediate(done));   // let other requests through between sessions
    }
    return out;
  } finally { running--; }
}
