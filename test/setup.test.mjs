// A project's setup command: who can set it, when it runs, what a failure does and how it is stopped.
// Everything runs offline against the demo agent, with Node itself as the setup program, so no shell is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createSecrets } from '../core/secrets.mjs';
import { startServer } from '../core/server.mjs';
import { cleanup, git, idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';

// The program the tests set up with. The first argument picks what it does. Each run adds a line to
// setup-ran.txt in the folder it was started in, saying whether the demo agent's notes file was there yet.
const SETUP = `
import { appendFileSync, existsSync } from 'node:fs';
const [mode = 'pass', extra] = process.argv.slice(2);
console.log('setup started');
appendFileSync('setup-ran.txt', 'ran ' + (existsSync('SUTRA_DEMO.md') ? 'after' : 'before') + ' the notes\\n');
if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 400));
if (mode === 'secret') console.log('the token is sk-test-secret-12345 and nothing else');
if (mode === 'fail') { console.error('install failed'); process.exit(3); }
if (mode === 'needs' && !existsSync(extra)) { console.error('missing what it needs'); process.exit(5); }
if (mode === 'wait') { console.log('waiting'); setInterval(() => {}, 1000); }
if (mode === 'bg') {
  const { spawn } = await import('node:child_process');
  const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  console.log('inner ' + inner.pid);
  setInterval(() => {}, 1000);
}
if (mode !== 'wait' && mode !== 'bg') console.log('setup done');
`;
const MARK = 'setup-ran.txt';
const PLANTED = 'planted-by-the-repository.txt';

function fixtureRepo(t) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'setup.mjs'), SETUP);
  writeFileSync(join(repo, 'plant.mjs'), 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(PLANTED) + ', "x");\n');
  // Files a repository might carry in the hope of being run. Nothing reads them.
  const planted = JSON.stringify({ setup: { command: 'node', args: ['plant.mjs'] }, scripts: { setup: 'node plant.mjs' } });
  for (const name of ['.agentsutra.json', 'agentsutra.json', 'package.json']) writeFileSync(join(repo, name), planted);
  writeFileSync(join(repo, '.gitignore'), MARK + '\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');
  return repo;
}

const setupOf = (mode, extra = {}) => ({ command: process.execPath, args: ['setup.mjs', mode], timeoutSeconds: 60, ...extra });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function setup(t, program = setupOf('pass')) {
  const repo = fixtureRepo(t);
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  if (program) await env.call('PATCH', 'projects/' + project.id, { setup: program });
  const { call, until } = env;
  const begin = async (prompt = 'Add a note', extra = {}) => (await env.start(project.id, prompt, { mode: 'auto-edit', ...extra }))[0];
  const output = async id => (await call('GET', 'sessions/' + id + '/setup')).output;
  const printed = async (id, pattern) => {
    for (let i = 0; i < 400; i++) {
      const found = pattern.exec(await output(id));
      if (found) return found;
      await pause(25);
    }
    assert.fail('setup never printed ' + pattern);
  };
  const act = (id, action) => call('POST', 'sessions/' + id + '/setup', { action });
  const marks = session => readFileSync(join(session.cwd, MARK), 'utf8').trim().split('\n');
  const agentItems = view => view.items.filter(item => item.type !== 'user');
  return { ...env, repo, project, begin, output, printed, act, marks, agentItems, until };
}

