// Checkpoints and restore (core/checkpoints.mjs). A scripted agent edits the session folder as told; nothing here needs a
// network, an account or a real agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { which } from '../core/util.mjs';
import { request as httpRequest } from 'node:http';
import { join, relative } from 'node:path';
import { cleanup, git, idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';

const { startServer } = await import('../core/server.mjs');
const windows = process.platform === 'win32';
const NO_TERMINAL = windows ? 'a terminal needs a pseudo-terminal, which is not opened on Windows' : !(which('python3') || which('script')) ? 'neither python3 nor script is installed' : false;

// An agent that speaks the Agent Client Protocol and does what a prompt of the form `OPS [json]` says, in its working folder.
const AGENT = `
import { appendFileSync, chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
const log = process.argv[3];
const out = message => process.stdout.write(JSON.stringify(message) + '\\n');
const sessions = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params = {} } = JSON.parse(line);
  const reply = result => out({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') reply({ protocolVersion: 1, agentInfo: { name: 'ops', title: 'Ops agent', version: '1' }, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [] });
  else if (method === 'session/new') {
    sessions.set('a1', params.cwd);
    reply({ sessionId: 'a1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'yolo', name: 'YOLO' }] } });
  } else if (method === 'session/set_mode') reply({});
  else if (method === 'session/prompt') {
    const cwd = sessions.get(params.sessionId);
    const text = params.prompt.map(part => part.text || '').join('\\n');
    appendFileSync(log, JSON.stringify(text) + '\\n');
    const found = /OPS (\\[[\\s\\S]*\\])/.exec(text);
    for (const op of found ? JSON.parse(found[1]) : []) {
      const path = op.path && join(cwd, op.path);
      if (op.write !== undefined) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, op.write); if (op.mode) chmodSync(path, op.mode); }
      else if (op.rm) rmSync(path, { recursive: true, force: true });
      else if (op.link) { mkdirSync(dirname(path), { recursive: true }); symlinkSync(op.link, path); }
      else if (op.chmod) chmodSync(path, op.chmod);
      else if (op.sleep) await new Promise(done => setTimeout(done, op.sleep));
    }
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
    reply({ stopReason: 'end_turn' });
  } else if (method === 'session/cancel') { /* nothing runs long enough to cancel, except a sleep that ends by itself */ }
  else if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown' } });
}`;

const ops = list => 'OPS ' + JSON.stringify(list);

// Every file below a folder, skipping Git's own, as path -> content (with [x] for an executable) or a link's target.
function listing(dir, { skip = () => false } = {}) {
  const out = {};
  const walk = folder => {
    for (const name of readdirSync(folder).sort()) {
      const full = join(folder, name), rel = relative(dir, full).split('\\').join('/');
      if (rel === '.git' || skip(rel)) continue;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out[rel] = '-> ' + readlinkSync(full);
      else if (stat.isDirectory()) walk(full);   // Git does not keep empty folders, so neither does a checkpoint
      else out[rel] = readFileSync(full, 'utf8') + (!windows && stat.mode & 0o111 ? ' [x]' : '');
    }
  };
  walk(dir);
  return out;
}

const refsOf = (repo, id) => git(repo, 'for-each-ref', '--format=%(refname)', 'refs/agentsutra/checkpoints/' + id + '/').split('\n').filter(Boolean);

async function setup(t, { limits, tracked = {}, ignore = true, remote = false, files = {} } = {}) {
  const repo = tempRepo(t);
  const dir = tempDir(t);
  for (const [name, text] of Object.entries({ 'a.txt': 'alpha\n', 'b.txt': 'bravo\n', 'dir/c.txt': 'charlie\n', 'tool.sh': '#!/bin/sh\necho hi\n', ...(ignore ? { '.gitignore': '*.log\n' } : {}), ...tracked })) {
    mkdirSync(join(repo, name, '..'), { recursive: true });
    writeFileSync(join(repo, name), text);
    if (name === 'tool.sh' && !windows) chmodSync(join(repo, name), 0o755);
  }
  if (!windows) { try { symlinkSync('a.txt', join(repo, 'link')); } catch { /* no links here */ } }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  let bare = null;
  if (remote) { bare = tempDir(t, 'sutra-remote-'); git(bare, 'init', '-q', '--bare'); git(repo, 'remote', 'add', 'origin', bare); }
  const script = join(dir, 'ops-agent.mjs'), log = join(dir, 'prompts.log');
  writeFileSync(script, AGENT);
  writeFileSync(log, '');
  const kit = await startApp(t, { checkpointLimits: limits });
  await kit.call('PUT', 'settings', { customAgents: [{ label: 'Ops', command: process.execPath, args: [script, 'acp', log] }] });
  const agent = kit.app.store.state.settings.customAgents[0].id;
  const project = await kit.call('POST', 'projects', { path: repo });
  const [session] = await kit.start(project.id, '', { agents: [{ provider: agent }], mode: 'full' });
  const base = 'sessions/' + session.id;
  // Sends a message and waits until its turn is over; returns the transcript item of that message.
  const turn = async text => {
    const before = (await kit.call('GET', base)).items.filter(item => item.type === 'user').length;
    await kit.call('POST', base + '/messages', { text });
    const view = await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length > before && !v.items.some(item => item.queued));
    return view.items.filter(item => item.type === 'user').at(-1);
  };
  const prompts = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const restore = id => kit.call('POST', base + '/checkpoints/' + id + '/restore', {});
  return { ...kit, repo, bare, project, session, base, turn, prompts, restore, work: join(session.cwd) };
}

const fails = async (promise, status, pattern) => {
  const error = await promise.then(() => null, caught => caught);
  assert.ok(error, 'expected a refusal');
  assert.equal(error.status, status, error.message);
  if (pattern) assert.match(error.data?.error || error.message, pattern);
  return error;
};

