import { constants, lstatSync, openSync, closeSync, readSync, fstatSync, opendirSync, readlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { git } from './git.mjs';
import { HttpError, isDirectory } from './util.mjs';

// The read-only file view of a session: a listing of one folder at a time and the content of one file.
// Every path is relative to the session's folder. It is resolved with realpath and must still be inside that folder,
// so `..`, an absolute path and a symlink that leaves the folder all end the same way: refused. Nothing in a reply
// holds an absolute path. The folder AgentSutra keeps its own data in is refused even when a symlink leads there.
export const LIST_LIMIT = 2000;          // entries shown for one folder
export const SCAN_LIMIT = 10000;         // entries read from one folder; a folder with more says so and is shown in part
const FOLLOW_LIMIT = 200;                // links in one listing that are looked at; the others are shown as links that are not followed
const STAT_LIMIT = 500;                  // entries whose type the directory read did not give, looked up one by one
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

// A name is shown with every control character (a line break and a tab too) and every text-direction mark as \uXXXX.
const showName = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu, char => '\\u' + char.codePointAt(0).toString(16).padStart(4, '0').toUpperCase());
const windows = process.platform === 'win32';   // a backslash separates folders there, and is an ordinary name character elsewhere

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
    const clean = (windows ? wanted.replace(/\\/g, '/') : wanted).split('/').filter(part => part && part !== '.');
    if (clean.includes('..') || /^[A-Za-z]:/.test(wanted) || wanted.startsWith('/') || (windows && wanted.startsWith('\\')) || isAbsolute(wanted)) throw outside;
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

  // The entries of one folder, read with opendir: the directory read gives each entry's type, so no call is made per
  // entry, and reading stops at SCAN_LIMIT. A folder an agent filled with names, or turned into a slow mount, cannot hold
  // the server for long. Links are followed for the first FOLLOW_LIMIT of them only, and only to resolve a name.
  function entriesOf(dir) {
    const found = [];
    let handle, partial = false;
    try { handle = opendirSync(dir); } catch { return null; }
    try {
      for (let entry; (entry = handle.readSync());) {
        if (found.length >= SCAN_LIMIT) { partial = true; break; }
        found.push(entry);
      }
    } finally { try { handle.closeSync(); } catch { /* closed */ } }
    return { found, partial };
  }

  function list(id, wanted) {
    const { root, real, rel } = locate(id, wanted);
    const read = entriesOf(real);
    if (!read) throw new HttpError(rel ? 400 : 409, rel ? 'That is not a folder, or it cannot be read.' : 'The session folder cannot be read.');
    const entries = [];
    const data = dataRoot(), guard = data && !inside(data, root);   // the data folder is not listed where it sits inside a project
    let followed = 0, looked = 0;
    for (const entry of read.found) {
      if (entry.name.toLowerCase() === '.git') continue;
      const path = join(real, entry.name), label = showName(entry.name);
      let symlink = entry.isSymbolicLink(), directory = entry.isDirectory(), file = entry.isFile();
      if (!symlink && !directory && !file && looked < STAT_LIMIT) {   // a file system that gives no type: look it up, for a bounded number of entries
        looked++;
        try { const stat = lstatSync(path); symlink = stat.isSymbolicLink(); directory = stat.isDirectory(); file = stat.isFile(); } catch { /* gone meanwhile */ }
      }
      if (guard && !symlink && directory && data === path) continue;
      if (symlink) {
        const kind = followed++ < FOLLOW_LIMIT ? linkKind(root, path) : null;
        entries.push(kind ? { name: entry.name, label, type: kind, link: true } : { name: entry.name, label, type: 'link' });
      } else if (directory) entries.push({ name: entry.name, label, type: 'dir' });
      else if (file) entries.push({ name: entry.name, label, type: 'file' });
      else entries.push({ name: entry.name, label, type: 'other' });
    }
    const rank = entry => entry.type === 'dir' ? 0 : 1;
    entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const shown = entries.slice(0, LIST_LIMIT);
    return { path: rel, label: showName(rel), entries: shown, total: entries.length, truncated: entries.length > shown.length || read.partial, partial: read.partial, limit: LIST_LIMIT };
  }

  // Opens `real` once and decides everything from the descriptor. The flags matter: O_NONBLOCK so that opening a FIFO
  // an agent put in the place of a file does not wait for a writer, O_NOFOLLOW so that a link put there is not followed.
  // Then the descriptor is checked: a regular file, the same file that the path names now, still inside the session
  // folder and outside the data folder. Where /proc tells which file the descriptor is, that is checked as well.
  async function openChecked(root, real, rel) {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0);
    let fd;
    try { fd = openSync(real, flags); }
    catch (error) {
      if (error.code === 'ELOOP' || error.code === 'EMLINK') throw new HttpError(403, 'That path is a link, and links are not followed.');
      if (error.code === 'ENOENT') throw new HttpError(404, 'That file does not exist.');
      throw new HttpError(error.code === 'ENXIO' ? 400 : 403, error.code === 'ENXIO' ? 'That is not a regular file, so it is not shown.' : 'That file cannot be read.');
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (stat.isDirectory()) throw new HttpError(400, 'That is a folder, not a file. List it instead.');
      if (!stat.isFile()) throw new HttpError(400, 'That is not a regular file, so it is not shown.');
      const outside = new HttpError(403, 'That path is outside the session folder.');
      let now, again;
      try { now = statSync(real, { bigint: true }); again = realpathSync.native(real); } catch { throw new HttpError(409, 'That file changed while it was being opened. Try again.'); }
      if (now.dev !== stat.dev || now.ino !== stat.ino || again !== real) throw new HttpError(409, 'That file changed while it was being opened. Try again.');
      const data = dataRoot();
      const check = path => {
        if (!inside(root, path)) throw outside;
        if (data && inside(data, path) && !inside(data, root)) throw new HttpError(403, 'AgentSutra\'s own data folder is not shown.');
        if (hidden(relative(root, path))) throw new HttpError(403, 'Git\'s own folder is not shown.');
      };
      check(again);
      if (process.platform === 'linux') { let actual; try { actual = readlinkSync('/proc/self/fd/' + fd); } catch { actual = null; } if (actual && actual.startsWith('/')) check(actual.replace(/ \(deleted\)$/, '')); }
      if (stat.nlink > 1n) await checkLinked(root, real, stat, data);
      return { fd, size: Number(stat.size) };
    } catch (error) { try { closeSync(fd); } catch { /* closed */ } throw error; }
  }

  // A file with other names (a hard link) can be the data folder's own file under another name: the agent made it with
  // `ln`, and the file system does not tell where the other names are. Refused when it is one of the data folder's
  // top-level files, and refused unless Git tracks it in this folder.
  async function checkLinked(root, real, stat, data) {
    const refuse = new HttpError(403, 'That file has more than one name (a hard link), so it is not shown unless Git tracks it in this folder.');
    if (data) {
      try { for (const name of readdirSync(data)) { try { const other = statSync(join(data, name), { bigint: true }); if (other.ino === stat.ino && other.dev === stat.dev) throw new HttpError(403, 'AgentSutra\'s own data folder is not shown.'); } catch (error) { if (error instanceof HttpError) throw error; } } } catch (error) { if (error instanceof HttpError) throw error; }
    }
    const name = relative(root, real).split(sep).join('/');
    const tracked = await git(root, ['ls-files', '--error-unmatch', '--', name], { timeout: 5000 });
    if (tracked.code !== 0) throw refuse;
  }

  function readFrom(fd, size) {
    const buffer = Buffer.alloc(size);
    let at = 0;
    while (at < size) { const got = readSync(fd, buffer, at, size - at, at); if (!got) break; at += got; }
    return buffer.subarray(0, at);
  }

  // `raw` asks for the bytes of a picture; everything else is a JSON description with the text in it.
  async function read(id, wanted, { raw = false } = {}) {
    const { root, real, rel } = locate(id, wanted);
    const { fd, size } = await openChecked(root, real, rel);
    try {
      const name = rel.split('/').pop() || '';
      const picture = IMAGES[extensionOf(name)];
      let sample;
      try { sample = readFrom(fd, Math.min(Math.max(SNIFF, 12), size || 1)); } catch { throw new HttpError(403, 'That file cannot be read.'); }
      const isImage = !!picture && size <= IMAGE_LIMIT && picture.magic(sample);
      if (raw) {
        if (!isImage) throw new HttpError(415, 'That file is not a picture that can be shown.');
        let bytes;
        try { bytes = readFrom(fd, size); } catch { throw new HttpError(403, 'That file cannot be read.'); }
        return { status: 200, bytes, headers: {
          'content-type': picture.type, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox", 'x-frame-options': 'DENY',
          'content-disposition': 'inline', 'cross-origin-resource-policy': 'same-origin'
        } };
      }
      const base = { path: rel, name, label: showName(name), pathLabel: showName(rel), size };
      if (isImage) return { body: { ...base, kind: 'image' } };
      if (sample.includes(0)) return { body: { ...base, kind: 'binary' } };
      let bytes;
      try { bytes = readFrom(fd, Math.min(size, TEXT_LIMIT)); } catch { throw new HttpError(403, 'That file cannot be read.'); }
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes, { stream: size > TEXT_LIMIT });
      return { body: { ...base, kind: 'text', text: show(text), truncated: size > TEXT_LIMIT, limit: TEXT_LIMIT } };
    } finally { try { closeSync(fd); } catch { /* closed */ } }
  }

  return { list, read };
}
