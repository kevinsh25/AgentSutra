import { lstatSync, openSync, closeSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { HttpError, isDirectory } from './util.mjs';

// The read-only file view of a session: a listing of one folder at a time and the content of one file.
// Every path is relative to the session's folder. It is resolved with realpath and must still be inside that folder,
// so `..`, an absolute path and a symlink that leaves the folder all end the same way: refused. Nothing in a reply
// holds an absolute path. The folder AgentSutra keeps its own data in is refused even when a symlink leads there.
export const LIST_LIMIT = 2000;          // entries shown for one folder
export const TEXT_LIMIT = 512 * 1024;    // bytes of a text file shown
export const IMAGE_LIMIT = 10 * 1024 * 1024;
const SNIFF = 8000;                      // bytes looked at to tell text from binary

// Pictures a browser can show safely as an image. The type sent is taken from this table and never from the file,
// and the first bytes must match it. SVG is left out on purpose: it can carry script, so it is shown as text.
const IMAGES = {
  png: { type: 'image/png', magic: bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpg: { type: 'image/jpeg', magic: bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  jpeg: { type: 'image/jpeg', magic: bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  gif: { type: 'image/gif', magic: bytes => ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1')) },
  webp: { type: 'image/webp', magic: bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP' },
  bmp: { type: 'image/bmp', magic: bytes => bytes.subarray(0, 2).toString('latin1') === 'BM' },
  ico: { type: 'image/x-icon', magic: bytes => bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0 }
};
const extensionOf = name => /\.([A-Za-z0-9]+)$/.exec(name)?.[1].toLowerCase() || '';

// Control characters other than newline and tab, and text-direction or zero-width characters, are shown as
// \uXXXX so a file cannot reorder or hide what the person reads.
const ODD = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;
const show = text => text.replace(/\r\n/g, '\n').replace(ODD, char => '\\u' + char.codePointAt(0).toString(16).padStart(4, '0').toUpperCase());

const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)); };
const segments = path => path.split(sep).filter(Boolean);
const hidden = rel => segments(rel).some(part => part.toLowerCase() === '.git');   // Git's own folder, or the file that points to it

export function createFiles({ store, get }) {
  const dataRoot = () => { try { return realpathSync.native(store.root); } catch { return null; } };

  // The session's folder, and the real path of `wanted` inside it. `link` tells whether the path itself is a symlink.
  function locate(id, wanted) {
    const { meta } = get(id);
    if (meta.closed || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so there are no files to show.');
    if (wanted === undefined || wanted === null) wanted = '';
    if (typeof wanted !== 'string' || wanted.length > 4096 || wanted.includes('\0')) throw new HttpError(400, 'That is not a path inside the session folder.');
    const outside = new HttpError(403, 'That path is outside the session folder.');
    let root;
    try { root = realpathSync.native(meta.cwd); } catch { throw new HttpError(409, 'This session\'s folder cannot be read.'); }
    const clean = wanted.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
    if (clean.includes('..') || /^[A-Za-z]:/.test(wanted) || wanted.startsWith('/') || wanted.startsWith('\\') || isAbsolute(wanted)) throw outside;
    const rel = clean.join('/');
    if (hidden(clean.join(sep))) throw new HttpError(403, 'Git\'s own folder is not shown.');
    const joined = join(root, ...clean);
    let link = false, real;
    try { link = lstatSync(joined).isSymbolicLink(); real = realpathSync.native(joined); } catch (error) { throw new HttpError(404, error.code === 'EACCES' ? 'That cannot be read.' : 'That file or folder does not exist.'); }
    if (!inside(root, real)) throw outside;
    const data = dataRoot();
    if (data && inside(data, real) && !inside(data, root)) throw new HttpError(403, 'AgentSutra\'s own data folder is not shown.');
    if (hidden(relative(root, real))) throw new HttpError(403, 'Git\'s own folder is not shown.');
    return { root, real, rel, link };
  }

  // What a link in a listing is: a folder or a file when it stays inside the session folder, otherwise a plain link.
  function linkKind(root, path) {
    try {
      const real = realpathSync.native(path);
      if (!inside(root, real) || hidden(relative(root, real))) return null;
      const data = dataRoot();
      if (data && inside(data, real) && !inside(data, root)) return null;
      const stat = statSync(real);
      return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
    } catch { return null; }
  }

  function list(id, wanted) {
    const { root, real, rel } = locate(id, wanted);
    let names;
    try { names = readdirSync(real, { withFileTypes: true }); } catch { throw new HttpError(rel ? 400 : 409, rel ? 'That is not a folder, or it cannot be read.' : 'The session folder cannot be read.'); }
    const entries = [];
    const data = dataRoot(), guard = data && !inside(data, root);   // the data folder is not listed where it sits inside a project
    for (const entry of names) {
      if (entry.name.toLowerCase() === '.git') continue;
      const path = join(real, entry.name);
      if (guard && !entry.isSymbolicLink() && entry.isDirectory() && inside(data, path) && data === path) continue;
      if (entry.isSymbolicLink()) {
        const kind = linkKind(root, path);
        entries.push(kind ? { name: entry.name, type: kind, link: true } : { name: entry.name, type: 'link' });
      } else if (entry.isDirectory()) entries.push({ name: entry.name, type: 'dir' });
      else if (entry.isFile()) {
        let size = null;
        try { size = lstatSync(path).size; } catch { /* gone meanwhile */ }
        entries.push({ name: entry.name, type: 'file', size });
      } else entries.push({ name: entry.name, type: 'other' });
    }
    const rank = entry => entry.type === 'dir' ? 0 : 1;
    entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const shown = entries.slice(0, LIST_LIMIT);
    return { path: rel, entries: shown, total: entries.length, truncated: entries.length > shown.length, limit: LIST_LIMIT };
  }

  function head(path, size) {
    const fd = openSync(path, 'r');
    try { const buffer = Buffer.alloc(size); const read = readSync(fd, buffer, 0, size, 0); return buffer.subarray(0, read); } finally { closeSync(fd); }
  }

  // `raw` asks for the bytes of a picture; everything else is a JSON description with the text in it.
  function read(id, wanted, { raw = false } = {}) {
    const { real, rel } = locate(id, wanted);
    let stat;
    try { stat = statSync(real); } catch { throw new HttpError(404, 'That file does not exist.'); }
    if (!stat.isFile()) throw new HttpError(400, 'That is a folder, not a file. List it instead.');
    const name = rel.split('/').pop() || '';
    const picture = IMAGES[extensionOf(name)];
    let sample;
    try { sample = head(real, Math.min(Math.max(SNIFF, 12), stat.size || 1)); } catch { throw new HttpError(403, 'That file cannot be read.'); }
    const isImage = !!picture && stat.size <= IMAGE_LIMIT && picture.magic(sample);
    if (raw) {
      if (!isImage) throw new HttpError(415, 'That file is not a picture that can be shown.');
      let bytes;
      try { bytes = head(real, stat.size); } catch { throw new HttpError(403, 'That file cannot be read.'); }
      return { status: 200, bytes, headers: {
        'content-type': picture.type, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'content-disposition': 'inline', 'cross-origin-resource-policy': 'same-origin'
      } };
    }
    const base = { path: rel, name, size: stat.size };
    if (isImage) return { body: { ...base, kind: 'image' } };
    if (sample.includes(0)) return { body: { ...base, kind: 'binary' } };
    let bytes;
    try { bytes = head(real, Math.min(stat.size, TEXT_LIMIT)); } catch { throw new HttpError(403, 'That file cannot be read.'); }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes, { stream: stat.size > TEXT_LIMIT });
    return { body: { ...base, kind: 'text', text: show(text), truncated: stat.size > TEXT_LIMIT, limit: TEXT_LIMIT } };
  }

  return { list, read };
}