test('a turn that edits, adds and deletes files is undone exactly, and the undo can be undone', async t => {
  const s = await setup(t);
  const { work } = s;
  // The folder before the first message: an edited tracked file, an untracked file and an ignored file.
  writeFileSync(join(work, 'a.txt'), 'alpha edited by hand\n');
  writeFileSync(join(work, 'notes.md'), 'untracked notes\n');
  writeFileSync(join(work, 'debug.log'), 'ignored before\n');
  const before = listing(work);
  const first = await s.turn(ops([
    { path: 'a.txt', write: 'alpha rewritten\n' }, { path: 'b.txt', rm: true }, { path: 'new.txt', write: 'new\n' }, { path: 'notes.md', rm: true },
    { path: 'dir/c.txt', rm: true }, { path: 'deep/er/d.txt', write: 'deep\n' }, { path: 'debug.log', write: 'ignored after\n' }, { path: 'tool.sh', chmod: 0o644 }
  ]));
  assert.ok(first.checkpoint, 'the message carries its checkpoint');
  const after = listing(work);
  assert.notDeepEqual(after, before);
  const head = git(work, 'rev-parse', 'HEAD');

  const result = await s.restore(first.checkpoint);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failed, []);
  // Everything is as before, except the ignored file, which was never touched.
  const skip = rel => rel === 'debug.log';
  assert.deepEqual(listing(work, { skip }), Object.fromEntries(Object.entries(before).filter(([name]) => !skip(name))));
  assert.equal(readFileSync(join(work, 'debug.log'), 'utf8'), 'ignored after\n');
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, 'HEAD did not move');
  const view = await s.call('GET', s.base);
  const note = view.items.find(item => item.restored);
  assert.match(note.text, /^Files restored to before “OPS \[/);
  assert.match(note.detail, /memory of the conversation is not rewound/);
  assert.ok(note.undo, 'Undo restore is offered right after');

  // Undo the restore: the folder is as the turn left it.
  await s.restore(note.undo);
  assert.deepEqual(listing(work, { skip }), Object.fromEntries(Object.entries(after).filter(([name]) => !skip(name))));
  const again = (await s.call('GET', s.base)).items.filter(item => item.restored);
  assert.equal(again.length, 2);
  assert.match(again[1].text, /Restore undone/);
  assert.equal(again[1].undo, undefined, 'an undo has no undo of its own');
});

test('branch, HEAD and the real index stay put, and checkpoints are in no diff, commit list or branch list', async t => {
  const s = await setup(t);
  writeFileSync(join(s.work, 'staged.txt'), 'staged\n');
  git(s.work, 'add', 'staged.txt');
  writeFileSync(join(s.work, 'loose.txt'), 'loose\n');
  const state = () => ({ head: git(s.work, 'rev-parse', 'HEAD'), branches: git(s.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    index: git(s.work, 'ls-files', '-s'), status: git(s.work, 'status', '--porcelain'), log: git(s.work, 'log', '--oneline') });
  const was = state();
  const first = await s.turn(ops([{ path: 'a.txt', write: 'changed\n' }]));
  assert.ok(first.checkpoint);
  assert.deepEqual({ ...state(), status: undefined }, { ...was, status: undefined });
  assert.equal(refsOf(s.repo, s.session.id).length, 1);
  assert.match(refsOf(s.repo, s.session.id)[0], /\/1$/);
  // The checkpoint commit is not on the branch, and the folder's own status never mentions it.
  assert.equal(git(s.work, 'log', '--oneline', 'HEAD').split('\n').length, 2);
  const diff = await s.call('GET', s.base + '/diff');
  assert.deepEqual(diff.files.map(file => file.path).sort(), ['a.txt', 'loose.txt', 'staged.txt']);
  const info = await s.call('GET', 'projects/' + s.project.id + '/git');
  assert.ok(!info.branches.some(name => name.includes('agentsutra') || name.includes('checkpoint')), JSON.stringify(info.branches));
  const dash = await s.call('GET', 'dashboard');
  assert.ok(!JSON.stringify(dash).includes('agentsutra/checkpoints'));
  // The checkpoint commit has the fixed identity and holds the staged, loose and edited files as they were.
  const ref = refsOf(s.repo, s.session.id)[0];
  assert.equal(git(s.repo, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', ref), 'AgentSutra <agentsutra@localhost>|AgentSutra <agentsutra@localhost>');
  assert.equal(git(s.repo, 'show', ref + ':loose.txt'), 'loose');
  assert.equal(git(s.repo, 'show', ref + ':a.txt'), 'alpha');
  assert.equal(git(s.repo, 'ls-tree', '-r', '--name-only', ref).includes('staged.txt'), true);
  // Nothing was left behind in the session's data folder.
  assert.deepEqual(readdirSync(s.app.store.sessionDir(s.session.id)).filter(name => name.startsWith('checkpoint.index')), []);
});

test('a link planted by the agent is never followed out of the folder', { skip: windows && 'creating symbolic links needs a privilege on Windows' }, async t => {
  const s = await setup(t);
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'c.txt'), 'OUTSIDE ORIGINAL\n');
  writeFileSync(join(outside, 'keep.txt'), 'keep\n');
  const first = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  // The agent swaps the tracked folder dir/ for a link to a folder elsewhere, and an untracked name for another link.
  await s.turn(ops([{ path: 'dir', rm: true }, { path: 'dir', link: outside }, { path: 'a.txt', rm: true }, { path: 'a.txt', link: join(outside, 'keep.txt') }]));
  const before = listing(outside);
  const result = await s.restore(first.checkpoint);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(listing(outside), before, 'nothing outside the folder changed');
  assert.equal(readFileSync(join(outside, 'c.txt'), 'utf8'), 'OUTSIDE ORIGINAL\n');
  assert.equal(lstatSync(join(s.work, 'dir')).isDirectory(), true, 'the link was replaced by the folder it stood for');
  assert.equal(readFileSync(join(s.work, 'dir/c.txt'), 'utf8'), 'charlie\n');
  assert.equal(lstatSync(join(s.work, 'a.txt')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(s.work, 'a.txt'), 'utf8'), 'alpha\n');
});

test('a folder swapped for a link is replaced by the folder, and what the link pointed at is not touched', { skip: windows && 'creating symbolic links needs a privilege on Windows' }, async t => {
  const s = await setup(t);
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'c.txt'), 'precious\n');
  const first = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  await s.turn(ops([{ path: 'dir', rm: true }, { path: 'dir', link: outside }, { path: 'extra.txt', write: 'agent file\n' }]));
  await s.restore(first.checkpoint);
  assert.equal(readFileSync(join(outside, 'c.txt'), 'utf8'), 'precious\n');
  assert.deepEqual(readdirSync(outside), ['c.txt']);
  assert.equal(existsSync(join(s.work, 'extra.txt')), false);
});