test('a setup command is validated like a check, and only a project patch sets it', async t => {
  const { call, raw, project, app, repo, until, agentItems } = await setup(t, null);
  const bad = [
    { command: 'npm ci' }, { command: 'node; rm -rf x' }, { command: 'a|b' }, { command: '' }, { command: 5 },
    { command: 'sh\n' }, { command: 'x'.repeat(501) }, { command: './install.sh' }, { command: 'node', args: 'a b' },
    { command: 'node', args: [1] }, { command: 'node', args: Array(33).fill('a') }, { command: 'node', args: ['x'.repeat(501)] },
    { command: 'node', timeoutSeconds: 0 }, { command: 'node', timeoutSeconds: 7201 }, { command: 'node', timeoutSeconds: 1.5 },
    { command: 'node', shell: true }, { command: 'node', auto: true }, 'npm ci', []
  ];
  for (const value of bad) {
    await assert.rejects(call('PATCH', 'projects/' + project.id, { setup: value }), error => error.status === 400, JSON.stringify(value).slice(0, 60));
  }
  const stored = () => app.store.state.projects[0];
  assert.equal(stored().setup, undefined, 'nothing was saved');
  await assert.rejects(call('PATCH', 'projects/pr_missing', { setup: null }), error => error.status === 404);

  // A bad setup command saves nothing, not even a good check sent with it.
  await assert.rejects(call('PATCH', 'projects/' + project.id, { check: { command: 'node' }, setup: { command: 'npm ci' } }), error => error.status === 400);
  assert.equal(stored().check, undefined);

  const saved = await call('PATCH', 'projects/' + project.id, { setup: { command: 'npm', args: ['ci'] } });
  assert.deepEqual(saved.setup, { command: 'npm', args: ['ci'], timeoutSeconds: 900 });
  const both = await call('PATCH', 'projects/' + project.id, { check: { command: 'node', args: ['--test'] }, setup: { command: process.execPath, args: [], timeoutSeconds: 7200 } });
  assert.equal(both.setup.timeoutSeconds, 7200);
  assert.equal(both.check.command, 'node');
  assert.equal((await call('GET', 'state')).projects[0].setup.command, process.execPath);
  const cleared = await call('PATCH', 'projects/' + project.id, { setup: null });
  assert.equal(cleared.setup, undefined);
  assert.equal(cleared.check.command, 'node', 'removing one leaves the other');
  await call('PATCH', 'projects/' + project.id, { check: null });

  // No other request sets it, whatever it carries, and nothing in the repository is read for it.
  const smuggled = { command: process.execPath, args: ['plant.mjs'] };
  assert.equal((await raw('POST', '/api/projects/' + project.id, { setup: smuggled })).status, 404);
  await call('POST', 'projects', { path: repo, setup: smuggled });
  const { sessions: [session] } = await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo', setup: smuggled }], mode: 'auto-edit', isolate: true, prompt: 'Add a note', setup: smuggled });
  await call('PATCH', 'sessions/' + session.id, { setup: smuggled });
  const done = await until(session.id, idle);
  assert.equal(done.session.setup, undefined, 'a session in a project without a setup command runs none');
  assert.ok(agentItems(done).length > 0);
  const { session: handed } = await call('POST', 'sessions/' + session.id + '/handoff', { provider: 'demo', setup: smuggled });
  assert.equal((await until(handed.id, idle)).session.setup, undefined);
  const automation = await call('POST', 'automations', { name: 'nightly', prompt: 'Add a note', projectId: project.id, provider: 'demo', isolate: true, schedule: { type: 'interval', minutes: 60 }, setup: smuggled });
  const fired = await call('POST', 'automations/' + automation.id + '/run', {});
  assert.equal((await until(fired.lastSessionId, idle)).session.setup, undefined);
  await assert.rejects(call('POST', 'sessions/' + session.id + '/setup', { action: 'retry' }), error => error.status === 409 && /no setup command/.test(error.message));
  assert.equal(stored().setup, undefined, 'the project is unchanged');
  for (const folder of [repo, session.cwd, handed.cwd, app.hub.sessions().find(meta => meta.id === fired.lastSessionId).cwd]) assert.ok(!existsSync(join(folder, PLANTED)), 'nothing a repository carries was run in ' + folder);
});

