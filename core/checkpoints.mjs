// Checkpoints: the state of a session's folder, saved right before each message reaches the agent, and the
// means to put the files back. See docs/checkpoints.md.
//
// A checkpoint is a Git commit that nobody checks out. It is made with plumbing and a temporary index, so the
// branch, HEAD, the real index and every file stay as they are, and it lives under refs/agentsutra/checkpoints/<session>/<n>,
// which `git push` of a branch never sends. Nothing here runs a hook or a shell.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { parseNumstat, splitPatch } from './git.mjs';
import { run } from './proc.mjs';
import { HttpError, clip, isDirectory, newId, now, writeAtomic } from './util.mjs';

export const REF_ROOT = 'refs/agentsutra/checkpoints/';
// What a checkpoint may cost. A turn waits for a checkpoint at most `ms`; a folder with more untracked data than
// `files` or `bytes` gets none, because writing it into Git would be slow and large.
export const DEFAULT_LIMITS = { ms: 6000, files: 20000, bytes: 200 * 1024 * 1024, restoreMs: 60000, keep: 50 };
const KEPT_RECORDS = 1000;
const MAX_STATS = 400;
const MAX_PATCH = 400 * 1024;
const IDENTITY = { GIT_AUTHOR_NAME: 'AgentSutra', GIT_AUTHOR_EMAIL: 'agentsutra@localhost', GIT_COMMITTER_NAME: 'AgentSutra', GIT_COMMITTER_EMAIL: 'agentsutra@localhost' };
export const RESTORE_NOTE = 'Note: the person restored the files in the working folder to an earlier state, so what you remember about them may be out of date. Read files again before relying on them.';

const refPrefix = id => REF_ROOT + id + '/';
const words = (text, count = 6) => {
  const list = String(text || '').trim().split(/\s+/).filter(Boolean);
  const head = list.slice(0, count).join(' ');
  return clip(head, 50).replace(/\s+/g, ' ') + (list.length > count || head.length > 50 ? '…' : '');
};

function gitRunner(cwd, { env, deadline, hooks }) {
  return async (args, options = {}) => {
    const left = deadline - Date.now();
    if (left <= 0) return { code: null, stdout: '', stderr: 'timed out', timedOut: true };
    // No hook, no filter-driven line-ending rewrite, no signing, and nothing is ever asked of the person.
    const safe = ['-c', 'core.hooksPath=' + hooks, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'commit.gpgsign=false', '-c', 'core.quotepath=off'];
    return run('git', [...safe, ...args], { cwd, env, timeout: left, maxBuffer: 512 * 1024 * 1024, ...options });
  };
}
const baseEnv = extra => ({ ...process.env, ...IDENTITY, GIT_TERMINAL_PROMPT: '0', ...extra });

// Remove every checkpoint ref of one session from the repository that holds them. Never throws.
export async function dropRefs(dir, sessionId, hooks = join(tmpdir(), 'agentsutra-no-hooks')) {
  if (!dir || !isDirectory(dir) || !/^[A-Za-z0-9_]+$/.test(sessionId)) return;
  mkdirSync(hooks, { recursive: true });
  const g = gitRunner(dir, { env: baseEnv(), deadline: Date.now() + 20000, hooks });
  const listed = await g(['for-each-ref', '--format=%(refname)', refPrefix(sessionId)]);
  const names = listed.code === 0 ? listed.stdout.split('\n').filter(Boolean) : [];
  if (names.length) await g(['update-ref', '--stdin'], { input: names.map(name => 'delete ' + name + '\n').join('') });
}

// A path from a tree, as the pieces of a name inside the folder, or null for anything that could leave it.
function pieces(path) {
  if (!path || path.includes('\0') || path.includes('�') || path.startsWith('/') || path.endsWith('/')) return null;
  const list = path.split('/');
  const windows = process.platform === 'win32';
  for (const piece of list) {
    if (!piece || piece === '.' || piece === '..' || piece.toLowerCase() === '.git') return null;
    if (windows && /[\\:]/.test(piece)) return null;
  }
  return list;
}

