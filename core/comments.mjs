import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, clip, newId, now, writeAtomic } from './util.mjs';

export const MAX_TEXT = 4000, MAX_LINE = 2000, MAX_COMMENTS = 200;
export const MAX_MESSAGE = 400000;   // the longest message hub.send takes

// The lines of one file's unified patch, with the line numbers each side gives them.
export function patchLines(patch) {
  const rows = [];
  let a = 0, b = 0, inHunk = false;
  const lines = String(patch || '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { a = +hunk[1]; b = +hunk[2]; inHunk = true; continue; }
    if (!inHunk || line.startsWith('\\')) continue;
    if (line.startsWith('+')) rows.push({ type: '+', text: line.slice(1), b: b++ });
    else if (line.startsWith('-')) rows.push({ type: '-', text: line.slice(1), a: a++ });
    else rows.push({ type: ' ', text: line.slice(1), a: a++, b: b++ });
  }
  return rows;
}

// Where a line stands in the diff as it is now: the text on `side` at `line` of `path`, or undefined.
// A CRLF file keeps its \r in the patch; it is no part of the text.
const lineOf = row => clip(row.text.replace(/\r$/, ''), MAX_LINE);
function lookup(files, path, side, line) {
  const row = files.get(path)?.find(entry => side === 'old' ? entry.type === '-' && entry.a === line : entry.type !== '-' && entry.b === line);
  return row ? lineOf(row) : undefined;
}
// The line next to it on the same side, as far as this file's diff shows one; empty at an edge.
function neighbour(files, path, side, line) {
  const row = files.get(path)?.find(entry => side === 'old' ? entry.type !== '+' && entry.a === line : entry.type !== '-' && entry.b === line);
  return row ? lineOf(row) : '';
}
const index = diff => new Map((diff.files || []).map(file => [file.path, patchLines(file.patch)]));

const bad = (message, status = 400) => new HttpError(status, message);
function exactly(body, allowed) {
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw bad('Unknown field "' + key.slice(0, 40) + '".');
}
function textOf(value) {
  if (typeof value !== 'string') throw bad('The comment must be text.');
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text) throw bad('Write a comment first.');
  if (text.length > MAX_TEXT) throw bad('That comment is too long. Keep it under ' + MAX_TEXT + ' characters.', 413);
  if (text.includes('\0')) throw bad('The comment cannot contain a null character.');
  return text;
}
function pathOf(value) {
  if (typeof value !== 'string' || !value || value.length > 1000 || /[\u0000-\u001f\\]/.test(value)) throw bad('Give the file path as it appears in the diff.');
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split('/').some(part => part === '..' || part === '.' || part === '')) {
    throw bad('The file path must be inside the project, with no "..".');
  }
  return value;
}