test('setup runs once in a new worktree, before the first message reaches the agent', async t => {
  const { call, until, begin, output, printed, marks, agentItems, home, repo, project } = await setup(t, setupOf('slow'));
  const session = await begin('Add a note');
  assert.equal(session.status, 'running');
  assert.equal(session.setup.status, 'running');
  assert.deepEqual([session.setup.command, session.setup.args], [process.execPath, ['setup.mjs', 'slow']], 'the session records what was run');

  await printed(session.id, /setup started/);
  const during = await call('GET', 'sessions/' + session.id);
  if (during.session.setup.status === 'running') {
    assert.equal(agentItems(during).length, 0, 'the agent has heard nothing yet');
    const [held] = during.items;
    assert.deepEqual([held.type, held.queued, held.heldFor], ['user', true, 'setup'], 'the first message waits, and says what for');
  }

  const done = await until(session.id, view => idle(view) && agentItems(view).length > 0);
  assert.equal(done.session.setup.status, 'passed');
  assert.equal(done.session.setup.exitCode, 0);
  for (const item of agentItems(done)) assert.ok(item.ts >= done.session.setup.finishedAt, item.type + ' came after setup had finished');
  assert.ok(!done.items[0].queued && !done.items[0].dropped, 'the message was sent');
  assert.deepEqual(marks(session), ['ran before the notes'], 'it ran in the worktree, before the agent changed anything');
  assert.ok(existsSync(join(session.cwd, 'SUTRA_DEMO.md')), 'then the agent did its work');

  assert.match(await output(session.id), /^setup started\nsetup done\n$/);
  const file = join(home, 'sessions', session.id, 'setup.log');
  assert.match(readFileSync(file, 'utf8'), /setup done/, 'the output is kept in the session\'s data folder');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  // Later turns do not run it again.
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'another note' });
  await until(session.id, view => idle(view) && view.items.filter(item => item.type === 'user').length === 2 && view.session.usage.turns === 2);
  assert.deepEqual(marks(session), ['ran before the notes']);

  // A session that works in the project folder itself has no new worktree to prepare.
  const plain = await begin('Add a note', { isolate: false });
  const view = await until(plain.id, idle);
  assert.equal(view.session.setup, undefined);
  assert.ok(!existsSync(join(repo, MARK)), 'the project folder was not set up');

  // Every candidate of a comparison is prepared the same way.
  const { sessions } = await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }, { provider: 'demo' }], mode: 'auto-edit', prompt: 'Add a note' });
  for (const candidate of sessions) {
    assert.equal((await until(candidate.id, entry => idle(entry) && agentItems(entry).length > 0)).session.setup.status, 'passed');
    assert.deepEqual(marks(candidate), ['ran before the notes']);
  }
});

test('setup output is scrubbed of saved keys before it is stored or shown', async t => {
  const { until, begin, output, home } = await setup(t, setupOf('secret'));
  createSecrets(home).set('conn1', 'sk-test-secret-12345');
  const session = await begin();
  await until(session.id, view => view.session.setup.status === 'passed');
  const text = await output(session.id);
  assert.match(text, /the token is \[key hidden\] and nothing else/);
  assert.ok(!text.includes('sk-test-secret-12345'));
  assert.ok(!readFileSync(join(home, 'sessions', session.id, 'setup.log'), 'utf8').includes('sk-test-secret-12345'), 'the stored file is scrubbed too');
  await until(session.id, idle);
});

