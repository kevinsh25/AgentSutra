import { lstat, opendir, readdir, realpath, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { dropRefs } from './checkpoints.mjs';
import { pruneWorktrees, repoInfo, repoOfWorktree, worktreeStatus } from './git.mjs';
import { setupUnsettled } from './setup.mjs';
import { HttpError, isDirectory, now } from './util.mjs';

export const BUCKETS = ['working', 'needs-you', 'review', 'failed', 'done'];
const SIZE_TTL = 60000;        // how long a measured folder size is trusted
const STATUS_TTL = 5000;       // coalesces bursts of requests, e.g. several turns ending together
const WAIT_BUDGET = 1200;      // how long one request waits for sizes before answering with nulls
const DONE_LIMIT = 100;        // the Done column lists the newest sessions only; counts stay exact

const working = meta => meta.status === 'running' || meta.status === 'waiting' || meta.check?.status === 'running' || meta.setup?.status === 'running';
const liveTree = meta => (meta.worktree && !meta.worktree.removed ? meta.worktree : null);
// What a worktree's changes are counted against. After a merge only work done since then counts; an
// older merge that did not record its commit has no way to tell, so only uncommitted files count.
const baseOf = tree => (tree.merged ? tree.mergedAt || null : tree.base);
const NEW_FOLDER_GRACE = 120000;   // a folder this young may still be filling up

// Where a session belongs on the board. `work` is the git summary of its
// worktree, if it has one that still exists.
export function bucketOf(meta, work) {
  if (meta.status === 'running') return 'working';
  if (meta.status === 'waiting') return 'needs-you';
  if (setupUnsettled(meta) && !meta.closed) return 'needs-you';   // setup still needs the person's answer, also after Stop or a restart
  const tree = liveTree(meta);
  if (tree && work && (work.dirty > 0 || work.ahead > 0)) return 'review';   // merged ones too: work done after the merge is still unsaved
  if (meta.status === 'error') return 'failed';
  return 'done';
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; out[index] = await fn(items[index], index); }
  }));
  return out;
}

function gate(limit) {
  let active = 0;
  const waiting = [];
  const release = () => { active--; waiting.shift()?.(); };
  return async fn => {
    if (active >= limit) await new Promise(resume => waiting.push(resume));
    active++;
    try { return await fn(); } finally { release(); }
  };
}

// Total size of the files under `root`. Never follows symlinks, and only ever
// awaits file system calls, so a tree with hundreds of thousands of files
// cannot stall the server.
async function walk(root) {
  let first;
  try { first = await lstat(root); } catch { return 0; }
  if (!first.isDirectory()) return first.size;
  let total = 0, running = 0;
  const queue = [root];
  async function scan(dir) {
    let handle;
    try { handle = await opendir(dir); } catch { return; }   // unreadable or vanished
    const files = [];
    try {
      for await (const entry of handle) {
        if (entry.isDirectory()) queue.push(join(dir, entry.name));
        else files.push(join(dir, entry.name));
        if (files.length >= 128) { const n = await sizes(files.splice(0)); total += n; }   // read `total` after the await, not before
      }
    } catch { /* the folder changed while it was read */ }
    if (files.length) { const n = await sizes(files); total += n; }
  }
  async function sizes(paths) {
    let sum = 0;
    await Promise.all(paths.map(async path => {
      try {
        const info = await lstat(path);
        if (info.isDirectory()) queue.push(path); else sum += info.size;   // some file systems do not report types while listing
      } catch { /* deleted meanwhile */ }
    }));
    return sum;
  }
  await new Promise(done => {
    const pump = () => {
      while (running < 4 && queue.length) {
        running++;
        scan(queue.pop()).finally(() => { running--; pump(); });
      }
      if (!running && !queue.length) done();
    };
    pump();
  });
  return total;
}