// The folder that holds the last piece of a path, checked one step at a time: a link or a file in the way is never
// followed. With `create`, missing folders are made. Returns null when a step is not a plain folder.
function parentOf(root, list, create) {
  let dir = root;
  for (const piece of list.slice(0, -1)) {
    dir = join(dir, piece);
    let stat = null;
    try { stat = lstatSync(dir); } catch { /* not there */ }
    if (!stat) {
      if (!create) return null;
      try { mkdirSync(dir); } catch { return null; }
      continue;
    }
    if (!stat.isDirectory()) return null;
  }
  return dir;
}

export function createCheckpoints({ store, get, leaving, publishing, upsert, touch, blocked, items, limits = {} }) {
  const cap = { ...DEFAULT_LIMITS, ...limits };
  const hooks = join(store.root, 'no-hooks');
  const states = new Map();   // session id -> the saved list
  const queues = new Map();   // session id -> promise of the work in front
  const statCache = new Map();

  // One thing at a time per session: two checkpoints, or a restore, never share a temporary index.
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
  const env = (id, extra) => baseEnv(extra);

  // ---- taking one ---------------------------------------------------------
  // The tree of every tracked file and every untracked file that is not ignored, below `cwd`.
  async function snapshot(meta, ms) {
    const cwd = meta.cwd;
    const deadline = Date.now() + ms;
    mkdirSync(hooks, { recursive: true });
    const temp = resolve(store.sessionDir(meta.id), 'checkpoint.index');
    mkdirSync(dirname(temp), { recursive: true });
    const plain = gitRunner(cwd, { env: env(meta.id), deadline, hooks });
    const g = gitRunner(cwd, { env: env(meta.id, { GIT_INDEX_FILE: temp }), deadline, hooks });
    const timedOut = result => result.timedOut || Date.now() >= deadline;
    const where = await plain(['rev-parse', '--is-inside-work-tree', '--show-prefix', '--git-path', 'index']);
    if (timedOut(where)) return { skipped: 'timeout' };
    const lines = where.stdout.split('\n');
    if (where.code !== 0 || lines[0] !== 'true') return { skipped: 'not-git' };
    const prefix = lines[1] || '';
    const realIndex = resolve(cwd, lines[2] || '.git/index');
    try {
      const others = await plain(['ls-files', '--others', '--exclude-standard', '-z']);
      if (timedOut(others)) return { skipped: 'timeout' };
      if (others.code === 0) {
        const names = others.stdout.split('\0').filter(Boolean);
        let bytes = 0;
        if (names.length > cap.files) return { skipped: 'too-large', detail: names.length + ' untracked files' };
        for (const name of names) {
          try { bytes += lstatSync(join(cwd, name)).size; } catch { /* gone */ }
          if (bytes > cap.bytes) return { skipped: 'too-large', detail: 'more than ' + Math.round(cap.bytes / 1048576) + ' MB of untracked files' };
        }
      }
      rmSync(temp, { force: true });
      // The temporary index starts as a copy of the real one, so a tracked file that a .gitignore line also names is kept.
      if (existsSync(realIndex)) copyFileSync(realIndex, temp);
      const added = await g(['add', '-A', '--', '.']);
      if (timedOut(added)) return { skipped: 'timeout' };
      if (added.code !== 0) return { skipped: 'error', detail: added.stderr.trim().split('\n').slice(-1)[0] };
      let written = await g(['write-tree', ...(prefix ? ['--prefix=' + prefix] : [])]);
      if (timedOut(written)) return { skipped: 'timeout' };
      if (written.code !== 0 && prefix) written = await g(['mktree'], { input: '' });   // a folder with nothing in it
      if (written.code !== 0) return { skipped: 'error', detail: written.stderr.trim().split('\n').slice(-1)[0] };
      return { tree: written.stdout.trim(), g: plain, deadline };
    } finally { rmSync(temp, { force: true }); rmSync(temp + '.lock', { force: true }); }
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
          if (made.code !== 0 || !sha) { state.nextRef--; return { skipped: made.timedOut ? 'timeout' : 'error', note: skipText(made.timedOut ? 'timeout' : 'error', made.stderr.trim().split('\n').slice(-1)[0], ms) }; }
          const set = await snap.g(['update-ref', refPrefix(meta.id) + number, sha]);
          if (set.code !== 0) { state.nextRef--; return { skipped: 'error', note: skipText('error', set.stderr.trim().split('\n').slice(-1)[0], ms) }; }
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
    const g = gitRunner(meta.cwd, { env: env(meta.id), deadline: Date.now() + 15000, hooks });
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
    const g = gitRunner(meta.cwd, { env: env(id), deadline: Date.now() + 30000, hooks });
    const running = !!session.busy || !!session.restoring;
    const out = { off: state.off, running, turns: [] };
    if (!isDirectory(meta.cwd) || meta.closed) { out.off = out.off || 'closed'; return out; }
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
    const g = gitRunner(meta.cwd, { env: env(id), deadline: Date.now() + 30000, hooks });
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
  // Makes the tracked and untracked-not-ignored files below `cwd` equal to `tree`. Ignored files are never looked at.
  async function apply(cwd, tree) {
    const deadline = Date.now() + cap.restoreMs;
    mkdirSync(hooks, { recursive: true });
    const g = gitRunner(cwd, { env: env(), deadline, hooks });
    const root = realpathSync(cwd);
    const listed = await g(['ls-tree', '-r', '-z', '-l', tree], { binary: true });
    const current = await g(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { binary: true });
    if (listed.code !== 0 || current.code !== 0) throw new HttpError(409, 'Git could not read the checkpoint, so nothing was restored.');
    const wanted = [], keep = new Set(), keepDirs = new Set();
    for (const row of listed.stdout.toString('utf8').split('\0')) {
      const found = /^(\d+) (\w+)\s+([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/.exec(row);
      if (!found) continue;
      const [, mode, type, sha, size, path] = found;
      keep.add(path);
      const list = path.split('/');
      for (let i = 1; i < list.length; i++) keepDirs.add(list.slice(0, i).join('/'));
      if (type === 'blob' && ['100644', '100755', '120000'].includes(mode)) wanted.push({ mode, sha, size: Number(size), path });
    }
    const algorithm = wanted[0]?.sha.length === 64 ? 'sha256' : 'sha1';
    const failed = [];
    let removed = 0, written = 0;
    const yieldNow = () => new Promise(done => setImmediate(done));
    const late = () => Date.now() > deadline;

    // Files that are not in the checkpoint go first, so a name that changed between file and folder can be written.
    const emptied = new Set();
    let count = 0;
    for (const name of new Set(current.stdout.toString('utf8').split('\0').filter(Boolean))) {
      if (name.endsWith('/') || keep.has(name)) continue;
      if (++count % 200 === 0) await yieldNow();
      if (late()) { failed.push({ path: name, reason: 'ran out of time' }); continue; }
      const list = pieces(name);
      const parent = list && parentOf(root, list, false);
      if (!parent) continue;   // not a place that is really inside the folder: left alone
      const full = join(parent, list.at(-1));
      try {
        const stat = lstatSync(full);
        if (stat.isDirectory()) continue;
        unlinkSync(full);
        removed++;
        emptied.add(parent);
      } catch (error) { if (error.code !== 'ENOENT') failed.push({ path: name, reason: error.code || error.message }); }
    }
    // Folders that the removal left empty and the checkpoint does not have.
    for (const dir of [...emptied].sort((a, b) => b.length - a.length)) {
      let at = dir;
      while (at !== root && at.startsWith(root + sep)) {
        const rel = at.slice(root.length + 1).split(sep).join('/');
        if (keepDirs.has(rel)) break;
        try { rmdirSync(at); } catch { break; }
        at = dirname(at);
      }
    }

    // Which files differ from what is on disk. A file is compared by its Git hash, so only changed ones are read from Git.
    const todo = [];
    count = 0;
    for (const entry of wanted.sort((a, b) => a.path.localeCompare(b.path))) {
      if (++count % 200 === 0) await yieldNow();
      if (late()) { failed.push({ path: entry.path, reason: 'ran out of time' }); continue; }
      const list = pieces(entry.path);
      if (!list) { failed.push({ path: entry.path, reason: 'the name is not one that can be written safely' }); continue; }
      const executable = entry.mode === '100755';
      const parent = parentOf(root, list, false);
      let stat = null;
      if (parent) { try { stat = lstatSync(join(parent, list.at(-1))); } catch { /* missing */ } }
      if (stat?.isFile() && entry.mode !== '120000' && stat.size === entry.size) {
        let same = false;
        try {
          const data = readFileSync(join(parent, list.at(-1)));
          same = createHash(algorithm).update('blob ' + data.length + '\0').update(data).digest('hex') === entry.sha;
        } catch { /* unreadable: write it again */ }
        if (same) {
          if (process.platform !== 'win32' && !!(stat.mode & 0o111) !== executable) { try { chmodSync(join(parent, list.at(-1)), executable ? 0o755 : 0o644); written++; } catch { /* leave it */ } }
          continue;
        }
      }
      todo.push({ ...entry, list });
    }

    // Read the changed files out of Git in batches, then write each one beside its place and rename it over.
    for (let from = 0; from < todo.length;) {
      let to = from, bytes = 0;
      while (to < todo.length && (to === from || bytes + todo[to].size <= 64 * 1024 * 1024)) bytes += todo[to++].size;
      const batch = todo.slice(from, to);
      from = to;
      if (late()) { for (const entry of batch) failed.push({ path: entry.path, reason: 'ran out of time' }); continue; }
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
        if (!content) { failed.push({ path: entry.path, reason: 'Git could not read it' }); continue; }
        const parent = parentOf(root, entry.list, true);
        if (!parent) { failed.push({ path: entry.path, reason: 'a file or link that Git ignores is in the way' }); continue; }
        const full = join(parent, entry.list.at(-1));
        const temp = join(parent, '.agentsutra-' + randomBytes(5).toString('hex') + '.tmp');
        try {
          let stat = null;
          try { stat = lstatSync(full); } catch { /* new file */ }
          if (stat?.isDirectory()) throw Object.assign(new Error(), { code: 'a folder with ignored files is in the way' });
          if (entry.mode === '120000') symlinkSync(content.toString('utf8'), temp);
          else {
            const mode = entry.mode === '100755' ? 0o755 : 0o644;
            writeFileSync(temp, content, { flag: 'wx', mode });
            if (process.platform !== 'win32') chmodSync(temp, mode);
          }
          renameSync(temp, full);
          written++;
        } catch (error) {
          try { unlinkSync(temp); } catch { /* never made */ }
          failed.push({ path: entry.path, reason: entry.mode === '120000' && process.platform === 'win32' && error.code === 'EPERM' ? 'Windows did not allow a symbolic link here' : error.code || error.message });
        }
      }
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
    session.restoring = true;
    try {
      const g = gitRunner(meta.cwd, { env: env(id), deadline: Date.now() + 15000, hooks });
      if (!await treeExists(g, entry.tree)) throw new HttpError(409, 'Git no longer has the files of that checkpoint, so nothing was restored.');
      // The state now is saved first, so the restore can be undone.
      const saved = await take(meta, { kind: 'restore' });
      if (!saved.record) throw new HttpError(409, 'The files as they are now could not be saved first, so nothing was restored. ' + (saved.note || '') );
      const result = await apply(meta.cwd, entry.tree);
      const source = entry.kind === 'restore' ? null : items(session).find(item => item.id === entry.itemId);
      const text = source
        ? 'Files restored to before “' + words(source.text) + '”.'
        : 'Restore undone. The files are as they were before it.';
      upsert(session, { id: newId('i_'), type: 'info', text: text + (result.failed.length ? ' ' + result.failed.length + (result.failed.length === 1 ? ' file' : ' files') + ' could not be restored.' : ''),
        detail: 'The agent’s memory of the conversation is not rewound.', restored: true, undo: entry.kind === 'restore' ? undefined : saved.record.id,
        failed: result.failed.length ? result.failed.slice(0, 20) : undefined });
      touch(session, { filesRestored: true });
      return { ok: true, removed: result.removed, written: result.written, failed: result.failed.slice(0, 20), undo: saved.record.id };
    } finally { session.restoring = false; }
  }

  // Delete the session's refs, in the repository that holds them. `forget` also stops anything more being saved for it.
  function drop(meta, { forget = false } = {}) {
    const state = load(meta.id);
    if (forget) state.forgotten = true;
    else { for (const entry of state.records) entry.gone = true; save(meta.id); }
    const dir = meta.worktree?.repo || meta.cwd;
    return serial(meta.id, () => dropRefs(dir, meta.id, hooks));
  }

  return { take, before, takeNote, overview, diff: diffOf, restore, drop, limits: cap };
}