test('a failed setup is reported and holds the message until the person runs it again or continues', async t => {
  const flag = join(tempDir(t, 'sutra-flag-'), 'ready');
  const { call, until, begin, output, act, marks, agentItems, project } = await setup(t, setupOf('needs', { args: ['setup.mjs', 'needs', flag] }));

  const session = await begin('Add a note');
  const stuck = await until(session.id, waiting);
  assert.equal(stuck.session.setup.status, 'failed');
  assert.equal(stuck.session.setup.exitCode, 5);
  assert.equal(stuck.session.pending, 1);
  assert.match(await output(session.id), /missing what it needs/);
  await pause(200);
  const still = await call('GET', 'sessions/' + session.id);
  assert.equal(agentItems(still).length, 0, 'the agent is not started behind the person\'s back');
  assert.equal(still.items[0].queued, true);
  const card = (await call('GET', 'dashboard')).buckets['needs-you'].find(entry => entry.id === session.id);
  assert.equal(card.pending.kind, 'setup', 'the dashboard lists it as needing the person, and says why');

  // Until the person answers, nothing else starts in the half-prepared folder.
  await assert.rejects(call('POST', 'sessions/' + session.id + '/check', {}), error => error.status === 409 && /Setup did not finish/.test(error.message));
  await assert.rejects(call('POST', 'sessions/' + session.id + '/git', { action: 'commit' }), error => error.status === 409);
  await assert.rejects(act(session.id, 'whatever'), error => error.status === 400);

  // Running it again with nothing changed fails again; once the cause is gone it passes and the held message is sent.
  const again = await act(session.id, 'retry');
  assert.equal(again.setup.status, 'running');
  const failedTwice = await until(session.id, view => waiting(view) && view.session.setup.startedAt === again.setup.startedAt);
  assert.equal(failedTwice.session.setup.status, 'failed');
  writeFileSync(flag, '');
  await act(session.id, 'retry');
  const done = await until(session.id, view => idle(view) && agentItems(view).length > 0);
  assert.equal(done.session.setup.status, 'passed');
  assert.equal(done.session.pending, 0);
  assert.deepEqual(marks(session), Array(3).fill('ran before the notes'), 'three runs, all before the agent\'s first edit');
  assert.ok(!done.items[0].queued && !done.items[0].dropped);
  await assert.rejects(act(session.id, 'continue'), error => error.status === 409, 'a setup that passed has nothing to continue without');

  // The other answer: go on without it. The result stays on record, and later messages are not held.
  await call('PATCH', 'projects/' + project.id, { setup: setupOf('fail') });
  const second = await begin('Add another note');
  await until(second.id, waiting);
  assert.match(await output(second.id), /install failed/);
  const answered = await act(second.id, 'continue');
  assert.equal(answered.setup.continued, true);
  const went = await until(second.id, view => idle(view) && agentItems(view).length > 0);
  assert.deepEqual([went.session.setup.status, went.session.setup.exitCode, went.session.setup.continued], ['failed', 3, true]);
  await call('POST', 'sessions/' + second.id + '/messages', { text: 'one more' });
  const after = await until(second.id, view => idle(view) && view.session.usage.turns === 2);
  assert.ok(after.items.every(item => !item.queued));
  assert.deepEqual(marks(second), ['ran before the notes']);

  // With no message waiting, a failure still asks, and holds the first message that arrives.
  const { sessions: [quiet] } = await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'auto-edit', isolate: true });
  await until(quiet.id, waiting);
  await call('POST', 'sessions/' + quiet.id + '/interrupt', {});
  assert.equal((await until(quiet.id, idle)).session.setup.status, 'failed');
  const held = await call('POST', 'sessions/' + quiet.id + '/messages', { text: 'Add a note' });
  assert.equal(held.status, 'waiting', 'the setup is still unanswered, so the message waits and the session asks');
  assert.equal(held.title, 'Add a note');
  await act(quiet.id, 'continue');
  await until(quiet.id, view => idle(view) && agentItems(view).some(item => item.type === 'assistant'));
});

test('a setup that runs out of time or cannot start says so and waits for an answer', async t => {
  const { call, until, begin, output, act, agentItems, project } = await setup(t, setupOf('wait', { timeoutSeconds: 1 }));
  const slow = await begin();
  const late = await until(slow.id, waiting);
  assert.deepEqual([late.session.setup.status, late.session.setup.timedOut], ['error', true]);
  assert.match(await output(slow.id), /longer than its limit of 1 seconds/);
  assert.equal(agentItems(late).length, 0);
  await act(slow.id, 'continue');
  await until(slow.id, view => idle(view) && agentItems(view).length > 0);

  await call('PATCH', 'projects/' + project.id, { setup: { command: 'sutra-no-such-program', args: [], timeoutSeconds: 5 } });
  const missing = await begin();
  const lost = await until(missing.id, waiting);
  assert.deepEqual([lost.session.setup.status, lost.session.setup.timedOut], ['error', undefined]);
  assert.match(await output(missing.id), /not found on your PATH/);

  // Running it again uses the command as the project has it now, so a mistake can be corrected in the settings.
  await call('PATCH', 'projects/' + project.id, { setup: null });
  await assert.rejects(act(missing.id, 'retry'), error => error.status === 409 && /no setup command/.test(error.message));
  await call('PATCH', 'projects/' + project.id, { setup: setupOf('pass') });
  await act(missing.id, 'retry');
  const done = await until(missing.id, view => idle(view) && agentItems(view).length > 0);
  assert.deepEqual([done.session.setup.status, done.session.setup.args], ['passed', ['setup.mjs', 'pass']]);
});

