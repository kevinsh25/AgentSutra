// Checkpoints: the state of a session's folder, saved right before each message reaches the agent, and the
// means to put the files back. See docs/checkpoints.md.
//
// A checkpoint is a Git commit that nobody checks out. It holds the exact bytes of each file as it is on disk: the files
// are listed with `git ls-files`, read and hashed by `git hash-object --no-filters` (a link as the text it points to), and
// the tree is built in a temporary index, so the branch, HEAD, the real index and every file stay as they are. No
// `.gitattributes` line, line-ending setting or filter changes what is saved or what a restore writes. It lives under
// refs/agentsutra/checkpoints/<session>/<n>, which `git push` of a branch never sends.
//
// Every Git command here is given settings on its command line, which win over every config file, so that no program a
// repository's config names can run: no hook (core.hooksPath is an empty folder of ours), no fsmonitor, no filter (no
// command used here applies one), no external diff or textconv, no signing program, no pager, no credential helper and no
// fetch. Repositories that define hooks by name in their config (`hook.<name>.command`, newer Git) get no checkpoints.
// Git never looks for the repository itself: each call names the one the app recorded for the folder (core/git.mjs).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { DROPPED_GIT_ENV, gitReady, parseNumstat, reasonOf, repoEnv, safeSettings, splitPatch } from './git.mjs';
import { run } from './proc.mjs';
import { HttpError, clip, isDirectory, newId, now, writeAtomic } from './util.mjs';

export const REF_ROOT = 'refs/agentsutra/checkpoints/';
// What a checkpoint may cost. A turn waits for a checkpoint at most `ms`; a folder with more untracked data than
// `files` or `bytes` gets none, because writing it into Git would be slow and large.
export const DEFAULT_LIMITS = { ms: 6000, files: 20000, bytes: 200 * 1024 * 1024, restoreMs: 60000, keep: 50 };
const KEPT_RECORDS = 1000;
const MAX_STATS = 400;
const MAX_PATCH = 400 * 1024;
const MAX_LISTED = 1000;   // failed files returned by a restore
const IDENTITY = { GIT_AUTHOR_NAME: 'AgentSutra', GIT_AUTHOR_EMAIL: 'agentsutra@localhost', GIT_COMMITTER_NAME: 'AgentSutra', GIT_COMMITTER_EMAIL: 'agentsutra@localhost' };
export const RESTORE_NOTE = 'Note: the person restored the files in the working folder to an earlier state, so what you remember about them may be out of date. Read files again before relying on them.';
const windows = process.platform === 'win32';
const NOFOLLOW = constants.O_NOFOLLOW || 0;

const refPrefix = id => REF_ROOT + id + '/';
const words = (text, count = 6) => {
  const list = String(text || '').trim().split(/\s+/).filter(Boolean);
  const head = list.slice(0, count).join(' ');
  return clip(head, 50).replace(/\s+/g, ' ') + (list.length > count || head.length > 50 ? '…' : '');
};
const CODES = { EACCES: 'permission denied', EPERM: 'not allowed', EBUSY: 'in use by another program', EROFS: 'the disk is read-only', ENOSPC: 'the disk is full', ENOTEMPTY: 'a folder that is not empty is in the way', EISDIR: 'a folder is in the way' };
const why = error => error.code ? (CODES[error.code] ? CODES[error.code] + ' (' + error.code + ')' : error.code) : error.message;
const lastLine = text => String(text || '').trim().split('\n').slice(-1)[0];