test('modes and links stored in the tree come back as they were', { skip: windows && 'executable bits and links are not restored the same way on Windows' }, async t => {
  const s = await setup(t);
  assert.equal(lstatSync(join(s.work, 'link')).isSymbolicLink(), true);
  const first = await s.turn(ops([{ path: 'tool.sh', chmod: 0o644 }, { path: 'link', rm: true }, { path: 'link', write: 'not a link now\n' }]));
  assert.equal(statSync(join(s.work, 'tool.sh')).mode & 0o111, 0);
  await s.restore(first.checkpoint);
  assert.notEqual(statSync(join(s.work, 'tool.sh')).mode & 0o111, 0, 'the executable bit is back');
  assert.equal(readlinkSync(join(s.work, 'link')), 'a.txt');
});

test('restoring is refused while a turn runs, while a permission waits, and for a paired device', async t => {
  const s = await setup(t);
  const first = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  await s.call('POST', s.base + '/messages', { text: ops([{ sleep: 1500 }]) });
  await s.until(s.session.id, view => view.session.status === 'running');
  await fails(s.restore(first.checkpoint), 409, /Wait for the agent to finish/);
  await s.until(s.session.id, idle);

  // A permission that is waiting: the built-in demo agent asks before it edits, in "ask" mode.
  const [demo] = await s.start(s.project.id, 'Make a note', { mode: 'ask' });
  const view = await s.until(demo.id, waiting);
  assert.ok(s.pending(view));
  const pre = (await s.call('GET', 'sessions/' + demo.id + '/checkpoints')).turns[0];
  assert.ok(pre, 'the demo session has its first checkpoint');
  await fails(s.call('POST', 'sessions/' + demo.id + '/checkpoints/' + pre.id + '/restore', {}), 409, /waiting for an answer/);
  await s.decide(demo.id, s.pending(view), 'deny');
  await s.until(demo.id, idle);

  // A paired device reaches none of the checkpoint routes.
  const PUBLIC = 'sutra.example.ts.net';
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: PUBLIC }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const send = (path, { method = 'GET', host, cookie, body, origin } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const own = !host || host.startsWith('127.');
    const request = httpRequest({ host: '127.0.0.1', port: own ? app.port : app.tunnelPort, path, method,
      headers: { ...(host ? { host } : {}), ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString() }));
    });
    request.on('error', reject);
    request.end(data);
  });
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const code = JSON.parse((await send('/api/devices/pairing', { method: 'POST', body: {}, ...owner })).text).code;
  const claimed = await send('/pair/claim', { method: 'POST', host: PUBLIC, origin: 'https://' + PUBLIC, body: { code, name: 'Phone' } });
  assert.equal(claimed.status, 200, claimed.text);
  const token = /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])[1];
  for (const [method, path] of [['GET', '/api/sessions/s_x/checkpoints'], ['GET', '/api/sessions/s_x/checkpoints/1/diff'], ['POST', '/api/sessions/s_x/checkpoints/1/restore']]) {
    const answer = await send(path, { method, host: PUBLIC, cookie: 'agentsutra_device=' + token, origin: method === 'POST' ? 'https://' + PUBLIC : undefined, body: method === 'POST' ? {} : undefined });
    assert.equal(answer.status, 403, method + ' ' + path);
  }
});

test('deleting a session or discarding its worktree removes its checkpoint refs', async t => {
  const s = await setup(t);
  await s.turn(ops([{ path: 'a.txt', write: '1\n' }]));
  await s.turn(ops([{ path: 'a.txt', write: '2\n' }]));
  assert.equal(refsOf(s.repo, s.session.id).length, 2);
  // A second session keeps its own refs when the first goes.
  const [other] = await s.start(s.project.id, '', { agents: [{ provider: s.session.provider }], mode: 'full' });
  await s.call('POST', 'sessions/' + other.id + '/messages', { text: ops([{ path: 'a.txt', write: 'z\n' }]) });
  await s.until(other.id, idle);
  assert.equal(refsOf(s.repo, other.id).length, 1);

  await s.call('POST', s.base + '/git', { action: 'discard' });
  assert.deepEqual(refsOf(s.repo, s.session.id), [], 'discarding the worktree drops the refs');
  assert.equal(refsOf(s.repo, other.id).length, 1);
  await s.call('DELETE', 'sessions/' + other.id);
  assert.deepEqual(refsOf(s.repo, other.id), [], 'deleting the session drops the refs');
  assert.equal(git(s.repo, 'for-each-ref', 'refs/agentsutra').trim(), '');
});

test('only the newest 50 checkpoints are kept', async t => {
  const s = await setup(t);
  const items = [];
  for (let i = 1; i <= 53; i++) items.push(await s.turn(ops([{ path: 'n.txt', write: 'turn ' + i + '\n' }])));
  const refs = refsOf(s.repo, s.session.id);
  assert.equal(refs.length, 50);
  // The first three turns' refs are the ones that went (their start states differ because each turn changed n.txt).
  assert.ok(!refs.some(name => /\/(1|2|3)$/.test(name)), refs.join(' '));
  await fails(s.restore(items[0].checkpoint), 409, /newest 50/);
  const overview = await s.call('GET', s.base + '/checkpoints');
  assert.equal(overview.turns.find(row => row.id === items[0].checkpoint).available, false);
  await s.restore(items[10].checkpoint);   // a kept one still works
  assert.equal(readFileSync(join(s.work, 'n.txt'), 'utf8'), 'turn 10\n');
  assert.equal(refsOf(s.repo, s.session.id).length, 50, 'the checkpoint made by the restore pushed out the oldest');
});