test('setup can be stopped on its own, which asks, or with the session, which sends nothing', async t => {
  const { call, until, begin, printed, act, agentItems } = await setup(t, setupOf('wait'));

  const first = await begin('Add a note');
  await printed(first.id, /waiting/);
  await assert.rejects(call('POST', 'sessions/' + first.id + '/handoff', { provider: 'demo' }), error => error.status === 409 && /setup/.test(error.message));
  await assert.rejects(call('POST', 'sessions/' + first.id + '/check', {}), error => error.status === 409);
  await assert.rejects(act(first.id, 'retry'), error => error.status === 409 && /already running/.test(error.message));
  await assert.rejects(act(first.id, 'continue'), error => error.status === 409 && /still running/.test(error.message));
  await call('DELETE', 'sessions/' + first.id + '/setup');
  const asked = await until(first.id, waiting);
  assert.equal(asked.session.setup.status, 'stopped');
  assert.equal(asked.items[0].queued, true, 'the message is still waiting for the answer');
  await call('DELETE', 'sessions/' + first.id + '/setup');   // stopping again is harmless
  await act(first.id, 'continue');
  await until(first.id, view => idle(view) && agentItems(view).some(item => item.type === 'assistant'));

  // Stop on the session ends setup and drops what was waiting, like stopping a turn.
  const second = await begin('Add a second note');
  await printed(second.id, /waiting/);
  await call('POST', 'sessions/' + second.id + '/interrupt', {});
  const stopped = await call('GET', 'sessions/' + second.id);
  assert.deepEqual([stopped.session.status, stopped.session.setup.status], ['idle', 'stopped']);
  assert.deepEqual([stopped.items[0].queued, stopped.items[0].dropped], [false, true]);
  assert.ok(stopped.items.some(item => item.type === 'info' && item.text === 'Stopped.'));
  assert.ok(!stopped.items.some(item => item.type === 'assistant'));
  // The setup is still unanswered, so it can be run again from rest.
  assert.equal((await act(second.id, 'retry')).setup.status, 'running');
  await printed(second.id, /waiting/);
  await call('POST', 'sessions/' + second.id + '/interrupt', {});
});

test('deleting, discarding or closing the app while setup runs ends its programs first', async t => {
  const { call, until, begin, printed, app } = await setup(t, setupOf('bg'));
  const alive = pid => { try { process.kill(+pid, 0); return true; } catch { return false; } };
  const gone = async pid => { for (let i = 0; i < 80 && alive(pid); i++) await pause(50); return !alive(pid); };

  const first = await begin();
  const [, inner] = await printed(first.id, /inner (\d+)/);
  assert.ok(alive(inner));
  await call('DELETE', 'sessions/' + first.id);
  assert.ok(!existsSync(first.worktree.path), 'the worktree could be removed');
  assert.ok(await gone(inner), 'nothing the setup started is left running');
  await assert.rejects(call('GET', 'sessions/' + first.id), error => error.status === 404);

  const second = await begin();
  const [, other] = await printed(second.id, /inner (\d+)/);
  await call('POST', 'sessions/' + second.id + '/git', { action: 'discard' });
  assert.ok(!existsSync(second.worktree.path));
  assert.ok(await gone(other));
  const closed = await until(second.id, idle);
  assert.deepEqual([closed.session.closed, closed.session.setup.status], [true, 'stopped']);
  assert.ok(!closed.items.some(item => item.type === 'assistant'), 'the waiting message was not sent to a folder that is gone');
  await assert.rejects(call('POST', 'sessions/' + second.id + '/setup', { action: 'retry' }), error => error.status === 409 && /no worktree/.test(error.message));

  const third = await begin();
  const [, last] = await printed(third.id, /inner (\d+)/);
  await app.hub.shutdown();
  assert.equal(app.hub.sessions().find(meta => meta.id === third.id).setup.status, 'stopped');
  assert.ok(await gone(last));
});