export function createDashboard({ store, hub }) {
  // A command, a terminal or an action a person started is as much in use as a running check or setup.
  const busy = meta => working(meta) || hub.commandRunning(meta.id) || hub.terminals.hasRunning(meta.id) || hub.actionRunning(meta.id);
  const measuring = gate(3);
  const sizeCache = new Map();    // path -> { bytes, at }
  const inflight = new Map();     // path -> Promise<number>
  const statusCache = new Map();  // path -> { value, at }
  let cleaning = false;

  function measure(path, fresh) {
    if (fresh) sizeCache.delete(path);
    const cached = sizeCache.get(path);
    if (cached && now() - cached.at < SIZE_TTL) return Promise.resolve(cached.bytes);
    if (inflight.has(path)) return inflight.get(path);
    const job = measuring(() => walk(path)).then(bytes => { sizeCache.set(path, { bytes, at: now() }); return bytes; })
      .finally(() => inflight.delete(path));
    inflight.set(path, job);
    return job;
  }
  const peek = path => sizeCache.get(path)?.bytes ?? null;
  const forget = path => { sizeCache.delete(path); statusCache.delete(path); };

  async function statusOf(path, base, fresh) {
    const key = path + '\0' + (base || '');
    const cached = statusCache.get(key);
    if (!fresh && cached && now() - cached.at < STATUS_TTL) return cached.value;
    const value = await worktreeStatus(path, base);
    statusCache.set(key, { value, at: now() });
    return value;
  }

  // Is this path inside the worktrees folder once symlinks are resolved?
  async function contained(path) {
    try {
      const root = await realpath(store.worktreesDir);
      let real;
      try { real = await realpath(path); } catch { real = resolve(path); }   // already gone: judge by its name
      return real.startsWith(root + sep) || (real === resolve(path) && resolve(path).startsWith(resolve(store.worktreesDir) + sep));
    } catch { return false; }
  }

  function pendingRequest(meta) {
    // A setup that did not finish waits for the person before anything is sent to the agent.
    if (setupUnsettled(meta)) return { id: 'setup', title: meta.setup.status === 'held' ? 'Setup did not run: this worktree contains changes made by another agent. Run it or continue without it.' : 'Setup did not finish. Run it again or continue without it.', kind: 'setup' };
    try {
      const { items } = hub.session(meta.id);
      const item = [...items].reverse().find(entry => entry.type === 'permission' && entry.status === 'pending');
      return item ? { id: item.id, title: String(item.title || item.toolName || 'Asking for permission').slice(0, 300), kind: item.kind || 'other' } : null;
    } catch { return null; }
  }

  function referenced() {
    const known = new Set();
    for (const meta of hub.sessions()) {
      const tree = liveTree(meta);
      if (tree) known.add(resolve(tree.path));
    }
    for (const path of hub.pendingWorktrees()) known.add(resolve(path));   // still being created
    return known;
  }

  async function findOrphans(fresh, projectId) {
    const root = store.worktreesDir;
    let projects;
    try { projects = await readdir(root, { withFileTypes: true }); } catch { return []; }
    const known = referenced();
    for (const path of [...known]) { try { known.add(await realpath(path)); } catch { /* not on disk */ } }
    const found = [];
    for (const project of projects) {
      if (!project.isDirectory()) continue;   // a symlink here could lead anywhere
      if (projectId && project.name !== projectId) continue;
      let children;
      try { children = await readdir(join(root, project.name), { withFileTypes: true }); } catch { continue; }
      for (const child of children) {
        if (!child.isDirectory()) continue;
        const path = join(root, project.name, child.name);
        let real;
        try { real = await realpath(path); } catch { continue; }
        if (known.has(resolve(path)) || known.has(real)) continue;
        const owner = store.state.projects.find(entry => entry.id === project.name);
        let modified = null;
        try { modified = (await lstat(path)).mtimeMs; } catch { /* gone */ }
        if (modified !== null && now() - modified < NEW_FOLDER_GRACE) continue;
        found.push({ path, projectId: project.name, project: owner?.name || null, name: child.name, modifiedAt: modified });
      }
    }
    if (fresh) for (const orphan of found) sizeCache.delete(orphan.path);
    return found;
  }

  async function overview({ fresh = false } = {}) {
    const metas = hub.sessions();
    const projects = store.state.projects;
    const trees = metas.filter(meta => liveTree(meta));

    // Sizes start measuring right away and keep going after the response if they are slow.
    const orphans = await findOrphans(fresh);
    const paths = [...trees.map(meta => meta.worktree.path), ...orphans.map(orphan => orphan.path)];
    if (fresh) for (const path of paths) sizeCache.delete(path);
    const measured = paths.map(path => measure(path, false).catch(() => 0));
    for (const [path, entry] of sizeCache) if (now() - entry.at > 10 * 60000) sizeCache.delete(path);

    const present = new Set(trees.filter(meta => isDirectory(meta.worktree.path)).map(meta => meta.id));
    const [works, repos] = await Promise.all([
      mapLimit(trees, 6, meta => present.has(meta.id) ? statusOf(meta.worktree.path, baseOf(meta.worktree), fresh) : null),
      mapLimit(projects, 4, project => isDirectory(project.path) ? repoInfo(project.path) : { git: false, missing: true })
    ]);
    const work = new Map(trees.map((meta, index) => [meta.id, works[index]]));

    await Promise.race([Promise.allSettled(measured), new Promise(done => setTimeout(done, WAIT_BUDGET).unref())]);

    const counts = Object.fromEntries(BUCKETS.map(name => [name, 0]));
    const perProject = new Map(projects.map(project => [project.id, Object.fromEntries(BUCKETS.map(name => [name, 0]))]));
    const buckets = Object.fromEntries(BUCKETS.map(name => [name, []]));
    const titleOf = new Map(projects.map(project => [project.id, project.name]));

    for (const meta of metas.filter(entry => !entry.archived).sort((a, b) => b.updatedAt - a.updatedAt)) {
      const summary = work.get(meta.id) || null;
      const bucket = bucketOf(meta, summary);
      counts[bucket]++;
      if (perProject.has(meta.projectId)) perProject.get(meta.projectId)[bucket]++;
      if (bucket === 'done' && buckets.done.length >= DONE_LIMIT) continue;
      const tree = liveTree(meta);
      buckets[bucket].push({
        id: meta.id, title: meta.title, projectId: meta.projectId, project: titleOf.get(meta.projectId) || null,
        provider: meta.provider, status: meta.status, bucket, groupId: meta.groupId || null, updatedAt: meta.updatedAt,
        check: meta.check || null, picked: !!meta.picked,
        worktree: tree ? { branch: tree.branch, baseBranch: tree.baseBranch || null, merged: !!tree.merged,
          dirty: summary?.dirty ?? null, ahead: summary?.ahead ?? null, additions: summary?.additions ?? null, deletions: summary?.deletions ?? null } : null,
        pending: bucket === 'needs-you' ? pendingRequest(meta) : null
      });
    }

    const worktrees = trees.map(meta => {
      const tree = meta.worktree, summary = work.get(meta.id);
      return {
        sessionId: meta.id, title: meta.title, projectId: meta.projectId, project: titleOf.get(meta.projectId) || null,
        provider: meta.provider, status: meta.status, archived: !!meta.archived, groupId: meta.groupId || null,
        branch: tree.branch, baseBranch: tree.baseBranch || null, path: tree.path,
        bytes: present.has(meta.id) ? peek(tree.path) : 0, missing: !present.has(meta.id),
        dirty: summary?.dirty ?? 0, ahead: summary?.ahead ?? 0, merged: !!tree.merged,
        updatedAt: meta.updatedAt, canDiscard: !busy(meta)
      };
    }).sort((a, b) => b.updatedAt - a.updatedAt);

    const orphanRows = orphans.map(orphan => ({ ...orphan, bytes: peek(orphan.path) }));
    const sum = rows => rows.reduce((total, row) => total + (row.bytes || 0), 0);
    return {
      generatedAt: now(),
      projects: projects.map((project, index) => ({
        id: project.id, name: project.name, path: project.path, git: !!repos[index].git, missing: !!repos[index].missing,
        branch: repos[index].branch || null, dirty: repos[index].dirty || 0, check: project.check || null,
        sessions: perProject.get(project.id)
      })),
      counts, buckets, worktrees, orphans: orphanRows,
      totals: {
        worktrees: worktrees.length, bytes: sum(worktrees), orphans: orphanRows.length, orphanBytes: sum(orphanRows),
        pending: [...worktrees, ...orphanRows].filter(row => row.bytes === null).length   // sizes still being measured
      }
    };
  }

  // ---- cleanup --------------------------------------------------------------
  async function discard(meta) {
    const tree = liveTree(meta);
    if (!await contained(tree.path)) throw new HttpError(409, 'The worktree for "' + meta.title + '" is outside the AgentSutra worktrees folder, so it was left alone.');
    const before = isDirectory(tree.path) ? await measure(tree.path, false).catch(() => 0) : 0;
    await hub.gitAction(meta.id, { action: 'discard' });
    forget(tree.path);
    return { id: meta.id, title: meta.title, branch: tree.branch, bytes: isDirectory(tree.path) ? 0 : before };
  }

  async function removeOrphan(orphan) {
    // Re-read the disk and the sessions: nothing the browser or an earlier listing said is trusted.
    const root = await realpath(store.worktreesDir);
    const real = await realpath(orphan.path);
    if (real !== join(root, orphan.projectId, orphan.name)) throw new Error('not directly inside the worktrees folder');
    if (referenced().has(resolve(orphan.path)) || referenced().has(real)) throw new Error('a session uses it');
    const before = await measure(orphan.path, false).catch(() => 0);
    const repo = repoOfWorktree(real) || store.state.projects.find(entry => entry.id === orphan.projectId)?.path;
    await rm(real, { recursive: true, force: true, maxRetries: 3 });
    if (repo && isDirectory(repo)) { await pruneWorktrees(repo); await dropRefs(repo, orphan.name); }
    forget(orphan.path);
    return { path: orphan.path, bytes: before };
  }

  async function cleanup(body) {
    const target = body?.target;
    if (!['merged', 'orphans', 'sessions'].includes(target)) throw new HttpError(400, 'Choose what to clean up: merged, orphans or sessions.');
    if (cleaning) throw new HttpError(409, 'A cleanup is already running.');
    const metas = hub.sessions();
    let chosen = [];
    const projectId = body.projectId;
    if (projectId !== undefined && target !== 'sessions') {
      if (typeof projectId !== 'string' || !store.state.projects.some(entry => entry.id === projectId)) throw new HttpError(404, 'That project no longer exists.');
    }
    if (target === 'sessions') {
      const ids = body.ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string')) throw new HttpError(400, 'Send between 1 and 500 session ids.');
      for (const id of new Set(ids)) {
        const meta = metas.find(entry => entry.id === id);
        if (!meta) throw new HttpError(404, 'One of those sessions no longer exists.');
        if (busy(meta)) throw new HttpError(409, '"' + meta.title + '" is still ' + (meta.status === 'running' ? 'working' : meta.status === 'waiting' ? 'waiting for you' : meta.check?.status === 'running' ? 'running its check' : meta.setup?.status === 'running' ? 'running its setup' : 'running a command, a terminal or an action') + '. Stop it first, then discard its worktree.');
        chosen.push(meta);
      }
    } else if (target === 'merged') {
      chosen = metas.filter(meta => liveTree(meta)?.merged && (!projectId || meta.projectId === projectId));
    }

    cleaning = true;
    const result = { target, removed: [], orphans: [], skipped: [], freedBytes: 0 };
    try {
      if (target === 'orphans') {
        for (const orphan of await findOrphans(true, projectId)) {
          try {
            const done = await removeOrphan(orphan);
            result.orphans.push(done);
            result.freedBytes += done.bytes;
          } catch (error) { result.skipped.push({ path: orphan.path, reason: error.message }); }
        }
      } else {
        for (const meta of chosen) {
          if (!liveTree(meta)) { result.skipped.push({ id: meta.id, reason: 'It has no worktree to remove.' }); continue; }
          if (busy(meta)) { result.skipped.push({ id: meta.id, reason: 'It is still running.' }); continue; }
          try {
            if (target === 'merged' && isDirectory(liveTree(meta).path) && await contained(liveTree(meta).path)) {   // outside folders fall through to discard's own refusal
              // Work done after the merge is not saved anywhere; leave it for the person to look at.
              const tree = liveTree(meta), status = await statusOf(tree.path, baseOf(tree), true);
              if (!status.ok) { result.skipped.push({ id: meta.id, reason: 'Git could not check it for changes.' }); continue; }
              if (status.dirty > 0 || status.ahead > 0) { result.skipped.push({ id: meta.id, title: meta.title, reason: 'It has changes made after the merge.' }); continue; }
            }
            const done = await discard(meta);
            result.removed.push(done);
            result.freedBytes += done.bytes;
          } catch (error) { result.skipped.push({ id: meta.id, reason: error.message }); }
        }
      }
    } finally { cleaning = false; }
    return result;
  }

  return { overview, cleanup };
}

// One dashboard per store, created on first use.
const instances = new WeakMap();
export function dashboardFor(ctx) {
  if (!instances.has(ctx.store)) instances.set(ctx.store, createDashboard({ store: ctx.store, hub: ctx.hub }));
  return instances.get(ctx.store);
}