test('a folder that is not in a Git repository gets no checkpoints, and says so once', async t => {
  const dir = tempDir(t);
  const plain = tempDir(t, 'sutra-plain-');
  const script = join(dir, 'ops-agent.mjs');
  writeFileSync(script, AGENT);
  const kit = await startApp(t);
  await kit.call('PUT', 'settings', { customAgents: [{ label: 'Ops', command: process.execPath, args: [script, 'acp', join(dir, 'p.log')] }] });
  const agent = kit.app.store.state.settings.customAgents[0].id;
  const project = await kit.call('POST', 'projects', { path: plain });
  const [session] = await kit.start(project.id, '', { agents: [{ provider: agent }], mode: 'full', isolate: false });
  const send = async text => { await kit.call('POST', 'sessions/' + session.id + '/messages', { text }); return (await kit.until(session.id, idle)).items.filter(item => item.type === 'user'); };
  let users = await send(ops([{ path: 'x.txt', write: 'x\n' }]));
  assert.match(users[0].checkpointNote, /not in a Git repository/);
  assert.equal(users[0].checkpoint, undefined);
  users = await send(ops([{ path: 'x.txt', write: 'y\n' }]));
  assert.equal(users[1].checkpointNote, undefined, 'the notice is shown once');
  assert.equal(readFileSync(join(plain, 'x.txt'), 'utf8'), 'y\n', 'the turn itself ran');
  const overview = await kit.call('GET', 'sessions/' + session.id + '/checkpoints');
  assert.equal(overview.off, 'not-git');
  assert.deepEqual(overview.turns, []);
  await fails(kit.call('POST', 'sessions/' + session.id + '/checkpoints/1/restore', {}), 404);
});

test('a folder over the size cap, and a checkpoint over the time limit, are skipped without failing the turn', async t => {
  const big = await setup(t, { limits: { files: 3, bytes: 1000 } });
  const ok = await big.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  assert.ok(ok.checkpoint, 'a small folder is checkpointed');
  const many = await big.turn(ops([1, 2, 3, 4, 5].map(n => ({ path: 'u' + n + '.txt', write: 'u\n' }))));   // five untracked files after this turn
  assert.ok(many.checkpoint);
  const skipped = await big.turn(ops([{ path: 'a.txt', write: 'again\n' }]));
  assert.equal(skipped.checkpoint, undefined);
  assert.match(skipped.checkpointNote, /too much untracked data \(5 untracked files\)/);
  assert.equal(readFileSync(join(big.work, 'a.txt'), 'utf8'), 'again\n', 'the turn ran');
  assert.equal((await big.call('GET', big.base)).session.status, 'idle');

  const bytes = await setup(t, { limits: { bytes: 100 } });
  writeFileSync(join(bytes.work, 'blob.bin'), 'x'.repeat(500));
  const heavy = await bytes.turn(ops([]));
  assert.match(heavy.checkpointNote, /more than 0 MB|untracked files/);

  const slow = await setup(t, { limits: { ms: 1 } });
  const late = await slow.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  assert.match(late.checkpointNote, /longer than 1 ms/);
  assert.equal(readFileSync(join(slow.work, 'a.txt'), 'utf8'), 'x\n');
  assert.deepEqual(refsOf(slow.repo, slow.session.id), []);
  await fails(slow.restore(1), 404);
});

test('an unchanged folder reuses the previous checkpoint', async t => {
  const s = await setup(t);
  const one = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  const two = await s.turn(ops([]));
  const three = await s.turn(ops([]));
  const refs = refsOf(s.repo, s.session.id);
  assert.equal(refs.length, 2, 'turn 3 started where turn 2 ended, with nothing changed since: one ref for both');
  const overview = await s.call('GET', s.base + '/checkpoints');
  assert.deepEqual(overview.turns.map(row => row.files), [1, 0, 0]);
  assert.ok(one.checkpoint < two.checkpoint && two.checkpoint < three.checkpoint);
});

test('what a turn changed is listed and can be opened as a diff', async t => {
  const s = await setup(t);
  const first = await s.turn(ops([{ path: 'a.txt', write: 'alpha two\n' }, { path: 'b.txt', rm: true }, { path: 'fresh.txt', write: 'fresh\n' }]));
  const second = await s.turn(ops([{ path: 'a.txt', write: 'alpha three\n' }]));
  const overview = await s.call('GET', s.base + '/checkpoints');
  const rows = Object.fromEntries(overview.turns.map(row => [row.itemId, row]));
  assert.equal(rows[first.id].files, 3);
  assert.equal(rows[second.id].files, 1, 'the last turn is compared with the files as they are now');
  const diff = await s.call('GET', s.base + '/checkpoints/' + first.checkpoint + '/diff');
  assert.deepEqual(diff.files.map(file => [file.path, file.status]), [['a.txt', 'modified'], ['b.txt', 'deleted'], ['fresh.txt', 'added']]);
  assert.match(diff.files[0].patch, /\+alpha two/);
  const last = await s.call('GET', s.base + '/checkpoints/' + second.checkpoint + '/diff');
  assert.deepEqual(last.files.map(file => file.path), ['a.txt']);
  await fails(s.call('GET', s.base + '/checkpoints/99/diff'), 404);
});

test('after a restore the next message to the agent starts with one line saying so, and only that one', async t => {
  const s = await setup(t);
  const first = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  await s.restore(first.checkpoint);
  const next = await s.turn('Carry on please');
  const sent = s.prompts();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /^Note: the person restored the files in the working folder to an earlier state/);
  assert.ok(sent[1].endsWith('\n\nCarry on please'));
  assert.equal(next.text, 'Carry on please', 'the transcript shows what the person typed');
  await s.turn('And again');
  assert.equal(s.prompts()[2], 'And again');
});

test('a restore that cannot save the present files first changes nothing', async t => {
  const s = await setup(t, { limits: { files: 2 } });
  const first = await s.turn(ops([{ path: 'a.txt', write: 'agent was here\n' }, ...[1, 2, 3].map(n => ({ path: 'u' + n + '.txt', write: 'u\n' }))]));
  assert.ok(first.checkpoint);
  const before = listing(s.work);
  // Three untracked files are over the cap, so the files as they are now cannot be saved, and the restore says no instead of losing them.
  await fails(s.restore(first.checkpoint), 409, /could not be saved first, so nothing was restored/);
  assert.deepEqual(listing(s.work), before);
});

