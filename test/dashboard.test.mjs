import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bucketOf } from '../core/dashboard.mjs';
import { git, idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';

// An independent size count, so the test does not trust the code under test.
function treeSize(path) {
  const info = lstatSync(path);
  if (!info.isDirectory()) return info.size;
  return readdirSync(path).reduce((sum, name) => sum + treeSize(join(path, name)), 0);
}
const bytes = (path, count) => writeFileSync(path, 'x'.repeat(count));

// One project with a session in every state the board knows about.
async function fixture(t) {
  const repo = tempRepo(t);
  const env = await startApp(t);
  const { call, until, start } = env;
  const project = await call('POST', 'projects', { path: repo });
  const make = async (prompt, mode) => (await start(project.id, prompt, { mode }))[0];

  const running = await make('slow and steady', 'full');
  await until(running.id, view => view.session.status === 'running');
  const asking = await make('Please add a note', 'ask');
  await until(asking.id, waiting);
  const review = await make('Add a note for review', 'auto-edit');
  await until(review.id, idle);
  const merged = await make('Add a note to merge', 'auto-edit');
  await until(merged.id, idle);
  await call('POST', 'sessions/' + merged.id + '/git', { action: 'merge' });
  const failed = await make('please fail now', 'auto-edit');
  await until(failed.id, view => view.session.status === 'error');
  t.after(() => call('POST', 'sessions/' + running.id + '/interrupt', {}).catch(() => {}));
  return { ...env, repo, project, running, asking, review, merged, failed };
}

const idsOf = list => list.map(entry => entry.id).sort();

test('every session lands in exactly one bucket', async t => {
  const f = await fixture(t);
  const data = await f.call('GET', 'dashboard?fresh=1');

  assert.deepEqual(idsOf(data.buckets.working), [f.running.id]);
  assert.deepEqual(idsOf(data.buckets['needs-you']), [f.asking.id]);
  assert.deepEqual(idsOf(data.buckets.review), [f.review.id], 'only unmerged work with something to look at');
  assert.deepEqual(idsOf(data.buckets.failed), [f.failed.id]);
  assert.deepEqual(idsOf(data.buckets.done), [f.merged.id], 'a merged session is done');
  assert.deepEqual(data.counts, { working: 1, 'needs-you': 1, review: 1, failed: 1, done: 1 });

  const waitingCard = data.buckets['needs-you'][0];
  assert.match(waitingCard.pending.title, /SUTRA_DEMO\.md/, 'the card says what the agent is asking');
  const reviewCard = data.buckets.review[0];
  assert.equal(reviewCard.worktree.dirty, 1);
  assert.equal(reviewCard.worktree.merged, false);

  const [entry] = data.projects;
  assert.equal(entry.id, f.project.id);
  assert.equal(entry.git, true);
  assert.equal(entry.branch, 'main');
  assert.equal(entry.dirty, 0);
  assert.deepEqual(entry.sessions, data.counts);

  // Archived sessions leave the board but their worktrees still use disk.
  await f.call('PATCH', 'sessions/' + f.review.id, { archived: true });
  const after = await f.call('GET', 'dashboard');
  assert.equal(after.counts.review, 0);
  assert.ok(after.worktrees.some(row => row.sessionId === f.review.id));
});

test('bucketOf follows the rules in order', () => {
  const tree = { path: '/x', branch: 'b', base: 'abc' };
  assert.equal(bucketOf({ status: 'running', worktree: tree }, { dirty: 3, ahead: 0 }), 'working');
  assert.equal(bucketOf({ status: 'waiting' }, null), 'needs-you');
  assert.equal(bucketOf({ status: 'idle', worktree: tree }, { dirty: 0, ahead: 2 }), 'review');
  assert.equal(bucketOf({ status: 'idle', worktree: tree }, { dirty: 0, ahead: 0 }), 'done');
  assert.equal(bucketOf({ status: 'idle', worktree: { ...tree, merged: true } }, { dirty: 1, ahead: 1 }), 'done');
  assert.equal(bucketOf({ status: 'idle', worktree: { ...tree, removed: true } }, { dirty: 1, ahead: 1 }), 'done');
  assert.equal(bucketOf({ status: 'idle' }, null), 'done', 'no worktree, nothing to review');
  assert.equal(bucketOf({ status: 'error', worktree: tree }, { dirty: 0, ahead: 0 }), 'failed');
});

test('worktree rows report real sizes, changes and branches', async t => {
  const f = await fixture(t);
  const target = f.review;
  bytes(join(target.worktree.path, 'blob.bin'), 123456);
  mkdirSync(join(target.worktree.path, 'deep', 'er'), { recursive: true });
  bytes(join(target.worktree.path, 'deep', 'er', 'file.txt'), 777);
  symlinkSync('/', join(target.worktree.path, 'loop'));   // must be counted as a link, never followed

  const data = await f.call('GET', 'dashboard?fresh=1');
  const row = data.worktrees.find(entry => entry.sessionId === target.id);
  assert.equal(row.bytes, treeSize(target.worktree.path));
  assert.ok(row.bytes > 123456 + 777);
  assert.equal(row.branch, target.worktree.branch);
  assert.equal(row.baseBranch, 'main');
  assert.equal(row.dirty, 4, 'notes file, blob, deep file and the link are uncommitted');
  assert.equal(row.merged, false);
  assert.equal(row.path, target.worktree.path);
  assert.equal(data.worktrees.find(entry => entry.sessionId === f.merged.id).merged, true);
  assert.equal(data.totals.worktrees, 5);
  assert.equal(data.totals.bytes, data.worktrees.reduce((sum, entry) => sum + entry.bytes, 0));
  assert.equal(data.totals.pending, 0);
  assert.equal(data.worktrees.find(entry => entry.sessionId === f.running.id).canDiscard, false);
});

test('sizes are cached for a minute unless a fresh count is asked for', async t => {
  const f = await fixture(t);
  const path = f.review.worktree.path;
  const first = (await f.call('GET', 'dashboard?fresh=1')).worktrees.find(row => row.sessionId === f.review.id).bytes;
  bytes(join(path, 'later.bin'), 5000);
  const cached = (await f.call('GET', 'dashboard')).worktrees.find(row => row.sessionId === f.review.id).bytes;
  assert.equal(cached, first, 'the cached size is served');
  const fresh = (await f.call('GET', 'dashboard?fresh=1')).worktrees.find(row => row.sessionId === f.review.id).bytes;
  assert.equal(fresh, first + 5000);
});

test('folders nobody refers to are listed as orphans, and symlinks are ignored', async t => {
  const f = await fixture(t);
  const root = f.app.store.worktreesDir;
  const stray = join(root, f.project.id, 's_gone00000000');
  mkdirSync(join(stray, 'sub'), { recursive: true });
  bytes(join(stray, 'sub', 'a.txt'), 1000);
  const other = join(root, 'pr_deleted', 'x');
  mkdirSync(other, { recursive: true });
  bytes(join(other, 'b.txt'), 50);
  const outside = tempDir(t);
  bytes(join(outside, 'precious.txt'), 10);
  symlinkSync(outside, join(root, f.project.id, 'sneaky'));

  const data = await f.call('GET', 'dashboard?fresh=1');
  assert.deepEqual(data.orphans.map(entry => entry.path).sort(), [other, stray].sort());
  assert.equal(data.orphans.find(entry => entry.path === stray).bytes, 1000);
  assert.equal(data.totals.orphans, 2);
  assert.equal(data.totals.orphanBytes, 1050);
  assert.equal(data.worktrees.length, 5, 'sessions\' own folders are not orphans');
});

test('cleanup removes orphans and nothing else', async t => {
  const f = await fixture(t);
  const root = f.app.store.worktreesDir;
  const stray = join(root, f.project.id, 's_gone00000000');
  mkdirSync(stray, { recursive: true });
  bytes(join(stray, 'a.txt'), 2048);
  const outside = tempDir(t);
  bytes(join(outside, 'precious.txt'), 10);
  symlinkSync(outside, join(root, f.project.id, 'sneaky'));

  // The browser may send whatever it likes; only the server's own listing counts.
  const result = await f.call('POST', 'dashboard/cleanup', { target: 'orphans', paths: [outside, '/'], ids: [f.review.id], path: outside });
  assert.deepEqual(result.orphans.map(entry => entry.path), [stray]);
  assert.equal(result.freedBytes, 2048);
  assert.ok(!existsSync(stray));
  assert.ok(existsSync(join(outside, 'precious.txt')), 'a symlink out of the worktrees folder is never followed');
  assert.ok(existsSync(f.review.worktree.path), 'live worktrees are untouched');
  assert.equal((await f.call('GET', 'dashboard?fresh=1')).orphans.length, 0);
});

test('cleaning merged worktrees discards only merged, idle ones', async t => {
  const f = await fixture(t);
  const before = (await f.call('GET', 'dashboard?fresh=1')).worktrees.find(row => row.sessionId === f.merged.id).bytes;
  const result = await f.call('POST', 'dashboard/cleanup', { target: 'merged' });
  assert.deepEqual(result.removed.map(entry => entry.id), [f.merged.id]);
  assert.equal(result.freedBytes, before);
  assert.ok(!existsSync(f.merged.worktree.path));
  assert.ok(git(f.repo, 'branch', '--list', f.merged.worktree.branch).includes(f.merged.worktree.branch), 'the merged branch is kept');
  for (const kept of [f.review, f.running, f.asking, f.failed]) assert.ok(existsSync(kept.worktree.path), kept.id + ' keeps its worktree');
  const data = await f.call('GET', 'dashboard');
  assert.equal(data.worktrees.length, 4);
  assert.equal(data.worktrees.some(row => row.sessionId === f.merged.id), false);
});

test('cleanup by session id discards unmerged work, and refuses sessions that are busy', async t => {
  const f = await fixture(t);
  for (const busy of [f.running, f.asking]) {
    await assert.rejects(f.call('POST', 'dashboard/cleanup', { target: 'sessions', ids: [f.review.id, busy.id] }), error => error.status === 409);
    assert.ok(existsSync(busy.worktree.path));
  }
  assert.ok(existsSync(f.review.worktree.path), 'a refused request removes nothing, not even the allowed ids');
  await assert.rejects(f.call('POST', 'dashboard/cleanup', { target: 'sessions', ids: ['s_nope'] }), error => error.status === 404);
  await assert.rejects(f.call('POST', 'dashboard/cleanup', { target: 'sessions', ids: [] }), error => error.status === 400);
  await assert.rejects(f.call('POST', 'dashboard/cleanup', { target: 'everything' }), error => error.status === 400);

  const result = await f.call('POST', 'dashboard/cleanup', { target: 'sessions', ids: [f.review.id, f.failed.id] });
  assert.deepEqual(idsOf(result.removed), idsOf([f.review, f.failed]));
  assert.ok(result.freedBytes > 0);
  assert.ok(!existsSync(f.review.worktree.path));
  assert.equal(git(f.repo, 'branch', '--list', f.review.worktree.branch), '', 'an unmerged branch goes with its worktree');
  const data = await f.call('GET', 'dashboard');
  assert.equal(data.counts.review, 0);
  assert.equal(data.counts.failed, 0, 'discarded sessions are archived and leave the board');
});

test('a session whose recorded path leads outside the worktrees folder is never deleted', async t => {
  const f = await fixture(t);
  const outside = tempDir(t);
  bytes(join(outside, 'precious.txt'), 10);
  const [victim] = await f.start(f.project.id, undefined, { mode: 'ask', prompt: undefined });
  // Simulate a tampered or corrupted record.
  f.app.hub.sessions().find(meta => meta.id === victim.id).worktree.path = outside;
  f.app.hub.sessions().find(meta => meta.id === victim.id).worktree.merged = true;

  for (const body of [{ target: 'sessions', ids: [victim.id] }, { target: 'merged' }]) {
    const result = await f.call('POST', 'dashboard/cleanup', body);
    assert.ok(!result.removed.some(entry => entry.id === victim.id));
    assert.ok(result.skipped.some(entry => entry.id === victim.id && /outside/.test(entry.reason)));
    assert.ok(existsSync(join(outside, 'precious.txt')));
  }
});
