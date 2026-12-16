import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, clip, newId, now, writeAtomic } from './util.mjs';

export const MAX_TEXT = 4000, MAX_LINE = 2000, MAX_COMMENTS = 200;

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
function lookup(files, path, side, line) {
  const file = files.get(path);
  if (!file) return undefined;
  const row = file.find(entry => side === 'old' ? entry.type === '-' && entry.a === line : entry.type !== '-' && entry.b === line);
  return row ? clip(row.text, MAX_LINE) : undefined;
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
// A comment keeps the text of its line; when the diff no longer has that text there, it is outdated.
export function createComments({ store, get, leaving, diff, send }) {
  const file = id => join(store.sessionDir(id), 'comments.json');
  const read = id => {
    try { if (existsSync(file(id))) { const data = JSON.parse(readFileSync(file(id), 'utf8')); if (Array.isArray(data.comments)) return data.comments; } } catch { /* unreadable: start empty */ }
    return [];
  };
  const write = (id, comments) => writeAtomic(file(id), JSON.stringify({ version: 1, comments }, null, 2), 0o600);
  const alive = id => { const session = get(id); if (session.gone) throw bad('That session no longer exists.', 404); return session; };

  async function list(id) {
    get(id);
    const comments = read(id);
    if (!comments.length) return { comments: [] };
    const current = index(await diff(id));
    return { comments: comments.map(comment => ({ ...comment, outdated: lookup(current, comment.path, comment.side, comment.line) !== comment.lineText })) };
  }

  async function create(id, body) {
    get(id);
    exactly(body, ['path', 'side', 'line', 'text']);
    const path = pathOf(body.path);
    if (body.side !== 'old' && body.side !== 'new') throw bad('The side must be "old" or "new".');
    if (!Number.isInteger(body.line) || body.line < 1 || body.line > 10_000_000) throw bad('The line must be a whole number of 1 or more.');
    const text = textOf(body.text);
    const lineText = lookup(index(await diff(id)), path, body.side, body.line);
    alive(id);
    if (lineText === undefined) throw bad('That line is not in the current diff. Refresh the changes and try again.', 409);
    const comments = read(id);
    if (comments.length >= MAX_COMMENTS) throw bad('This session has ' + MAX_COMMENTS + ' comments already. Send or delete some first.', 409);
    const comment = { id: newId('c_'), path, side: body.side, line: body.line, lineText, text, createdAt: now(), updatedAt: now() };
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

  // One message: per file, each commented line quoted, then the comment. Outdated comments only when asked for.
  async function sendAll(id, body) {
    const session = get(id);
    exactly(body, ['includeOutdated']);
    if (body.includeOutdated !== undefined && typeof body.includeOutdated !== 'boolean') throw bad('includeOutdated must be true or false.');
    leaving(session);
    const { comments } = await list(id);
    const chosen = comments.filter(comment => body.includeOutdated || !comment.outdated);
    if (!chosen.length) throw bad(comments.length ? 'Every comment is outdated. Tick "include outdated comments" to send them anyway.' : 'There are no comments to send.', 409);
    send(id, compose(chosen));
    // send() checked the session; only now are the sent comments removed, and any added meanwhile are kept.
    const sent = new Set(chosen.map(comment => comment.id));
    write(id, read(id).filter(comment => !sent.has(comment.id)));
    return { sent: chosen.length, skipped: comments.length - chosen.length, session: session.meta };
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