test('publishing pushes the branch only: no checkpoint ref reaches the remote', async t => {
  const s = await setup(t, { remote: true });
  await s.turn(ops([{ path: 'published.txt', write: 'hello\n' }]));
  await s.turn(ops([{ path: 'published.txt', write: 'hello again\n' }]));
  assert.equal(refsOf(s.repo, s.session.id).length, 2);
  const result = await s.call('POST', s.base + '/publish', { message: 'Add the published file' });
  assert.equal(result.published.remote, 'origin', JSON.stringify(result));
  const remoteRefs = git(s.bare, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);
  assert.ok(remoteRefs.some(name => name.startsWith('refs/heads/sutra/')), remoteRefs.join(' '));
  assert.ok(!remoteRefs.some(name => name.startsWith('refs/agentsutra')), 'no checkpoint ref on the remote: ' + remoteRefs.join(' '));
  assert.equal(git(s.repo, 'for-each-ref', '--format=%(refname)', 'refs/agentsutra').split('\n').filter(Boolean).length, 2, 'they are still here');
});

test('comparison runs and hand-offs still work with checkpoints on', async t => {
  const s = await setup(t);
  const [one, two] = await s.start(s.project.id, 'Make a note', { agents: [{ provider: 'demo' }, { provider: 'demo' }], mode: 'full' });
  assert.equal(one.groupId, two.groupId);
  await s.until(one.id, idle); await s.until(two.id, idle);
  for (const session of [one, two]) assert.equal(refsOf(s.repo, session.id).length, 1, 'each side has its own checkpoint');
  const { session: handed } = await s.call('POST', 'sessions/' + one.id + '/handoff', { provider: 'demo', prompt: 'Review it' });
  await s.until(handed.id, idle);
  assert.equal(refsOf(s.repo, handed.id).length, 1);
  assert.equal(handed.groupId, one.groupId);
});

// ---- Directly on core/checkpoints.mjs, with a stand-in for the hub -------------------------------------------------
const { createCheckpoints } = await import('../core/checkpoints.mjs');
const { adoptProject } = await import('../core/git.mjs');
const posix = windows ? 'the marker programs and links are POSIX shell scripts and symbolic links' : false;
const linux = process.platform !== 'linux' ? 'only Linux file systems accept names that are not valid UTF-8' : false;
const bytesOf = path => readFileSync(path).toString('base64');

function direct(t, cwd, limits) {
  const root = tempDir(t, 'sutra-store-');
  const store = { root, sessionDir: id => { const d = join(root, 'sessions', id); mkdirSync(d, { recursive: true }); return d; } };
  const session = { meta: { id: 's1', cwd }, permissions: new Set() };
  adoptProject({ path: cwd });   // the hub records each project's repository; Git calls wait for it
  const items = [];
  const cp = createCheckpoints({ store, get: () => session, leaving() {}, publishing() {}, upsert: (s, item) => items.push(item), touch: (s, patch) => Object.assign(s.meta, patch), blocked: () => null, items: () => items, limits });
  const take = async (itemId = 'u' + (items.length + 1)) => { items.push({ id: itemId, text: 'Message ' + itemId }); const result = await cp.take(session.meta, { itemId }); assert.ok(result.record, JSON.stringify(result)); return result.record.id; };
  return { cp, session, items, root, take, restore: id => cp.restore('s1', id) };
}
function plainRepo(t) {
  const repo = tempRepo(t);
  return repo;
}

test('a session in a subfolder two levels deep restores and undoes only its own folder', async t => {
  const repo = plainRepo(t);
  for (const [name, text] of Object.entries({ 'a/b/x.txt': 'x\n', 'a/b/deep/y.txt': 'y\n', 'a/sibling/s.txt': 's\n', 'top.txt': 't\n' })) { mkdirSync(join(repo, name, '..'), { recursive: true }); writeFileSync(join(repo, name), text); }
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const work = join(repo, 'a', 'b');
  const k = direct(t, work);
  const first = await k.take();
  const outside = () => ({ ...listing(join(repo, 'a', 'sibling')), top: readFileSync(join(repo, 'top.txt'), 'utf8') });
  const was = outside();
  writeFileSync(join(work, 'x.txt'), 'changed\n'); writeFileSync(join(work, 'new.txt'), 'new\n'); rmSync(join(work, 'deep'), { recursive: true });
  writeFileSync(join(repo, 'a', 'sibling', 'later.txt'), 'outside, added after\n');
  writeFileSync(join(repo, 'top2.txt'), 'outside\n');
  const after = listing(work);
  const result = await k.restore(first);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(listing(work), { 'deep/y.txt': 'y\n', 'x.txt': 'x\n' });
  assert.deepEqual(outside(), { ...was, 'later.txt': 'outside, added after\n' }, 'the sibling folder is not touched');
  assert.equal(readFileSync(join(repo, 'top2.txt'), 'utf8'), 'outside\n');
  await k.restore(result.undo);
  assert.deepEqual(listing(work), after, 'undo brings back what the restore changed');
  assert.deepEqual(outside(), { ...was, 'later.txt': 'outside, added after\n' });
});