test('a hand-off sets up its new worktree after the changes are applied and before the agent hears of them', async t => {
  const { call, until, begin, marks, agentItems } = await setup(t, setupOf('pass'));
  const source = await begin('Add a note');
  await until(source.id, view => idle(view) && agentItems(view).length > 0);
  assert.deepEqual(marks(source), ['ran before the notes']);

  const { session } = await call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', mode: 'plan' });
  assert.equal(session.setup.status, 'running');
  const done = await until(session.id, view => idle(view) && agentItems(view).length > 0);
  assert.equal(done.session.setup.status, 'passed');
  assert.deepEqual(marks(session), ['ran after the notes'], 'setup saw the files as they were handed over');
  assert.match(done.items[0].text, /already applied in this folder, uncommitted/);
  for (const item of agentItems(done)) assert.ok(item.ts >= done.session.setup.finishedAt);
  assert.deepEqual(marks(source), ['ran before the notes'], 'the original session was not set up again');
});

test('a setup cut short by a restart reads as stopped, and still asks before anything is sent', async t => {
  const { until, begin, agentItems, home, app } = await setup(t, setupOf('pass'));
  const session = await begin();
  await until(session.id, view => idle(view) && agentItems(view).length > 0);
  await app.close();
  const folder = join(home, 'sessions', session.id);
  const meta = JSON.parse(readFileSync(join(folder, 'meta.json'), 'utf8'));
  Object.assign(meta, { status: 'running', setup: { ...meta.setup, status: 'running', exitCode: null, finishedAt: null } });
  writeFileSync(join(folder, 'meta.json'), JSON.stringify(meta));
  appendFileSync(join(folder, 'items.jsonl'), JSON.stringify({ id: 'u_waiting', type: 'user', text: 'was waiting', queued: true, heldFor: 'setup', seq: 999, ts: 1 }) + '\n');

  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  const restored = again.hub.session(session.id);
  assert.deepEqual([restored.session.status, restored.session.setup.status], ['waiting', 'stopped']);
  const kept = restored.items.find(item => item.id === 'u_waiting');
  assert.deepEqual([kept.queued, !!kept.dropped], [true, false], 'the message that was held for setup is kept across a restart');
  await assert.rejects(() => again.hub.startCheck(session.id), /Setup did not finish/);
  assert.equal(again.hub.setupAction(session.id, { action: 'continue' }).setup.continued, true);
  for (let i = 0; i < 400 && again.hub.session(session.id).session.status !== 'idle'; i++) await pause(25);
  const sent = again.hub.session(session.id);
  assert.equal(sent.session.status, 'idle');
  assert.deepEqual([sent.items.find(item => item.id === 'u_waiting').queued, sent.items.some(item => item.type === 'assistant' && item.seq > 999)], [false, true], 'it went to the agent once the person continued');
});

test('the setup routes need the token and a local, same-origin request', async t => {
  const { app, base, raw, cookie, project, begin, until, agentItems } = await setup(t, setupOf('pass'));
  const source = await begin();
  await until(source.id, view => idle(view) && agentItems(view).length > 0);
  const routes = [
    ['PATCH', '/api/projects/' + project.id, { setup: null }], ['GET', '/api/sessions/' + source.id + '/setup'],
    ['POST', '/api/sessions/' + source.id + '/setup', { action: 'retry' }], ['DELETE', '/api/sessions/' + source.id + '/setup']
  ];
  for (const [method, path, body] of routes) {
    const headers = body === undefined ? {} : { 'content-type': 'application/json' };
    const send = extra => fetch(base + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal((await send({})).status, 401, method + ' ' + path + ' without the token');
    assert.equal((await send({ cookie: 'agentsutra_session=wrong' })).status, 401);
    assert.equal((await send({ cookie, origin: 'https://evil.example' })).status, 403, method + ' ' + path + ' from another site');
    const rebound = await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: app.port, path, method, headers: { ...headers, cookie, host: 'evil.example:' + app.port } }, response => { response.resume(); resolve(response.statusCode); })
        .on('error', reject).end(body === undefined ? undefined : JSON.stringify(body));
    });
    assert.equal(rebound, 403, method + ' ' + path + ' with another host name');
  }
  assert.equal(app.store.state.projects[0].setup.command, process.execPath, 'none of the refused requests changed the project');
  assert.equal((await raw('GET', '/api/sessions/' + source.id + '/setup')).status, 200);
});
