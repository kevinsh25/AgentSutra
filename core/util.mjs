import { randomBytes } from 'node:crypto';
import { accessSync, constants, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

export const VERSION = '2.0.0-alpha.1';

export const now = () => Date.now();
export const newId = (prefix = '') => prefix + randomBytes(6).toString('hex');
export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function clip(value, max = 20000) {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7), tail = max - head;
  return text.slice(0, head) + '\n… ' + (text.length - max) + ' characters hidden …\n' + text.slice(-tail);
}

// Write to a sibling file first so a crash never leaves a half-written document.
export function writeAtomic(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, text, { mode });
    renameSync(temp, path);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* nothing to remove */ }
    throw error;
  }
}

export function isDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

// Find an executable the way a shell would, without starting one.
export function which(command, env = process.env) {
  if (!command) return null;
  const windows = process.platform === 'win32';
  const extensions = windows ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  const candidates = [];
  if (isAbsolute(command) || /[/\\]/.test(command)) candidates.push(resolve(command));
  else for (const dir of (env.PATH || env.Path || '').split(delimiter)) if (dir) candidates.push(join(dir, command));
  for (const base of candidates) {
    for (const ext of windows && !extname(base) ? extensions : ['']) {
      const file = base + ext;
      try {
        accessSync(file, windows ? constants.F_OK : constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

export function slug(text, max = 28) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'task';
}

export function titleFrom(text, max = 64) {
  const line = String(text).trim().split('\n').find(l => l.trim()) || 'New session';
  const clean = line.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// A session folder can be reached through a link (/var on macOS, short names on
// Windows) while agents report real paths. Both spellings of the folder count.
const reals = new Map();
function spellings(folder) {
  if (!reals.has(folder)) {
    let real = folder;
    try { real = realpathSync.native(folder); } catch { /* not on disk: only the given spelling */ }
    if (reals.size > 500) reals.clear();
    reals.set(folder, real);
  }
  return new Set([folder, reals.get(folder)]);
}

// The path relative to the folder, or null when it lies outside. '' is the folder itself.
export function relativeIn(folder, path) {
  if (typeof path !== 'string' || !path || !folder) return null;
  for (const base of spellings(folder)) {
    const rel = relative(base, path);
    if (!rel.startsWith('..') && !isAbsolute(rel)) return rel;
  }
  return null;
}

// How a path an agent reports is shown: relative to the session folder when it is inside.
export const shortPath = (folder, path) => (typeof path === 'string' ? relativeIn(folder, path) || path : '');