test('no program named in the repository\'s Git config runs when saving, showing, restoring or undoing', { skip: posix }, async t => {
  const repo = plainRepo(t);
  const marks = tempDir(t, 'sutra-marks-');
  const script = name => { const path = join(marks, name + '.sh'); writeFileSync(path, '#!/bin/sh\ntouch "' + join(marks, 'MARK-' + name) + '"\ncat\n'); chmodSync(path, 0o755); return path; };
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const hookDir = join(marks, 'myhooks');
  mkdirSync(hookDir);
  for (const name of ['pre-commit', 'post-index-change', 'reference-transaction', 'post-commit']) {
    for (const dir of [hookDir, join(repo, '.git', 'hooks')]) { writeFileSync(join(dir, name), '#!/bin/sh\ntouch "' + join(marks, 'MARK-hook-' + name) + '"\n'); chmodSync(join(dir, name), 0o755); }
  }
  const set = (key, value) => git(repo, 'config', key, value);
  set('filter.evil.clean', script('clean')); set('filter.evil.smudge', script('smudge')); set('filter.evil.process', script('process')); set('filter.evil.required', 'true');
  set('core.fsmonitor', script('fsmonitor')); set('core.hooksPath', hookDir);
  set('diff.external', script('external')); set('diff.evil.textconv', script('textconv')); set('core.pager', script('pager'));
  set('core.editor', script('editor')); set('gpg.program', script('gpg')); set('commit.gpgSign', 'true'); set('credential.helper', '!' + script('credential'));
  writeFileSync(join(repo, '.gitattributes'), '* filter=evil diff=evil\n');
  const k = direct(t, repo);
  const first = await k.take();
  writeFileSync(join(repo, 'a.txt'), 'changed\n'); writeFileSync(join(repo, 'b.txt'), 'new\n');
  const second = await k.take();
  const overview = await k.cp.overview('s1');
  assert.equal(overview.off, null);
  await k.cp.diff('s1', first);
  const result = await k.restore(first);
  assert.deepEqual(result.failed, []);
  await k.restore(result.undo);
  await k.cp.drop(k.session.meta);
  assert.ok(second > first);
  assert.deepEqual(readdirSync(marks).filter(name => name.startsWith('MARK')), [], 'no marker file was made');
  // The setup itself works: plain Git runs the hooks and the filter.
  try { git(repo, 'add', 'a.txt'); } catch { /* the stand-in process filter does not speak the protocol */ }
  git(repo, '-c', 'commit.gpgSign=false', '-c', 'filter.evil.process=', '-c', 'filter.evil.required=false', 'commit', '--allow-empty', '-qm', 'control');
  const made = readdirSync(marks).filter(name => name.startsWith('MARK'));
  assert.ok(made.includes('MARK-clean') || made.includes('MARK-process'), made.join(' '));
  assert.ok(made.includes('MARK-hook-pre-commit'), made.join(' '));
});

test('a repository whose config names hooks for newer Git gets no checkpoint, and says why', async t => {
  const repo = plainRepo(t);
  git(repo, 'config', 'hook.mine.command', 'echo hi');
  const k = direct(t, repo);
  const result = await k.cp.take(k.session.meta);
  assert.equal(result.record, undefined);
  assert.match(result.note, /names hooks \(hook\.mine\.command\)/);
});

test('line endings and Git LFS files come back byte for byte after an unrelated restore', { skip: posix }, async t => {
  const repo = plainRepo(t);
  let lfs = true;
  try { git(repo, 'lfs', 'install', '--local'); } catch { lfs = false; }
  if (!lfs) {   // a stand-in for git-lfs: stores a pointer, gives back the file
    const clean = join(repo, '..', 'fake-lfs-' + Date.now() + '.sh');
    writeFileSync(clean, '#!/bin/sh\ncat >/dev/null\nprintf "version https://git-lfs.github.com/spec/v1\\n"\n'); chmodSync(clean, 0o755);
    cleanup(t, () => rmSync(clean, { force: true }));
    git(repo, 'config', 'filter.lfs.clean', clean); git(repo, 'config', 'filter.lfs.smudge', 'cat'); git(repo, 'config', 'filter.lfs.required', 'true');
  }
  writeFileSync(join(repo, '.gitattributes'), '*.txt text eol=crlf\n*.bin filter=lfs diff=lfs merge=lfs -text\n');
  writeFileSync(join(repo, 'crlf.txt'), 'one\r\ntwo\r\n');
  writeFileSync(join(repo, 'big.bin'), Buffer.alloc(5000, 7));
  writeFileSync(join(repo, 'other.txt'), 'other\r\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const status = git(repo, 'status', '--porcelain');
  const crlf = bytesOf(join(repo, 'crlf.txt')), big = bytesOf(join(repo, 'big.bin'));
  const k = direct(t, repo);
  const first = await k.take();
  const tree = refsOf(repo, 's1')[0];
  assert.equal(execGit(repo, 'cat-file', 'blob', tree + ':crlf.txt'), 'one\r\ntwo\r\n', 'the checkpoint holds the bytes on disk');
  assert.equal(Buffer.from(execGit(repo, 'cat-file', 'blob', tree + ':big.bin'), 'latin1').length, 5000, 'the real file, not a pointer');
  writeFileSync(join(repo, 'other.txt'), 'changed by the agent\r\n');
  const result = await k.restore(first);
  assert.deepEqual(result.failed, []);
  assert.equal(result.written, 1, 'only the changed file was written');
  assert.equal(bytesOf(join(repo, 'crlf.txt')), crlf);
  assert.equal(bytesOf(join(repo, 'big.bin')), big);
  assert.equal(readFileSync(join(repo, 'other.txt'), 'utf8'), 'other\r\n');
  assert.equal(git(repo, 'status', '--porcelain'), status, 'Git sees no change');
  // And the other way: the agent replaces the LFS file, and the restore brings back the real one.
  writeFileSync(join(repo, 'big.bin'), Buffer.alloc(10, 1));
  await k.restore(first);
  assert.equal(bytesOf(join(repo, 'big.bin')), big);
});
const execGit = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'latin1' });

test('a file that was ignored when the checkpoint was taken stays when the agent un-ignores it', async t => {
  const repo = plainRepo(t);
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'ignore');
  writeFileSync(join(repo, '.env'), 'SECRET=1\n');
  const k = direct(t, repo);
  const first = await k.take();
  assert.ok(!git(repo, 'ls-tree', '-r', '--name-only', refsOf(repo, 's1')[0]).split('\n').includes('.env'), 'an ignored file is not saved');
  writeFileSync(join(repo, '.gitignore'), '\n');   // the agent un-ignores it
  writeFileSync(join(repo, 'agent.txt'), 'added\n');
  const result = await k.restore(first);
  assert.deepEqual(result.failed, []);
  assert.equal(readFileSync(join(repo, '.env'), 'utf8'), 'SECRET=1\n', 'the ignored file is kept');
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), '.env\n');
  assert.equal(existsSync(join(repo, 'agent.txt')), false, 'a file the agent added is still removed');
});