// The two places Git is pointed at instead of the repository's own: an empty hooks folder and an empty attributes file.
function quiet(root) {
  const hooks = join(root, 'no-hooks'), attributes = join(root, 'no-attributes');
  mkdirSync(hooks, { recursive: true });
  if (readdirSync(hooks).length) throw new Error('the folder ' + hooks + ' should be empty; remove what is in it');
  try { if (lstatSync(attributes).size !== 0 || !lstatSync(attributes).isFile()) rmSync(attributes, { recursive: true, force: true }); } catch { /* not there yet */ }
  try { writeFileSync(attributes, '', { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  return { hooks, attributes };
}

// Settings given on the command line override every config file of the repository, the person and the system. The common
// ones come from core/git.mjs, which every other Git call of the app uses too; these calls also pin attributes and line endings.
const safeArgs = ({ hooks, attributes }) => ['--no-pager', ...[...safeSettings(hooks),
  'core.splitIndex=false', 'core.attributesFile=' + attributes, 'core.autocrlf=false', 'core.safecrlf=false', 'core.quotepath=off',
  'credential.helper=', 'protocol.allow=never'].flatMap(setting => ['-c', setting])];

// Variables that would point Git at another repository, index or program are not passed on (the list is core/git.mjs's).
// The repository itself is named in GIT_DIR and GIT_WORK_TREE from what the app recorded for the folder: Git never looks for one.
const DROPPED = DROPPED_GIT_ENV;
function baseEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (DROPPED.includes(name.toUpperCase())) delete env[name];
  return { ...env, ...IDENTITY, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', ...extra };
}

function gitRunner(cwd, { env, deadline, quiet: paths }) {
  const safe = safeArgs(paths);
  return async (args, options = {}) => {
    await gitReady();
    const left = deadline - Date.now();
    if (left <= 0) return { code: null, stdout: options.binary ? Buffer.alloc(0) : '', stderr: 'timed out', timedOut: true };
    const where = repoEnv(options.cwd || cwd);
    if (!where) return { code: 128, stdout: options.binary ? Buffer.alloc(0) : '', stderr: 'fatal: ' + reasonOf(options.cwd || cwd) };
    return run('git', [...safe, ...args], { cwd: options.cwd || cwd, env: { ...env, ...where }, timeout: left, maxBuffer: 512 * 1024 * 1024, ...options });
  };
}

// Newer Git can run hooks named in config (`hook.<name>.command`), which core.hooksPath does not switch off. Returns
// the names found, or '' when there are none (Git 2.43 and older never run them).
async function namedHooks(g) {
  const found = await g(['config', '-z', '--name-only', '--get-regexp', '^hook\\.']);
  return found.code === 0 ? found.stdout.split('\0').filter(Boolean).join(', ') : '';
}

// Remove every checkpoint ref of one session from the repository that holds them. Never throws.
// Without `root` (the app's data folder) a private temporary folder holds the empty hooks folder, and is removed after.
export async function dropRefs(dir, sessionId, root) {
  const own = !root && mkdtempSync(join(tmpdir(), 'agentsutra-git-'));
  try {
    if (!dir || !isDirectory(dir) || !/^[A-Za-z0-9_]+$/.test(sessionId)) return;
    const g = gitRunner(dir, { env: baseEnv(), deadline: Date.now() + 20000, quiet: quiet(root || own) });
    if (await namedHooks(g)) return;
    const listed = await g(['for-each-ref', '--format=%(refname)', refPrefix(sessionId)]);
    const names = listed.code === 0 ? listed.stdout.split('\n').filter(Boolean) : [];
    if (names.length) await g(['update-ref', '--stdin'], { input: names.map(name => 'delete ' + name + '\n').join('') });
  } catch { /* nothing to drop */ } finally { if (own) rmSync(own, { recursive: true, force: true }); }
}

// A path from Git, as the pieces of a name inside the folder, or null for anything that could leave it.
function pieces(path) {
  if (!path || path.includes('\0') || path.includes('�') || path.startsWith('/') || path.endsWith('/')) return null;
  const list = path.split('/');
  for (const piece of list) {
    if (!piece || piece === '.' || piece === '..' || piece.toLowerCase() === '.git') return null;
    if (windows && /[\\:]/.test(piece)) return null;
  }
  return list;
}

// The folder that holds the last piece of a path, checked one step at a time from `root`: a link or a file in the way is
// never followed, and a folder that is another Git repository is never entered. With `create`, missing folders are made.
// Returns { dir, ids } (the identity of every folder passed, to check again right before a write), or { stop } saying why not.
function walk(root, list, create) {
  let dir = root;
  const ids = [];
  for (const piece of list.slice(0, -1)) {
    dir = join(dir, piece);
    let stat = null;
    try { stat = lstatSync(dir); } catch { /* not there */ }
    if (!stat && create) {
      try { mkdirSync(dir); } catch { /* made by someone else meanwhile, or not allowed: checked next */ }
      try { stat = lstatSync(dir); } catch { /* still not there */ }
    }
    if (!stat) return { stop: create ? 'its folder could not be made' : 'missing' };
    if (!stat.isDirectory()) return stat.isSymbolicLink() ? { stop: 'a link is where its folder should be' } : { stop: 'a file is where its folder should be', file: true };   // nothing can be below a file
    let inner = false;
    try { lstatSync(join(dir, '.git')); inner = true; } catch { /* a plain folder */ }
    if (inner) return { stop: 'it is inside another Git repository', foreign: true };
    ids.push(stat.dev + ':' + stat.ino);
  }
  return { dir, ids };
}
// True when every folder on the way is still the one `walk` saw.
function unchanged(root, list, ids) {
  const again = walk(root, list, false);
  return !!again.dir && again.ids.length === ids.length && again.ids.every((id, i) => id === ids[i]);
}

export function createCheckpoints({ store, get, leaving, publishing, upsert, touch, blocked, items, limits = {} }) {
  const cap = { ...DEFAULT_LIMITS, ...limits };
  const states = new Map();   // session id -> the saved list
  const queues = new Map();   // session id -> promise of the work in front
  const statCache = new Map();
  const runner = (cwd, deadline, extra) => gitRunner(cwd, { env: baseEnv(extra), deadline, quiet: quiet(store.root) });

  // One thing at a time per session: two checkpoints, or a restore, never share a temporary index or a folder.
  function serial(id, work) {
    const run = (queues.get(id) || Promise.resolve()).then(work, work);
    const tail = run.catch(() => {});
    queues.set(id, tail);
    tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
    return run;
  }

  const fileOf = id => join(store.sessionDir(id), 'checkpoints.json');
  function load(id) {
    let state = states.get(id);
    if (!state) {
      state = { next: 1, nextRef: 1, off: null, notified: false, records: [] };
      try { Object.assign(state, JSON.parse(readFileSync(fileOf(id), 'utf8'))); } catch { /* none yet */ }
      states.set(id, state);
    }
    return state;
  }
  function save(id) {
    const state = states.get(id);
    if (!state || state.forgotten) return;
    if (state.records.length > KEPT_RECORDS) state.records = state.records.slice(-KEPT_RECORDS);
    try { writeAtomic(fileOf(id), JSON.stringify(state)); } catch { /* the session folder is going away */ }
  }

  // ---- taking one ---------------------------------------------------------
  // The tree of every tracked file and every untracked file that is not ignored, below `cwd`, byte for byte as on disk.
  // Folders that are other Git repositories (with or without commits) and submodules are left out.
  async function snapshot(meta, ms) {
    const cwd = meta.cwd;
    const deadline = Date.now() + ms;
    const work = join(store.sessionDir(meta.id), 'checkpoint-work');
    const temp = join(store.sessionDir(meta.id), 'checkpoint.index');
    const g = runner(cwd, deadline);
    const timedOut = result => result.timedOut || Date.now() >= deadline;
    const where = await g(['rev-parse', '--is-inside-work-tree', '--show-toplevel']);
    if (timedOut(where)) return { skipped: 'timeout' };
    const lines = where.stdout.split('\n');
    if (where.code !== 0 || lines[0] !== 'true') return { skipped: 'not-git' };
    const top = lines[1];
    const named = await namedHooks(g);
    if (named) return { skipped: 'error', detail: 'this repository\'s Git config names hooks (' + clip(named, 80) + '), which could run a program' };
    const [stage, others] = await Promise.all([g(['ls-files', '-z', '--stage']), g(['ls-files', '-z', '--others', '--exclude-standard'])]);
    if (timedOut(stage) || timedOut(others)) return { skipped: 'timeout' };
    if (stage.code !== 0 || others.code !== 0) return { skipped: 'error', detail: lastLine(stage.stderr || others.stderr) };
    const tracked = new Map();   // path -> mode in the real index
    for (const row of stage.stdout.split('\0')) {
      const found = /^(\d+) [0-9a-f]+ \d\t([\s\S]+)$/.exec(row);
      if (found && found[1] !== '160000') tracked.set(found[2], found[1]);   // a submodule is left alone
    }
    const loose = others.stdout.split('\0').filter(name => name && !name.endsWith('/') && !tracked.has(name));   // "name/" is another repository
    if (loose.length > cap.files) return { skipped: 'too-large', detail: loose.length + ' untracked files' };

    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    try {
      const entries = [];   // { path, mode, source, stat }
      const folders = new Map();   // folder below cwd -> whether it may be read through
      const plainFolder = list => {
        let ok = true, rel = '';
        for (const piece of list.slice(0, -1)) {
          rel = rel ? rel + '/' + piece : piece;
          if (!folders.has(rel)) {
            let stat = null;
            try { stat = lstatSync(join(cwd, rel)); } catch { /* gone */ }
            folders.set(rel, !!stat?.isDirectory());
          }
          if (!folders.get(rel)) { ok = false; break; }
        }
        return ok;
      };
      let bytes = 0, count = 0, extra = 0;
      for (const [path, untracked] of [...[...tracked.keys()].map(path => [path, false]), ...loose.map(path => [path, true])]) {
        if (++count % 500 === 0) { await new Promise(done => setImmediate(done)); if (Date.now() >= deadline) return { skipped: 'timeout' }; }
        const list = path.split('/');
        if (!plainFolder(list)) continue;   // a link or a file stands where a folder was: nothing is read through it
        const full = join(cwd, path);
        let stat;
        try { stat = lstatSync(full); } catch { continue; }   // deleted
        if (untracked) {
          bytes += stat.size;
          if (bytes > cap.bytes) return { skipped: 'too-large', detail: 'more than ' + Math.round(cap.bytes / 1048576) + ' MB of untracked files' };
        }
        const was = tracked.get(path);
        if (stat.isSymbolicLink()) {
          // A link is saved as the text it points to, like Git does. It is never opened.
          const source = join(work, String(extra++));
          writeFileSync(source, readlinkSync(full, { encoding: 'buffer' }));
          entries.push({ path, mode: '120000', source });
        } else if (stat.isFile()) {
          const mode = windows ? (was === '100755' || was === '120000' ? was : '100644') : stat.mode & 0o100 ? '100755' : '100644';
          let source = full;
          if (/[\r\n]/.test(full)) {   // Git reads names one per line: copy the bytes to a plain name first
            source = join(work, String(extra++));
            const fd = openSync(full, constants.O_RDONLY | NOFOLLOW);
            try { writeFileSync(source, readFileSync(fd)); } finally { closeSync(fd); }
          }
          entries.push({ path, mode, source, stat });
        }
        // Anything else (a folder where a file was, a socket, a pipe) is not saved.
      }
      const hashed = await g(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: entries.map(entry => entry.source + '\n').join('') });
      if (timedOut(hashed)) return { skipped: 'timeout' };
      const shas = hashed.stdout.split('\n').filter(Boolean);
      if (hashed.code !== 0 || shas.length !== entries.length) return { skipped: 'error', detail: lastLine(hashed.stderr) || 'a file could not be read' };
      // A file that turned into something else while it was read (a link swapped in) makes this checkpoint unusable.
      for (const entry of entries) {
        if (!entry.stat) continue;
        let after = null;
        try { after = lstatSync(join(cwd, entry.path)); } catch { /* removed meanwhile */ }
        if (after && (!after.isFile() || after.ino !== entry.stat.ino || after.dev !== entry.stat.dev)) return { skipped: 'error', detail: entry.path + ' was replaced while it was being saved' };
      }
      rmSync(temp, { force: true });
      const gi = runner(top, deadline, { GIT_INDEX_FILE: temp });
      const info = entries.map((entry, i) => entry.mode + ' ' + shas[i] + '\t' + entry.path + '\0').join('');
      const built = await gi(['update-index', '-z', '--index-info'], { input: info });
      if (timedOut(built)) return { skipped: 'timeout' };
      if (built.code !== 0) return { skipped: 'error', detail: lastLine(built.stderr) };
      const written = await gi(['write-tree']);
      if (timedOut(written)) return { skipped: 'timeout' };
      if (written.code !== 0) return { skipped: 'error', detail: lastLine(written.stderr) };
      return { tree: written.stdout.trim(), g: runner(top, deadline) };
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(temp, { force: true }); rmSync(temp + '.lock', { force: true });
    }
  }

  const SKIP_TEXT = {
    'not-git': 'This folder is not in a Git repository, so there are no checkpoints and files cannot be restored.',
    timeout: ms => 'No checkpoint for this message: saving the files took longer than ' + (ms >= 1000 ? Math.round(ms / 1000) + ' seconds' : ms + ' ms') + '.',
    'too-large': detail => 'No checkpoint for this message: the folder holds too much untracked data (' + detail + ').',
    error: detail => 'No checkpoint for this message: Git could not save the files' + (detail ? ' (' + clip(detail, 160) + ')' : '') + '.'
  };
  const skipText = (skipped, detail, ms) => {
    const text = SKIP_TEXT[skipped];
    return typeof text === 'function' ? text(skipped === 'timeout' ? ms : detail) : text;
  };

  // Takes a checkpoint of the session's folder. Resolves to { record } or { skipped, note }; it never throws.
  function take(meta, { kind = 'turn', itemId } = {}) {
    return serial(meta.id, async () => {
      const state = load(meta.id);
      const ms = kind === 'restore' ? cap.restoreMs : cap.ms;
      try {
        if (state.forgotten || !isDirectory(meta.cwd)) return { skipped: 'error', note: '' };
        const snap = await snapshot(meta, ms);
        if (snap.skipped) {
          const note = skipText(snap.skipped, snap.detail, ms);
          if (snap.skipped === 'not-git') {
            const first = !state.notified;
            state.off = 'not-git'; state.notified = true; save(meta.id);
            return { skipped: snap.skipped, note: first ? note : '', first };
          }
          return { skipped: snap.skipped, note };
        }
        state.off = null;
        const last = state.records.at(-1);
        let record;
        if (last && !last.gone && last.tree === snap.tree) {
          record = { id: state.next++, ref: last.ref, sha: last.sha, tree: snap.tree, ts: now(), kind, itemId, reused: true };
        } else {
          const number = state.nextRef++;
          const made = await snap.g(['commit-tree', snap.tree, '-m', 'AgentSutra checkpoint ' + number + ' of session ' + meta.id]);
          const sha = made.stdout.trim();
          if (made.code !== 0 || !sha) { state.nextRef--; return { skipped: made.timedOut ? 'timeout' : 'error', note: skipText(made.timedOut ? 'timeout' : 'error', lastLine(made.stderr), ms) }; }
          const set = await snap.g(['update-ref', refPrefix(meta.id) + number, sha]);
          if (set.code !== 0) { state.nextRef--; return { skipped: 'error', note: skipText('error', lastLine(set.stderr), ms) }; }
          record = { id: state.next++, ref: number, sha, tree: snap.tree, ts: now(), kind, itemId };
        }
        state.records.push(record);
        await prune(meta, state);
        save(meta.id);
        return { record };
      } catch (error) {
        return { skipped: 'error', note: skipText('error', error.message, ms) };
      }
    });
  }

  // Keep the newest checkpoints; the oldest refs are deleted and their records say so.
  async function prune(meta, state) {
    const live = [...new Set(state.records.filter(entry => !entry.gone).map(entry => entry.ref))].sort((a, b) => a - b);
    const excess = live.slice(0, Math.max(0, live.length - cap.keep));
    if (!excess.length) return;
    const g = runner(meta.cwd, Date.now() + 15000);
    await g(['update-ref', '--stdin'], { input: excess.map(number => 'delete ' + refPrefix(meta.id) + number + '\n').join('') });
    for (const entry of state.records) if (excess.includes(entry.ref)) entry.gone = true;
  }

  // Called by the hub right before a message is handed to the agent. Returns what to add to the message's transcript item.
  async function before(session, itemId) {
    const meta = session.meta;
    if (session.gone || session.removing) return null;
    const result = await take(meta, { kind: 'turn', itemId });
    if (session.gone || session.removing) return null;
    if (result.record) return { checkpoint: result.record.id };
    return result.note ? { checkpointNote: result.note } : null;
  }

  // The line that goes in front of the next message after a restore, once.
  function takeNote(session, text) {
    if (!session.meta.filesRestored || /^\s*\//.test(text)) return '';
    touch(session, { filesRestored: undefined });
    return RESTORE_NOTE;
  }

  // ---- looking at what a turn changed ------------------------------------
  const lookup = (state, recordId) => state.records.find(entry => entry.id === recordId);
  const treeExists = async (g, tree) => (await g(['cat-file', '-t', tree])).stdout.trim() === 'tree';

  async function statsBetween(g, a, b) {
    if (a === b) return { files: 0, additions: 0, deletions: 0 };
    const key = a + ':' + b;
    if (statCache.has(key)) return statCache.get(key);
    const result = await g(['diff-tree', '-r', '-M', '--numstat', '--no-ext-diff', '--no-textconv', a, b]);
    if (result.code !== 0) return null;
    const stats = parseNumstat(result.stdout);
    let additions = 0, deletions = 0;
    for (const entry of stats.values()) { additions += entry.additions; deletions += entry.deletions; }
    const value = { files: stats.size, additions, deletions };
    statCache.set(key, value);
    if (statCache.size > 2000) statCache.delete(statCache.keys().next().value);
    return value;
  }

  // The tree of the files as they are now, or null when it cannot be had. Only for an idle session.
  async function currentTree(meta) {
    const snap = await serial(meta.id, () => snapshot(meta, cap.restoreMs)).catch(() => ({ skipped: 'error' }));
    return snap.tree || null;
  }

  async function overview(id) {
    const session = get(id), meta = session.meta;
    const state = load(id);
    const running = !!session.busy || !!session.restoring;
    const out = { off: state.off, running, turns: [] };
    if (!isDirectory(meta.cwd) || meta.closed) { out.off = out.off || 'closed'; return out; }
    const g = runner(meta.cwd, Date.now() + 30000);
    const records = state.records;
    let tail;
    const turns = records.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.kind === 'turn' && entry.itemId).slice(-MAX_STATS);
    for (const { entry, index } of turns) {
      const row = { itemId: entry.itemId, id: entry.id, available: !entry.gone, files: null };
      const next = records[index + 1];
      let target = next?.tree;
      if (!next && !running) { tail ??= await currentTree(meta); target = tail; }
      if (!entry.gone && target) {
        const stats = await statsBetween(g, entry.tree, target);
        if (stats) Object.assign(row, stats);
      }
      out.turns.push(row);
    }
    return out;
  }

  async function diffOf(id, recordId) {
    const session = get(id), meta = session.meta;
    const state = load(id);
    const entry = lookup(state, recordId);
    if (!entry) throw new HttpError(404, 'That checkpoint does not exist.');
    if (session.busy) throw new HttpError(409, 'The agent is working. The changes of this turn can be shown when it finishes.');
    const g = runner(meta.cwd, Date.now() + 30000);
    const index = state.records.indexOf(entry);
    const next = state.records[index + 1];
    const target = next ? next.tree : await currentTree(meta);
    if (!target || !await treeExists(g, entry.tree) || !await treeExists(g, target)) throw new HttpError(409, 'The files of this checkpoint were removed, so the changes cannot be shown.');
    const args = ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff-tree', '-r', '-M', '--no-color', '--no-ext-diff', '--no-textconv'];
    const [patch, numstat] = await Promise.all([g([...args, '-p', entry.tree, target]), g([...args, '--numstat', entry.tree, target])]);
    if (patch.code !== 0) throw new HttpError(409, 'Git could not compare the two states.');
    const stats = parseNumstat(numstat.stdout);
    const files = splitPatch(patch.stdout).map(file => ({ ...file, ...(stats.get(file.path) || { additions: 0, deletions: 0 }) }));
    let budget = MAX_PATCH, additions = 0, deletions = 0;
    for (const file of files) {
      additions += file.additions; deletions += file.deletions;
      if (file.patch.length > budget) { file.patch = ''; file.truncated = true; } else budget -= file.patch.length;
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { git: true, files, additions, deletions };
  }

  // ---- putting the files back --------------------------------------------
  // Makes the tracked and untracked-not-ignored files below `cwd` equal to `tree`. In order: files in the way of the
  // checkpoint's folders go; the checkpoint's files are written (its .gitignore files among them); then the files that
  // are not in the checkpoint are removed, except those that the ignore rules now in place ignore.
  async function apply(cwd, tree) {
    const deadline = Date.now() + cap.restoreMs;
    const g = runner(cwd, deadline);
    const root = realpathSync.native(cwd);
    if (await namedHooks(g)) throw new HttpError(409, 'This repository\'s Git config names hooks (hook.<name>.command), which could run a program, so nothing was restored.');
    const listed = await g(['ls-tree', '--full-tree', '-r', '-z', '-l', tree], { binary: true });
    const current = await g(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { binary: true });
    if (listed.code !== 0 || current.code !== 0) throw new HttpError(409, 'Git could not read the checkpoint, so nothing was restored.');
    const wanted = [], keep = new Set(), keepDirs = new Set(), wantedFiles = new Set();
    for (const row of listed.stdout.toString('utf8').split('\0')) {
      const found = /^(\d+) (\w+)\s+([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/.exec(row);
      if (!found) continue;
      const [, mode, type, sha, size, path] = found;
      keep.add(path);
      const list = path.split('/');
      for (let i = 1; i < list.length; i++) keepDirs.add(list.slice(0, i).join('/'));
      if (type === 'blob' && ['100644', '100755', '120000'].includes(mode)) { wanted.push({ mode, sha, size: Number(size), path }); wantedFiles.add(path); }
    }
    const algorithm = wanted[0]?.sha.length === 64 ? 'sha256' : 'sha1';
    const failed = [];
    let removed = 0, written = 0;
    const fail = (path, reason) => failed.push({ path, reason });
    const yieldNow = () => new Promise(done => setImmediate(done));
    const late = () => Date.now() > deadline;
    const emptied = new Set();

    const candidates = [...new Set(current.stdout.toString('utf8').split('\0').filter(name => name && !name.endsWith('/') && !keep.has(name)))];
    // Removes one file that is not in the checkpoint. A folder (a submodule or another repository) is left alone.
    const removeOne = name => {
      const list = pieces(name);
      if (!list) return fail(name, 'the name is not one that can be removed safely, so it was left');
      const place = walk(root, list, false);
      if (!place.dir) { if (place.stop !== 'missing' && !place.file && !place.foreign) fail(name, 'left in place: ' + place.stop); return; }
      const full = join(place.dir, list.at(-1));
      try {
        if (lstatSync(full).isDirectory()) return;
        if (!unchanged(root, list, place.ids)) return fail(name, 'left in place: a folder on its way changed during the restore');
        unlinkSync(full);
        removed++;
        emptied.add(place.dir);
      } catch (error) { if (error.code !== 'ENOENT') fail(name, why(error)); }
    };
    // Folders that removals left empty and that the checkpoint does not have.
    const pruneEmpty = () => {
      for (const dir of [...emptied].sort((a, b) => b.length - a.length)) {
        let at = dir;
        while (at !== root && at.startsWith(root + sep)) {
          const rel = at.slice(root.length + 1).split(sep).join('/');
          if (keepDirs.has(rel)) break;
          try { rmdirSync(at); } catch { break; }
          at = dirname(at);
        }
      }
      emptied.clear();
    };

    // 1. A file where the checkpoint has a folder, or a file inside a folder where the checkpoint has a file, is in the way.
    const inTheWay = name => keepDirs.has(name) || name.split('/').some((_, i, list) => i > 0 && wantedFiles.has(list.slice(0, i).join('/')));
    const later = [];
    for (const name of candidates) {
      if (inTheWay(name)) removeOne(name);
      else later.push(name);
    }
    pruneEmpty();

    // 2. Which files differ from what is on disk. Both sides are the raw bytes, so a file is compared by its Git hash
    // computed here, and only changed ones are read from Git.
    const todo = [];
    let count = 0;
    for (const entry of wanted.sort((a, b) => a.path.localeCompare(b.path))) {
      if (++count % 200 === 0) await yieldNow();
      if (late()) { fail(entry.path, 'ran out of time'); continue; }
      const list = pieces(entry.path);
      if (!list) { fail(entry.path, 'the name is not one that can be written safely'); continue; }
      const executable = entry.mode === '100755';
      const place = walk(root, list, false);
      let stat = null;
      if (place.dir) { try { stat = lstatSync(join(place.dir, list.at(-1))); } catch { /* missing */ } }
      const full = place.dir && join(place.dir, list.at(-1));
      if (entry.mode === '120000' && stat?.isSymbolicLink()) {
        let same = false;
        try { const text = readlinkSync(full, { encoding: 'buffer' }); same = createHash(algorithm).update('blob ' + text.length + '\0').update(text).digest('hex') === entry.sha; } catch { /* write it again */ }
        if (same) continue;
      }
      if (stat?.isFile() && entry.mode !== '120000' && stat.size === entry.size) {
        let same = false;
        try {
          const fd = openSync(full, constants.O_RDONLY | NOFOLLOW);
          let data;
          try { data = readFileSync(fd); } finally { closeSync(fd); }
          same = createHash(algorithm).update('blob ' + data.length + '\0').update(data).digest('hex') === entry.sha;
        } catch { /* unreadable: write it again */ }
        if (same) {
          if (!windows && !!(stat.mode & 0o111) !== executable) { try { chmodSync(full, executable ? 0o755 : 0o644); written++; } catch (error) { fail(entry.path, why(error)); } }
          continue;
        }
      }
      todo.push({ ...entry, list });
    }

    // 3. Read the changed files out of Git in batches, then write each one beside its place and rename it over.
    for (let from = 0; from < todo.length;) {
      let to = from, bytes = 0;
      while (to < todo.length && (to === from || bytes + todo[to].size <= 64 * 1024 * 1024)) bytes += todo[to++].size;
      const batch = todo.slice(from, to);
      from = to;
      if (late()) { for (const entry of batch) fail(entry.path, 'ran out of time'); continue; }
      const result = await g(['cat-file', '--batch'], { binary: true, input: batch.map(entry => entry.sha + '\n').join(''), maxBuffer: bytes + batch.length * 200 + 1024 * 1024 });
      const data = result.code === 0 ? result.stdout : null;
      let at = 0;
      for (const entry of batch) {
        let content = null;
        if (data) {
          const end = data.indexOf(10, at);
          const head = end < 0 ? [] : data.toString('latin1', at, end).split(' ');
          if (head[1] === 'blob' && Number(head[2]) === entry.size) { content = data.subarray(end + 1, end + 1 + entry.size); at = end + 1 + entry.size + 1; }
        }
        if (!content) { fail(entry.path, 'Git could not read it'); continue; }
        const place = walk(root, entry.list, true);
        if (!place.dir) { fail(entry.path, place.stop === 'its folder could not be made' || place.foreign ? place.stop : place.stop + ' (Git ignores it, so it was left)'); continue; }
        const full = join(place.dir, entry.list.at(-1));
        const temp = join(place.dir, '.agentsutra-' + randomBytes(6).toString('hex') + '.tmp');
        let made = false;
        try {
          let stat = null;
          try { stat = lstatSync(full); } catch { /* new file */ }
          if (stat?.isDirectory()) {
            try { rmdirSync(full); } catch { throw Object.assign(new Error(), { code: 'a folder with files Git ignores is in the way' }); }
          }
          if (entry.mode === '120000') { symlinkSync(content.toString('utf8'), temp); made = true; }
          else {
            const mode = entry.mode === '100755' ? 0o755 : 0o644;
            // A new name that nothing else can have made: O_EXCL refuses an existing name and O_NOFOLLOW a link.
            const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
            made = true;
            try { writeFileSync(fd, content); if (!windows) fchmodSync(fd, mode); } finally { closeSync(fd); }
          }
          // The folder must still be the one checked above, reached through plain folders only.
          if (!unchanged(root, entry.list, place.ids)) throw Object.assign(new Error(), { code: 'a folder on its way changed during the restore' });
          renameSync(temp, full);
          made = false;
          written++;
        } catch (error) {
          if (made) { try { unlinkSync(temp); } catch { /* gone */ } }
          fail(entry.path, entry.mode === '120000' && windows && error.code === 'EPERM' ? 'Windows did not allow a symbolic link here' : why(error));
        }
      }
    }

    // 4. Files that are not in the checkpoint go, unless the ignore rules now in place (the checkpoint's own .gitignore
    // files, written above) ignore them: those are left, so a file that was ignored when the checkpoint was taken is kept.
    const present = later.filter(name => {
      const list = pieces(name);
      if (!list) { fail(name, 'the name is not one that can be removed safely, so it was left'); return false; }
      const place = walk(root, list, false);
      if (!place.dir) { if (place.stop !== 'missing' && !place.file && !place.foreign) fail(name, 'left in place: ' + place.stop); return false; }
      try { return !lstatSync(join(place.dir, list.at(-1))).isDirectory(); } catch { return false; }
    });
    if (present.length) {
      const ignored = await g(['check-ignore', '--no-index', '-z', '--stdin'], { input: present.join('\0') + '\0' });
      if (ignored.code !== 0 && ignored.code !== 1) {
        for (const name of present) fail(name, 'left in place: Git could not check whether it is ignored');
      } else {
        const keepIgnored = new Set(ignored.stdout.split('\0').filter(Boolean));
        count = 0;
        for (const name of present) {
          if (keepIgnored.has(name)) continue;
          if (++count % 200 === 0) await yieldNow();
          if (late()) { fail(name, 'left in place: ran out of time'); continue; }
          removeOne(name);
        }
      }
      pruneEmpty();
    }
    return { removed, written, failed };
  }

  // The person's action: put the files back to how they were at record `recordId`.
  async function restore(id, recordId) {
    const session = get(id), meta = session.meta;
    leaving(session);
    publishing(session);
    const reason = blocked(session);
    if (reason) throw new HttpError(409, reason);
    if (session.restoring) throw new HttpError(409, 'Files are being restored already.');
    if (meta.closed || meta.worktree?.removed || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so there is nothing to restore.');
    const state = load(id);
    const entry = lookup(state, Number(recordId));
    if (!entry) throw new HttpError(404, 'That checkpoint does not exist.');
    if (entry.gone) throw new HttpError(409, 'That checkpoint was removed to keep the newest ' + cap.keep + '. It cannot be restored.');
    session.restoring = true;   // the hub refuses messages, commands, checks, terminals and publishing until this is cleared
    try {
      const g = runner(meta.cwd, Date.now() + 15000);
      if (!await treeExists(g, entry.tree)) throw new HttpError(409, 'Git no longer has the files of that checkpoint, so nothing was restored.');
      // The state now is saved first, so the restore can be undone.
      const saved = await take(meta, { kind: 'restore' });
      if (!saved.record) throw new HttpError(409, 'The files as they are now could not be saved first, so nothing was restored. ' + (saved.note || ''));
      if (typeof cap.pause === 'function') await cap.pause(id);   // tests hold a restore here to see what is refused meanwhile
      const result = await serial(id, () => apply(meta.cwd, entry.tree));
      const source = entry.kind === 'restore' ? null : items(session).find(item => item.id === entry.itemId);
      const missed = result.failed.length;
      const files = n => n + (n === 1 ? ' file' : ' files');
      const before = source ? 'before “' + words(source.text) + '”' : 'an earlier checkpoint';
      const text = entry.kind !== 'restore'
        ? (missed ? 'Files partly restored to ' + before + ': ' + files(missed) + ' could not be restored (listed below). Everything else is as it was then.' : 'Files restored to ' + before + '.')
        : (missed ? 'Restore partly undone: ' + files(missed) + ' could not be put back (listed below).' : 'Restore undone. The files are as they were before it.');
      upsert(session, { id: newId('i_'), type: 'info', text,
        detail: 'The agent’s memory of the conversation is not rewound.' + (missed && entry.kind !== 'restore' ? ' Undo restore puts every file back as it was just before this restore.' : ''),
        restored: true, partial: missed ? true : undefined, undo: entry.kind === 'restore' ? undefined : saved.record.id,
        failed: missed ? result.failed.slice(0, 50) : undefined, failedCount: missed > 50 ? missed : undefined });
      touch(session, { filesRestored: true });
      return { ok: true, partial: missed > 0, removed: result.removed, written: result.written, failed: result.failed.slice(0, MAX_LISTED), failedCount: missed, undo: saved.record.id };
    } finally { session.restoring = false; }
  }

  // For a fork (core/fork.mjs): the checkpoint taken right before the person's message `itemId`, and its files written into `cwd`,
  // a fresh worktree of the same repository. The session being forked is only read.
  function recordOf(id, itemId) {
    const entry = load(id).records.find(found => found.kind === 'turn' && found.itemId === itemId);
    if (!entry) throw new HttpError(409, 'This message has no checkpoint, so there are no files to fork from. Only a message that shows "Restore files to before this message" can be forked.');
    if (entry.gone) throw new HttpError(409, 'The checkpoint of this message was removed to keep the newest ' + cap.keep + '. It cannot be forked.');
    return entry;
  }
  async function materialize(entry, cwd) {
    const g = runner(cwd, Date.now() + 15000);
    if (!await treeExists(g, entry.tree)) throw new HttpError(409, 'Git no longer has the files of that checkpoint, so nothing was forked.');
    return apply(cwd, entry.tree);
  }

  // Delete the session's refs, in the repository that holds them. `forget` also stops anything more being saved for it.
  function drop(meta, { forget = false } = {}) {
    const state = load(meta.id);
    if (forget) state.forgotten = true;
    else { for (const entry of state.records) entry.gone = true; save(meta.id); }
    const dir = meta.worktree?.repo || meta.cwd;
    return serial(meta.id, () => dropRefs(dir, meta.id, store.root));
  }

  return { take, before, takeNote, overview, diff: diffOf, restore, drop, recordOf, materialize, limits: cap };
}