// Comments on lines of a session's diff are kept with the session, in its data folder.
// A comment keeps the text of its line and of the lines just before and after it; unless all three are still
// there, at that line number, it is outdated. Comments saved without neighbours are judged by their line alone.
export function createComments({ store, get, leaving, diff, send }) {
  const file = id => join(store.sessionDir(id), 'comments.json');
  const read = id => {
    try { if (existsSync(file(id))) { const data = JSON.parse(readFileSync(file(id), 'utf8')); if (Array.isArray(data.comments)) return data.comments; } } catch { /* unreadable: start empty */ }
    return [];
  };
  const write = (id, comments) => writeAtomic(file(id), JSON.stringify({ version: 1, comments }, null, 2), 0o600);
  const alive = id => { const session = get(id); if (session.gone) throw bad('That session no longer exists.', 404); return session; };

  const outdated = (current, { path, side, line, lineText, before, after }) => lookup(current, path, side, line) !== lineText ||
    (typeof before === 'string' && typeof after === 'string' && (neighbour(current, path, side, line - 1) !== before || neighbour(current, path, side, line + 1) !== after));

  async function list(id) {
    get(id);
    const comments = read(id);
    if (!comments.length) return { comments: [] };
    const current = index(await diff(id));
    return { comments: comments.map(comment => ({ ...comment, outdated: outdated(current, comment) })) };
  }

  async function create(id, body) {
    get(id);
    exactly(body, ['path', 'side', 'line', 'text']);
    const path = pathOf(body.path);
    if (body.side !== 'old' && body.side !== 'new') throw bad('The side must be "old" or "new".');
    if (!Number.isInteger(body.line) || body.line < 1 || body.line > 10_000_000) throw bad('The line must be a whole number of 1 or more.');
    const text = textOf(body.text);
    const current = index(await diff(id));
    const lineText = lookup(current, path, body.side, body.line);
    alive(id);
    if (lineText === undefined) throw bad('That line is not in the current diff. Refresh the changes and try again.', 409);
    const comments = read(id);
    if (comments.length >= MAX_COMMENTS) throw bad('This session has ' + MAX_COMMENTS + ' comments already. Send or delete some first.', 409);
    const comment = { id: newId('c_'), path, side: body.side, line: body.line, lineText, text, createdAt: now(), updatedAt: now(),
      before: neighbour(current, path, body.side, body.line - 1), after: neighbour(current, path, body.side, body.line + 1) };
    write(id, [...comments, comment]);
    return { ...comment, outdated: false };
  }

  function edit(id, commentId, body) {
    alive(id);
    exactly(body, ['text']);
    const text = textOf(body.text);
    const comments = read(id), found = comments.find(entry => entry.id === commentId);
    if (!found) throw bad('That comment no longer exists.', 404);
    Object.assign(found, { text, updatedAt: now() });
    write(id, comments);
    return found;
  }

  function remove(id, commentId) {
    alive(id);
    const comments = read(id);
    if (!comments.some(entry => entry.id === commentId)) throw bad('That comment no longer exists.', 404);
    write(id, comments.filter(entry => entry.id !== commentId));
    return { ok: true };
  }

  const sending = new Set();   // sessions whose comments are being sent now

  // One message: per file, each commented line quoted, then the comment. Outdated comments only when asked for.
  async function sendAll(id, body) {
    const session = get(id);
    exactly(body, ['includeOutdated']);
    if (body.includeOutdated !== undefined && typeof body.includeOutdated !== 'boolean') throw bad('includeOutdated must be true or false.');
    leaving(session);
    if (sending.has(id)) throw bad('These comments are already being sent.', 409);
    // Only a message that starts a turn at once is sure to arrive: a queued one is lost when the queue is dropped.
    const working = () => { if (session.busy) throw bad('The agent is working. Wait for it to finish, or stop it, then send the comments.', 409); };
    working();
    sending.add(id);
    try {
      const { comments } = await list(id);
      const chosen = comments.filter(comment => body.includeOutdated || !comment.outdated);
      if (!chosen.length) throw bad(comments.length ? 'Every comment is outdated. Tick "include outdated comments" to send them anyway.' : 'There are no comments to send.', 409);
      const text = compose(chosen);
      if (text.length > MAX_MESSAGE) throw bad('These comments make a message of ' + text.length.toLocaleString('en-US') + ' characters, ' + (text.length - MAX_MESSAGE).toLocaleString('en-US') +
        ' over the limit of ' + MAX_MESSAGE.toLocaleString('en-US') + '. Delete or shorten some comments, then send again.', 413);
      working();   // the agent may have started while the diff was read
      send(id, text);
      // send() checked the session; only now are the sent comments removed. One edited or added meanwhile is kept.
      const sent = new Map(chosen.map(comment => [comment.id, comment]));
      write(id, read(id).filter(comment => { const was = sent.get(comment.id); return !was || was.updatedAt !== comment.updatedAt || was.text !== comment.text; }));
      return { sent: chosen.length, skipped: comments.length - chosen.length, session: session.meta };
    } finally { sending.delete(id); }
  }

  return { list, create, edit, remove, send: sendAll };
}

export function compose(comments) {
  const byFile = new Map();
  for (const comment of comments) byFile.set(comment.path, [...(byFile.get(comment.path) || []), comment]);
  const out = ['I reviewed your changes and have comments on specific lines. Each one quotes the line it is about, then my comment. Please address them.'];
  for (const [path, list] of [...byFile].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    out.push('', 'File: ' + path);
    for (const comment of [...list].sort((a, b) => a.side.localeCompare(b.side) || a.line - b.line)) {
      out.push((comment.side === 'old' ? 'Removed line (line ' + comment.line + ' before your change)' : 'Line ' + comment.line) + (comment.outdated ? ' (this line has changed since I wrote the comment)' : '') + ':');
      out.push(...comment.lineText.split('\n').map(line => '> ' + line));
      out.push('Comment: ' + comment.text.split('\n').join('\n  '), '');
    }
    if (out.at(-1) === '') out.pop();
  }
  return out.join('\n');
}