test('nested repositories, with and without commits, are neither saved nor touched', { skip: windows && 'tested on Linux and macOS' }, async t => {
  const repo = plainRepo(t);
  const k = direct(t, repo);
  mkdirSync(join(repo, 'empty-inner')); git(join(repo, 'empty-inner'), 'init', '-q');
  writeFileSync(join(repo, 'empty-inner', 'wip.txt'), 'w\n');
  const first = await k.take();   // used to fail: "does not have a commit checked out"
  mkdirSync(join(repo, 'inner')); git(join(repo, 'inner'), 'init', '-q');
  writeFileSync(join(repo, 'inner', 'precious.txt'), 'p\n'); git(join(repo, 'inner'), 'add', '.'); git(join(repo, 'inner'), 'commit', '-qm', 'x');
  writeFileSync(join(repo, 'inner', 'wip.txt'), 'w\n');
  writeFileSync(join(repo, 'agent.txt'), 'a\n');
  const before = { inner: listing(join(repo, 'inner')), empty: listing(join(repo, 'empty-inner')) };
  const result = await k.restore(first);
  assert.deepEqual(result.failed, []);
  assert.equal(existsSync(join(repo, 'agent.txt')), false);
  assert.deepEqual({ inner: listing(join(repo, 'inner')), empty: listing(join(repo, 'empty-inner')) }, before);
  await k.restore(result.undo);
  assert.deepEqual({ inner: listing(join(repo, 'inner')), empty: listing(join(repo, 'empty-inner')) }, before);
  assert.equal(readFileSync(join(repo, 'agent.txt'), 'utf8'), 'a\n');
});

test('an ignored link to a folder elsewhere, on the way to a file, is never written through', { skip: posix }, async t => {
  const repo = plainRepo(t);
  mkdirSync(join(repo, 'sub')); writeFileSync(join(repo, 'sub', 'f.txt'), 'orig\n'); writeFileSync(join(repo, 'keep.txt'), 'k\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const victim = tempDir(t, 'sutra-victim-');
  writeFileSync(join(victim, 'f.txt'), 'VICTIM\n');
  const k = direct(t, repo);
  const first = await k.take();
  git(repo, 'rm', '-rq', 'sub'); symlinkSync(victim, join(repo, 'sub')); writeFileSync(join(repo, '.gitignore'), 'sub\n');
  const result = await k.restore(first);
  assert.equal(readFileSync(join(victim, 'f.txt'), 'utf8'), 'VICTIM\n');
  assert.deepEqual(readdirSync(victim), ['f.txt']);
  assert.deepEqual(result.failed.map(entry => entry.path), ['sub/f.txt']);
  assert.match(result.failed[0].reason, /a link is where its folder should be/);
  assert.equal(result.partial, true);
  assert.match(k.items.at(-1).text, /partly restored/);
});

test('a link swapped for a folder, a folder for a link, a file for a folder and a folder for a file all come back', { skip: posix }, async t => {
  const repo = plainRepo(t);
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'x.txt'), 'outside\n');
  writeFileSync(join(repo, 'a.txt'), 'alpha\n'); symlinkSync('a.txt', join(repo, 'link'));
  mkdirSync(join(repo, 'd')); writeFileSync(join(repo, 'd', 'x.txt'), 'dx\n');
  writeFileSync(join(repo, 'f'), 'file f\n');
  mkdirSync(join(repo, 'e')); writeFileSync(join(repo, 'e', 'y.txt'), 'ey\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const k = direct(t, repo);
  const first = await k.take();
  const was = listing(repo);
  rmSync(join(repo, 'link')); mkdirSync(join(repo, 'link', 'deeper'), { recursive: true }); writeFileSync(join(repo, 'link', 'deeper', 'in.txt'), 'in\n');   // link -> folder
  rmSync(join(repo, 'd'), { recursive: true }); symlinkSync(outside, join(repo, 'd'));   // folder -> link
  rmSync(join(repo, 'f')); mkdirSync(join(repo, 'f')); writeFileSync(join(repo, 'f', 'z.txt'), 'z\n');   // file -> folder
  rmSync(join(repo, 'e'), { recursive: true }); writeFileSync(join(repo, 'e'), 'now a file\n');   // folder -> file
  rmSync(join(repo, 'a.txt')); mkdirSync(join(repo, 'a.txt'));   // file -> empty folder, which Git does not list
  const result = await k.restore(first);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(listing(repo), was);
  assert.equal(readlinkSync(join(repo, 'link')), 'a.txt');
  assert.deepEqual(readdirSync(outside), ['x.txt']);
  assert.equal(readFileSync(join(outside, 'x.txt'), 'utf8'), 'outside\n');
});

test('a tracked link replaced by a folder holding an ignored file is left, and reported', { skip: posix }, async t => {
  const repo = plainRepo(t);
  writeFileSync(join(repo, 'a.txt'), 'alpha\n'); symlinkSync('a.txt', join(repo, 'link')); writeFileSync(join(repo, '.gitignore'), '*.log\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const k = direct(t, repo);
  const first = await k.take();
  rmSync(join(repo, 'link')); mkdirSync(join(repo, 'link')); writeFileSync(join(repo, 'link', 'keep.log'), 'ignored\n');
  const result = await k.restore(first);
  assert.deepEqual(result.failed.map(entry => entry.path), ['link']);
  assert.equal(readFileSync(join(repo, 'link', 'keep.log'), 'utf8'), 'ignored\n');
});

test('a restore that fails part-way says which files, and Undo restore still puts everything back', { skip: posix }, async t => {
  const repo = plainRepo(t);
  mkdirSync(join(repo, 'gen')); writeFileSync(join(repo, 'gen', 'a.txt'), 'gen\n');
  writeFileSync(join(repo, 'one.txt'), 'one\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const k = direct(t, repo);
  const first = await k.take();
  // The agent turns gen/ into an ignored file and edits one.txt.
  rmSync(join(repo, 'gen'), { recursive: true }); writeFileSync(join(repo, 'gen'), 'agent file\n'); writeFileSync(join(repo, '.gitignore'), 'gen\n');
  writeFileSync(join(repo, 'one.txt'), 'agent\n');
  const before = listing(repo);
  const result = await k.restore(first);
  assert.equal(result.partial, true);
  assert.deepEqual(result.failed.map(entry => entry.path), ['gen/a.txt']);
  assert.equal(result.failedCount, 1);
  assert.equal(readFileSync(join(repo, 'one.txt'), 'utf8'), 'one\n', 'the rest was restored');
  const note = k.items.at(-1);
  assert.equal(note.partial, true);
  assert.match(note.text, /1 file could not be restored/);
  assert.deepEqual(note.failed.map(entry => entry.path), ['gen/a.txt']);
  const undone = await k.restore(note.undo);
  assert.deepEqual(undone.failed, []);
  assert.deepEqual(listing(repo), before, 'undo restore gives back the folder as it was');
});

test('a read-only folder makes a restore partial, not broken', { skip: windows || process.getuid?.() === 0 ? 'needs a non-root POSIX user: root may write anywhere' : false }, async t => {
  const repo = plainRepo(t);
  mkdirSync(join(repo, 'locked')); writeFileSync(join(repo, 'locked', 'l.txt'), 'l\n'); writeFileSync(join(repo, 'free.txt'), 'f\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const k = direct(t, repo);
  const first = await k.take();
  writeFileSync(join(repo, 'locked', 'l.txt'), 'agent\n'); writeFileSync(join(repo, 'free.txt'), 'agent\n');
  chmodSync(join(repo, 'locked'), 0o555);
  cleanup(t, () => chmodSync(join(repo, 'locked'), 0o755));
  const result = await k.restore(first);
  assert.deepEqual(result.failed.map(entry => entry.path), ['locked/l.txt']);
  assert.equal(readFileSync(join(repo, 'free.txt'), 'utf8'), 'f\n');
  chmodSync(join(repo, 'locked'), 0o755);
  await k.restore(result.undo);
  assert.equal(readFileSync(join(repo, 'free.txt'), 'utf8'), 'agent\n');
});

test('names that cannot be handled safely are listed, also when they would be removed', { skip: linux }, async t => {
  const repo = plainRepo(t);
  const k = direct(t, repo);
  const first = await k.take();
  writeFileSync(Buffer.concat([Buffer.from(repo + '/bad-'), Buffer.from([0xff, 0xfe]), Buffer.from('.txt')]), 'x');
  const result = await k.restore(first);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].reason, /not one that can be removed safely/);
});

test('while files are restored, commands, checks, publishing, terminals, messages and deleting are refused', async t => {
  let release, held;
  const paused = new Promise(resolve => { held = resolve; });
  const s = await setup(t, { remote: true, limits: { pause: () => { held(); return new Promise(resolve => { release = resolve; }); } } });
  const first = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  const restoring = s.restore(first.checkpoint);
  await paused;
  const busy = /Files are being restored/;
  await fails(s.call('POST', s.base + '/commands', { command: 'node --version' }), 409, busy);
  await fails(s.call('POST', s.base + '/check', {}), 409, busy);
  await fails(s.call('POST', s.base + '/publish', { message: 'now' }), 409, busy);
  await fails(s.call('POST', s.base + '/terminals', { rows: 24, cols: 80 }), 409, NO_TERMINAL ? undefined : busy);
  await fails(s.call('POST', s.base + '/messages', { text: 'hi' }), 409, busy);
  await fails(s.call('POST', s.base + '/git', { action: 'commit', message: 'x' }), 409, busy);
  await fails(s.call('DELETE', s.base), 409, busy);
  release();
  assert.equal((await restoring).ok, true);
  assert.equal(readFileSync(join(s.work, 'a.txt'), 'utf8'), 'alpha\n');
});

test('a restore does not write into a folder that has become another Git repository', { skip: windows && 'tested on Linux and macOS' }, async t => {
  const repo = plainRepo(t);
  mkdirSync(join(repo, 'inner')); writeFileSync(join(repo, 'inner', 'x.txt'), 'x\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const k = direct(t, repo);
  const first = await k.take();
  rmSync(join(repo, 'inner', 'x.txt')); git(join(repo, 'inner'), 'init', '-q'); writeFileSync(join(repo, 'inner', 'own.txt'), 'theirs\n');
  const result = await k.restore(first);
  assert.deepEqual(result.failed.map(entry => [entry.path, entry.reason]), [['inner/x.txt', 'it is inside another Git repository']]);
  assert.deepEqual(readdirSync(join(repo, 'inner')).sort(), ['.git', 'own.txt']);
});

test('saving never reads a tracked file through a link the agent put in place of its folder', { skip: posix }, async t => {
  const repo = plainRepo(t);
  mkdirSync(join(repo, 'dir')); writeFileSync(join(repo, 'dir', 'c.txt'), 'mine\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'c.txt'), 'SECRET FROM OUTSIDE\n');
  rmSync(join(repo, 'dir'), { recursive: true }); symlinkSync(outside, join(repo, 'dir'));
  const k = direct(t, repo);
  await k.take();
  const ref = refsOf(repo, 's1')[0];
  assert.deepEqual(git(repo, 'ls-tree', '-r', '--name-only', ref).split('\n').sort(), ['README.md', 'dir'], 'the link is saved as a link, and nothing behind it');
  assert.equal(git(repo, 'cat-file', '-p', ref + ':dir'), outside);
  const secret = execFileSync('git', ['hash-object', '--stdin'], { cwd: repo, input: 'SECRET FROM OUTSIDE\n', encoding: 'utf8' }).trim();
  assert.throws(() => execFileSync('git', ['cat-file', '-e', secret], { cwd: repo, stdio: 'ignore' }), 'the outside file was never read into Git');
});

test('a restore is refused while a terminal of the session is open', { skip: NO_TERMINAL }, async t => {
  const s = await setup(t);
  const first = await s.turn(ops([{ path: 'a.txt', write: 'x\n' }]));
  const { terminal } = await s.call('POST', s.base + '/terminals', { rows: 24, cols: 80 });
  await fails(s.restore(first.checkpoint), 409, /Close the session's terminals first: a program running there may be writing to these files\./);
  assert.equal(readFileSync(join(s.work, 'a.txt'), 'utf8'), 'x\n', 'nothing was restored');
  await s.call('DELETE', s.base + '/terminals/' + terminal.id);
  assert.equal((await s.restore(first.checkpoint)).ok, true);
  assert.equal(readFileSync(join(s.work, 'a.txt'), 'utf8'), 'alpha\n');
});
