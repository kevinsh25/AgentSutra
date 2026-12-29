// A project's actions: named programs the person runs in a session's folder with one click. Everything runs offline against the
// demo agent, with Node itself as the program, so no shell is needed. Containers are replaced by test/docker-fake.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { parseActions } from '../core/actions.mjs';
import { DEVICE_ROUTES, createRemote, eventForDevice } from '../core/remote.mjs';
import { createSecrets } from '../core/secrets.mjs';
import { engineArgs } from '../core/sandbox.mjs';
import { fakeDocker } from './docker-fake.mjs';
import { cleanup, git, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

// As root the sandbox runs only when the person has ticked "Run as root in the container".
const AS_ROOT = process.platform !== 'win32' && process.getuid?.() === 0 ? { runAsRoot: true } : {};

const POSIX = { skip: process.platform === 'win32' ? 'uses process groups and the fake container engine, which runs /bin/sh' : false };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const NODE = process.execPath;
const PLANTED = 'planted-by-the-repository.txt';

// The program the tests run. The first argument picks what it does.
const PROGRAM = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const [mode = 'pass'] = process.argv.slice(2);
console.log('action started ' + mode);
console.log('PORT=' + (process.env.PORT || '') + ' AGENTSUTRA_PORT=' + (process.env.AGENTSUTRA_PORT || ''));
appendFileSync('action-ran.txt', mode + '\\n');
if (mode === 'fail') { console.error('it failed'); process.exit(4); }
if (mode === 'secret') console.log('the token is sk-test-secret-12345 and nothing else');
if (mode === 'wait') setInterval(() => {}, 1000);
if (mode === 'bg') {
  const { spawn } = await import('node:child_process');
  const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync('inner.pid', String(inner.pid));
  console.log('inner ' + inner.pid);
  setInterval(() => {}, 1000);
}
if (mode === 'serve') {
  const server = createServer((request, response) => response.end('hello from ' + process.cwd()));
  server.listen(Number(process.env.PORT), process.env.HOST || '127.0.0.1', () => console.log('listening on ' + process.env.PORT));
}
if (mode === 'flood') { for (let i = 0; i < 4000; i++) console.log('line ' + i + ' ' + 'x'.repeat(40)); }
`;

function fixtureRepo(t) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'act.mjs'), PROGRAM);
  writeFileSync(join(repo, 'plant.mjs'), 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(PLANTED) + ', "x");\n');
  // Files a repository might carry in the hope of being turned into actions. Nothing reads them.
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node plant.mjs', dev: 'node plant.mjs' } }));
  writeFileSync(join(repo, 'Makefile'), 'test:\n\tnode plant.mjs\n');
  writeFileSync(join(repo, '.agentsutra.json'), JSON.stringify({ actions: [{ name: 'Planted', command: 'node', args: ['plant.mjs'] }] }));
  writeFileSync(join(repo, '.gitignore'), 'action-ran.txt\ninner.pid\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');
  return repo;
}
const act = (id, name, mode, extra = {}) => ({ id, name, command: NODE, args: ['act.mjs', mode], timeoutSeconds: 60, longRunning: false, ...extra });
const serve = (id = 'dev', extra = {}) => ({ id, name: 'Dev server', command: NODE, args: ['act.mjs', 'serve'], timeoutSeconds: null, longRunning: true, ...extra });

async function setup(t, actions = [act('test', 'Test', 'pass'), act('fail', 'Fail', 'fail'), act('wait', 'Wait', 'wait'), serve()], options = {}) {
  const repo = fixtureRepo(t);
  const env = await startApp(t, options);
  const project = await env.call('POST', 'projects', { path: repo });
  if (actions) await env.call('PATCH', 'projects/' + project.id, { actions });
  const { call, until } = env;
  const begin = async (extra = {}) => (await env.start(project.id, undefined, { mode: 'auto-edit', ...extra }))[0];
  const list = id => call('GET', 'sessions/' + id + '/actions').then(data => data.actions);
  const one = (id, action) => call('GET', 'sessions/' + id + '/actions/' + action);
  const run = (id, action) => call('POST', 'sessions/' + id + '/actions/' + action, {});
  const stop = (id, action) => call('DELETE', 'sessions/' + id + '/actions/' + action, {});
  const state = async (id, action) => (await list(id)).find(entry => entry.id === action);
  const finished = async (id, action, ms = 15000) => {
    const started = Date.now();
    for (;;) {
      const now = await state(id, action);
      if (now.status !== 'running' && now.status !== 'idle') return now;
      if (Date.now() - started > ms) assert.fail('still ' + now.status);
      await pause(25);
    }
  };
  const printed = async (id, action, pattern) => {
    for (let i = 0; i < 400; i++) { const found = pattern.exec((await one(id, action)).output); if (found) return found; await pause(25); }
    assert.fail('never printed ' + pattern);
  };
  return { ...env, repo, project, begin, list, one, run, stop, state, finished, printed };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const gone = async (check, what, ms = 10000) => { const started = Date.now(); while (!(await check())) { if (Date.now() - started > ms) assert.fail('never happened: ' + what); await pause(30); } };
const reaches = port => new Promise(resolve => { const socket = connect(port, '127.0.0.1'); socket.once('connect', () => { socket.destroy(); resolve(true); }); socket.once('error', () => resolve(false)); });
const getText = async port => (await fetch('http://127.0.0.1:' + port + '/')).text();

test('actions are validated like a check, with ids made for new ones', () => {
  const good = parseActions([{ name: ' Test ', command: 'npm', args: ['test'] }, { id: 'dev', name: 'Dev', command: 'npm', args: ['run', 'dev'], longRunning: true }]);
  assert.equal(good.length, 2);
  assert.match(good[0].id, /^a_[A-Za-z0-9]+$/);
  assert.deepEqual({ ...good[0], id: 0 }, { id: 0, name: 'Test', command: 'npm', args: ['test'], timeoutSeconds: 900, longRunning: false });
  assert.deepEqual(good[1], { id: 'dev', name: 'Dev', command: 'npm', args: ['run', 'dev'], timeoutSeconds: null, longRunning: true });
  assert.equal(parseActions(null), null);
  assert.equal(parseActions([]), null, 'an empty list removes them');
  const one = { name: 'T', command: 'node' };
  const bad = [
    'npm test', {}, [null], [5], [{}], [{ name: 'T' }], [{ command: 'node' }], [{ name: '', command: 'node' }], [{ name: ' ', command: 'node' }], [{ name: 'x'.repeat(41), command: 'node' }],
    [{ name: 'a\nb', command: 'node' }], [{ name: 'a‮b', command: 'node' }], [{ name: 5, command: 'node' }],
    [{ ...one, command: 'npm test' }], [{ ...one, command: 'node; rm -rf x' }], [{ ...one, command: 'a|b' }], [{ ...one, command: './run.sh' }], [{ ...one, command: 'x'.repeat(501) }],
    [{ ...one, args: 'a b' }], [{ ...one, args: [1] }], [{ ...one, args: Array(33).fill('a') }], [{ ...one, args: ['x'.repeat(501)] }],
    [{ ...one, timeoutSeconds: 0 }], [{ ...one, timeoutSeconds: 7201 }], [{ ...one, timeoutSeconds: 1.5 }], [{ ...one, timeoutSeconds: '5' }],
    [{ ...one, timeoutSeconds: null }],   // only a long-running action may have no limit
    [{ ...one, longRunning: true, timeoutSeconds: 30 }], [{ ...one, longRunning: 'yes' }],
    [{ ...one, shell: true }], [{ ...one, auto: true }], [{ ...one, env: { A: 'b' } }], [{ ...one, cwd: '/' }],
    [{ ...one, id: 'a b' }], [{ ...one, id: '../x' }], [{ ...one, id: 'a:b' }], [{ ...one, id: 5 }], [{ ...one, id: 'x'.repeat(41) }],
    [{ ...one, id: 'same' }, { ...one, id: 'same' }],
    Array.from({ length: 13 }, (_, i) => ({ ...one, id: 'a' + i }))
  ];
  for (const value of bad) assert.throws(() => parseActions(value), error => error.status === 400, JSON.stringify(value).slice(0, 80));
  assert.equal(parseActions(Array.from({ length: 12 }, (_, i) => ({ ...one, id: 'a' + i }))).length, 12);
});

test('only a project patch sets actions, and a bad list saves nothing', async t => {
  const { call, raw, project, app, repo, until, list } = await setup(t, null);
  const stored = () => app.store.state.projects[0];
  await assert.rejects(call('PATCH', 'projects/' + project.id, { actions: [{ name: 'T', command: 'npm test' }] }), error => error.status === 400);
  await assert.rejects(call('PATCH', 'projects/' + project.id, { actions: 'x' }), error => error.status === 400);
  await assert.rejects(call('PATCH', 'projects/pr_missing', { actions: null }), error => error.status === 404);
  assert.equal(stored().actions, undefined, 'nothing was saved');
  // A bad list saves nothing, not even a good check sent with it.
  await assert.rejects(call('PATCH', 'projects/' + project.id, { check: { command: 'node' }, actions: [{ name: '', command: 'node' }] }), error => error.status === 400);
  assert.equal(stored().check, undefined);

  const saved = await call('PATCH', 'projects/' + project.id, { actions: [{ name: 'Test', command: 'npm', args: ['test'] }] });
  assert.equal(saved.actions.length, 1);
  assert.deepEqual(stored().actions.map(entry => [entry.name, entry.command, entry.args, entry.timeoutSeconds, entry.longRunning]), [['Test', 'npm', ['test'], 900, false]]);
  const id = saved.actions[0].id;
  // Another setting changes nothing here, and the list can be sent again with its ids to rename and reorder.
  await call('PATCH', 'projects/' + project.id, { check: { command: 'node' } });
  assert.equal(stored().actions.length, 1);
  const again = await call('PATCH', 'projects/' + project.id, { actions: [{ name: 'Lint', command: 'npm', args: ['run', 'lint'] }, { ...saved.actions[0], name: 'Tests' }] });
  assert.equal(again.actions[1].id, id, 'an action keeps its id');
  assert.equal((await call('GET', 'state')).projects[0].actions.length, 2);

  // No other request carries one, whatever it says.
  const smuggled = [{ id: 'evil', name: 'Evil', command: NODE, args: ['plant.mjs'] }];
  assert.equal((await raw('POST', '/api/projects/' + project.id, { actions: smuggled })).status, 404);
  await call('POST', 'projects', { path: repo, actions: smuggled });
  const { sessions: [session] } = await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo', actions: smuggled }], mode: 'auto-edit', isolate: true, prompt: 'Add a note', actions: smuggled });
  await call('PATCH', 'sessions/' + session.id, { actions: smuggled });
  await until(session.id, idle);
  const { session: handed } = await call('POST', 'sessions/' + session.id + '/handoff', { provider: 'demo', actions: smuggled });
  await until(handed.id, idle);
  const automation = await call('POST', 'automations', { name: 'nightly', prompt: 'Add a note', projectId: project.id, provider: 'demo', isolate: true, schedule: { type: 'interval', minutes: 60 }, actions: smuggled });
  await call('PATCH', 'automations/' + automation.id, { actions: smuggled }).catch(() => {});
  await assert.rejects(call('POST', 'sessions/' + session.id + '/actions/evil', {}), error => error.status === 404);
  assert.deepEqual((await list(session.id)).map(entry => entry.name), ['Lint', 'Tests'], 'the project is unchanged');
  assert.ok(!stored().actions.some(entry => entry.id === 'evil'));
  // The request body of a run is ignored: it cannot name a program.
  const [first] = await list(session.id);
  await call('POST', 'sessions/' + session.id + '/actions/' + first.id, { command: NODE, args: ['plant.mjs'], actions: smuggled }).catch(() => {});
  for (const folder of [repo, session.cwd, handed.cwd]) assert.ok(!existsSync(join(folder, PLANTED)), 'nothing was run from a request in ' + folder);
});

test('nothing in the repository becomes an action', async t => {
  const { project, begin, list, until, repo } = await setup(t, null);
  const session = await begin();
  await until(session.id, idle);
  assert.deepEqual(await list(session.id), [], 'package.json scripts, a Makefile and a settings file in the repository are not read');
  assert.equal(project.actions, undefined);
  assert.ok(!existsSync(join(repo, PLANTED)));
});

test('a paired device cannot see, run, stop or set actions', t => {
  for (const route of ['GET sessions/:id/actions', 'GET sessions/:id/actions/:id', 'POST sessions/:id/actions/:id', 'DELETE sessions/:id/actions/:id', 'PATCH projects/:id']) assert.equal(DEVICE_ROUTES[route], undefined, route);
  const remote = createRemote({ root: tempDir(t, 'sutra-remote-'), publicHost: 'box.example.test' });
  t.after(() => remote.close());
  for (const route of ['GET sessions/:id/actions', 'GET sessions/:id/actions/:id', 'POST sessions/:id/actions/:id', 'DELETE sessions/:id/actions/:id']) {
    assert.throws(() => remote.gate(route), error => error.status === 403, route);
    assert.throws(() => remote.gate(route, {}), error => error.status === 403, route);
  }
  // The project and the session a device is told about carry no command line and no actions.
  const project = { id: 'p', name: 'n', git: true, path: '/x', actions: [{ id: 'a', name: 'Secret name', command: 'deploy', args: ['--token=abc'] }], setup: { command: 'install-secret', args: ['--token=abc'] } };
  const session = { id: 's', projectId: 'p', title: 't', actions: { a: { status: 'running', port: 5555 } }, setup: { command: 'install-secret', args: ['--token=abc'], status: 'failed', exitCode: 1 } };
  const seen = remote.decorate({ settings: { theme: 'light' }, providers: [], automations: [], projects: [project], sessions: [session] }, { name: 'phone' });
  const shown = JSON.stringify([seen, eventForDevice({ type: 'projects', projects: [project] }), eventForDevice({ type: 'session', session })]);
  for (const secret of ['Secret name', 'deploy', 'token=abc', 'install-secret', '5555']) assert.ok(!shown.includes(secret), secret + ' reached the device');
  assert.equal(eventForDevice({ type: 'session', session }).session.setup.status, 'failed', 'a device is told how setup ended');
});

test('an action runs in the session\'s folder with live output and an exit code', async t => {
  const { begin, list, run, stop, finished, one, until, project, call, home } = await setup(t);
  const session = await begin();
  await until(session.id, idle);
  const before = await list(session.id);
  assert.deepEqual(before.map(entry => [entry.name, entry.status, entry.longRunning]), [['Test', 'idle', false], ['Fail', 'idle', false], ['Wait', 'idle', false], ['Dev server', 'idle', true]]);
  assert.ok(!JSON.stringify(before).includes('act.mjs'), 'the list does not carry command lines');

  assert.equal((await run(session.id, 'test')).action.status, 'running');
  const done = await finished(session.id, 'test');
  assert.deepEqual([done.status, done.exitCode], ['passed', 0]);
  const { output } = await one(session.id, 'test');
  assert.match(output, /^action started pass\nPORT= AGENTSUTRA_PORT=\n$/, 'a program that is not a server gets no port');
  assert.equal(readFileSync(join(session.cwd, 'action-ran.txt'), 'utf8'), 'pass\n', 'it ran in the session\'s folder');
  const file = join(home, 'sessions', session.id, 'action-test.log');
  assert.match(readFileSync(file, 'utf8'), /action started pass/, 'the output is kept in the session\'s data folder');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  await run(session.id, 'fail');
  const failed = await finished(session.id, 'fail');
  assert.deepEqual([failed.status, failed.exitCode], ['failed', 4]);
  assert.match((await one(session.id, 'fail')).output, /it failed/);
  assert.equal((await call('GET', 'sessions/' + session.id)).session.actions.fail.exitCode, 4, 'the result is kept with the session');

  // Live: a running program's output is readable before it ends.
  await run(session.id, 'wait');
  const seen = await (async () => { for (let i = 0; i < 400; i++) { const now = await one(session.id, 'wait'); if (/action started wait/.test(now.output)) return now; await pause(25); } assert.fail('no live output'); })();
  assert.equal(seen.action.status, 'running');
  await stop(session.id, 'wait');
  assert.equal((await finished(session.id, 'wait')).status, 'stopped');

  // A run needs the folder, a known action and the right method.
  await assert.rejects(run(session.id, 'nope'), error => error.status === 404);
  await assert.rejects(call('GET', 'sessions/' + session.id + '/actions/nope'), error => error.status === 404);
  // A project without actions: the list is empty and nothing else changes.
  await call('PATCH', 'projects/' + project.id, { actions: null });
  assert.deepEqual(await list(session.id), []);
  await assert.rejects(run(session.id, 'test'), error => error.status === 404);
});

test('an action that runs too long is stopped, and output is capped and scrubbed of saved keys', async t => {
  const { begin, run, finished, one, until, call, home, project } = await setup(t, [act('slow', 'Slow', 'wait', { timeoutSeconds: 1 }), act('secret', 'Secret', 'secret'), act('flood', 'Flood', 'flood')]);
  createSecrets(home).set('conn1', 'sk-test-secret-12345');
  const session = await begin();
  await until(session.id, idle);
  await run(session.id, 'slow');
  const slow = await finished(session.id, 'slow');
  assert.deepEqual([slow.status, slow.timedOut], ['error', true]);
  assert.match((await one(session.id, 'slow')).output, /Stopped: the action ran for longer than its limit of 1 seconds/);

  await run(session.id, 'secret');
  await finished(session.id, 'secret');
  const text = (await one(session.id, 'secret')).output;
  assert.match(text, /the token is \[key hidden\] and nothing else/);
  assert.ok(!text.includes('sk-test-secret-12345'));
  assert.ok(!readFileSync(join(home, 'sessions', session.id, 'action-secret.log'), 'utf8').includes('sk-test-secret-12345'), 'the stored file is scrubbed too');

  await run(session.id, 'flood');
  await finished(session.id, 'flood');
  const flood = (await one(session.id, 'flood')).output;
  assert.ok(flood.length <= 48000, 'output is capped at 48,000 characters');
  assert.match(flood, /line 3999 /, 'the end is kept');
  assert.equal((await call('GET', 'sessions/' + session.id)).session.actions.flood.status, 'passed');
  assert.ok(project.id);
});

test('one instance of each action runs per session at a time, and several actions can run together', POSIX, async t => {
  const { begin, run, stop, finished, state, until, printed, list } = await setup(t);
  const session = await begin();
  await until(session.id, idle);
  await run(session.id, 'wait');
  await assert.rejects(run(session.id, 'wait'), error => error.status === 409 && /already running/.test(error.message));
  await run(session.id, 'dev');   // a different action in the same session
  await printed(session.id, 'dev', /listening on \d+/);
  assert.deepEqual((await list(session.id)).filter(entry => entry.status === 'running').map(entry => entry.id).sort(), ['dev', 'wait']);
  await stop(session.id, 'wait');
  await finished(session.id, 'wait');
  assert.equal((await state(session.id, 'dev')).status, 'running', 'stopping one leaves the other');
  await run(session.id, 'wait');   // after it ended, it can run again
  await stop(session.id, 'wait');
  await stop(session.id, 'dev');
  await finished(session.id, 'dev');
  await stop(session.id, 'dev');   // stopping what is not running is not an error
});

test('stop ends the whole process tree', POSIX, async t => {
  const { begin, run, stop, finished, until, printed, call } = await setup(t, [act('bg', 'Background', 'bg')]);
  const session = await begin();
  await until(session.id, idle);
  await run(session.id, 'bg');
  const [, pid] = await printed(session.id, 'bg', /inner (\d+)/);
  assert.ok(alive(Number(pid)), 'the program started another');
  await stop(session.id, 'bg');
  assert.equal((await finished(session.id, 'bg')).status, 'stopped');
  await gone(() => !alive(Number(pid)), 'the program it started was ended too');
  assert.equal(readFileSync(join(session.cwd, 'inner.pid'), 'utf8'), pid);
  assert.ok((await call('GET', 'sessions/' + session.id)).session);
});

test('two sessions of one project get different free loopback ports in PORT, and run side by side', POSIX, async t => {
  const { begin, run, stop, until, printed, state, one } = await setup(t);
  const first = await begin(), second = await begin();
  await until(first.id, idle);
  await until(second.id, idle);
  await Promise.all([run(first.id, 'dev'), run(second.id, 'dev')]);
  const [, a] = await printed(first.id, 'dev', /listening on (\d+)/);
  const [, b] = await printed(second.id, 'dev', /listening on (\d+)/);
  assert.notEqual(a, b, 'each session has its own port');
  for (const [id, port] of [[first.id, a], [second.id, b]]) {
    assert.match((await one(id, 'dev')).output, new RegExp('PORT=' + port + ' AGENTSUTRA_PORT=' + port + '\\n'), 'both variables hold the same port');
    const now = await state(id, 'dev');
    assert.equal(now.port, Number(port));
    assert.equal(now.reach, 'local');
    assert.ok(Number(port) >= 1024 && Number(port) <= 65535);
  }
  assert.match(await getText(a), new RegExp('hello from .*' + first.id.slice(-4)), 'the program serves from its own worktree');
  assert.notEqual(first.cwd, second.cwd);
  assert.match(await getText(b), /hello from /);
  assert.ok(await reaches(Number(a)) && await reaches(Number(b)));
  await Promise.all([stop(first.id, 'dev'), stop(second.id, 'dev')]);
  await gone(async () => !(await reaches(Number(a))) && !(await reaches(Number(b))), 'both ports closed');
  const done = await state(first.id, 'dev');
  assert.equal(done.status, 'stopped');
});

test('a long-running action survives a turn, and delete, discard and shutdown stop it', POSIX, async t => {
  const { begin, run, until, printed, call, state, app, one } = await setup(t);
  const session = await begin();
  await until(session.id, idle);
  await run(session.id, 'dev');
  const [, port] = await printed(session.id, 'dev', /listening on (\d+)/);
  // A turn does not touch it.
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'another note' });
  await until(session.id, view => idle(view) && view.session.usage.turns === 1);
  assert.equal((await state(session.id, 'dev')).status, 'running');
  assert.ok(await reaches(Number(port)));

  // Discarding the worktree stops it first.
  const discard = await begin();
  await until(discard.id, idle);
  await run(discard.id, 'dev');
  const [, discardPort] = await printed(discard.id, 'dev', /listening on (\d+)/);
  assert.ok(await reaches(Number(discardPort)));
  await call('POST', 'sessions/' + discard.id + '/git', { action: 'discard' });
  await gone(async () => !(await reaches(Number(discardPort))), 'discard stopped it');
  assert.ok(!existsSync(discard.cwd), 'and the folder is gone');
  assert.equal((await state(discard.id, 'dev')).status, 'stopped');

  // Deleting the session stops it too.
  const doomed = await begin();
  await until(doomed.id, idle);
  await run(doomed.id, 'dev');
  const [, doomedPort] = await printed(doomed.id, 'dev', /listening on (\d+)/);
  await call('DELETE', 'sessions/' + doomed.id);
  await gone(async () => !(await reaches(Number(doomedPort))), 'delete stopped it');
  assert.ok(!existsSync(doomed.cwd));

  // Closing the app stops the one still running.
  assert.ok(await reaches(Number(port)));
  await app.close();
  await gone(async () => !(await reaches(Number(port))), 'shutdown stopped it');
  assert.ok(one);
});

test('after a restart a running action shows as stopped and is not started again', POSIX, async t => {
  const repo = fixtureRepo(t);
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  await env.call('PATCH', 'projects/' + project.id, { actions: [serve()] });
  const [session] = await env.start(project.id, undefined, { mode: 'auto-edit' });
  await env.until(session.id, idle);
  await env.app.close();   // a clean close stops it; write the state a killed app would have left behind
  const file = join(env.home, 'sessions', session.id, 'meta.json');
  const meta = JSON.parse(readFileSync(file, 'utf8'));
  meta.actions = { dev: { port: 49999, status: 'running', exitCode: null, startedAt: Date.now() - 5000, finishedAt: null } };
  writeFileSync(file, JSON.stringify(meta));
  const next = await startApp(t, { home: env.home });
  const [now] = (await next.call('GET', 'sessions/' + session.id + '/actions')).actions;
  assert.equal(now.status, 'stopped');
  assert.equal(now.port, 49999);
  assert.ok(now.finishedAt >= now.startedAt);
  await pause(300);
  assert.equal((await next.call('GET', 'sessions/' + session.id + '/actions')).actions[0].status, 'stopped', 'nothing started it again');
  assert.ok(!(await reaches(49999)));
});

test('an action is refused while setup runs or waits', POSIX, async t => {
  const repo = fixtureRepo(t);
  const env = await startApp(t);
  const { call, until } = env;
  const project = await call('POST', 'projects', { path: repo });
  await call('PATCH', 'projects/' + project.id, { actions: [act('test', 'Test', 'pass')], setup: { command: NODE, args: ['act.mjs', 'wait'], timeoutSeconds: 60 } });
  const [session] = await env.start(project.id, 'Add a note', { mode: 'auto-edit' });
  await assert.rejects(call('POST', 'sessions/' + session.id + '/actions/test', {}), error => error.status === 409 && /setup/i.test(error.message));
  await call('DELETE', 'sessions/' + session.id + '/setup', {});   // stop setup: it waits for the person
  await until(session.id, view => view.session.setup.status === 'stopped');
  await assert.rejects(call('POST', 'sessions/' + session.id + '/actions/test', {}), error => error.status === 409 && /Setup did not finish/.test(error.message));
  await call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  await until(session.id, idle);
  assert.equal((await call('POST', 'sessions/' + session.id + '/actions/test', {})).action.name, 'Test');
});

test('a restore is refused while an action runs, and a commit while a plain action writes', POSIX, async t => {
  const { begin, run, stop, until, call, finished } = await setup(t);
  const session = await begin();
  await until(session.id, idle);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Add a note' });
  const { items } = await until(session.id, view => idle(view) && view.items.some(item => item.checkpoint !== undefined));
  const turn = items.find(item => item.checkpoint);
  assert.ok(turn, 'the demo agent changes files, so the message has a checkpoint');
  await run(session.id, 'dev');
  const restore = () => call('POST', 'sessions/' + session.id + '/checkpoints/' + turn.checkpoint + '/restore', {});
  await assert.rejects(restore(), error => error.status === 409 && /Stop the session's actions first/.test(error.message));
  await stop(session.id, 'dev');
  await finished(session.id, 'dev');
  await restore();   // with nothing running it goes ahead
  await run(session.id, 'dev');
  await run(session.id, 'wait');
  await assert.rejects(call('POST', 'sessions/' + session.id + '/git', { action: 'commit' }), error => error.status === 409 && /action/.test(error.message));
  await stop(session.id, 'wait'); await finished(session.id, 'wait');
  await call('POST', 'sessions/' + session.id + '/git', { action: 'commit' });   // a server does not block a commit
  await stop(session.id, 'dev');
});

test('the dashboard treats a running action as busy for bulk cleanup', POSIX, async t => {
  const { begin, run, stop, until, call, finished } = await setup(t);
  const session = await begin();
  await until(session.id, idle);
  await run(session.id, 'wait');
  await assert.rejects(call('POST', 'dashboard/cleanup', { target: 'sessions', ids: [session.id], confirm: true }), error => error.status === 409 && /action/.test(error.message));
  await stop(session.id, 'wait');
  await finished(session.id, 'wait');
});

test('in a sandbox an action runs in the container, and its port is published on loopback only when the network is on', POSIX, async t => {
  const fake = fakeDocker(t);
  const { begin, run, stop, until, call, project, state, printed, finished } = await setup(t, [serve(), act('test', 'Test', 'pass')]);
  await call('PATCH', 'projects/' + project.id, { sandbox: { ...AS_ROOT, engine: 'docker', image: 'node:22' } });
  const session = await begin();
  await until(session.id, idle);

  // Network off (the default): the port is set, nothing is published, and the page is told there is no link.
  await run(session.id, 'dev');
  await printed(session.id, 'dev', /listening on \d+/);
  let args = fake.runs().at(-1);
  assert.ok(!args.includes('--publish') && !args.includes('-p'), 'nothing is published with the network off');
  assert.equal(args[args.indexOf('--network') + 1], 'none');
  const port = (await state(session.id, 'dev')).port;
  assert.ok(args.includes('PORT=' + port) && args.includes('AGENTSUTRA_PORT=' + port));
  assert.equal((await state(session.id, 'dev')).reach, 'none');
  await stop(session.id, 'dev');
  await finished(session.id, 'dev');

  // Network on: the one port is published on the loopback address.
  await call('PATCH', 'projects/' + project.id, { sandbox: { ...AS_ROOT, engine: 'docker', image: 'node:22', network: 'on' } });
  await run(session.id, 'dev');
  await printed(session.id, 'dev', /listening on \d+/);
  args = fake.runs().at(-1);
  const now = await state(session.id, 'dev');
  assert.equal(now.reach, 'published');
  assert.deepEqual(args.flatMap((arg, i) => args[i - 1] === '--publish' ? [arg] : []), ['127.0.0.1:' + now.port + ':' + now.port]);
  assert.equal(args[args.indexOf('--network') + 1], 'bridge');
  assert.ok(args.includes('--cap-drop') && args.includes('no-new-privileges'), 'no sandbox default was weakened');
  const env = args.flatMap((arg, i) => args[i - 1] === '--env' ? [arg] : []);
  assert.deepEqual(env.filter(entry => !/^(PORT|AGENTSUTRA_PORT)=/.test(entry)), ['HOME=/tmp', 'TERM=dumb', 'LANG=C.UTF-8'], 'the container gets nothing else from this computer');
  await stop(session.id, 'dev');
  await finished(session.id, 'dev');

  // A plain action in the container gets no port, and the program is passed as it is, with no shell.
  await run(session.id, 'test');
  const done = await finished(session.id, 'test');
  assert.equal(done.status, 'passed');
  args = fake.runs().at(-1);
  assert.ok(!args.includes('--publish') && !args.some(arg => /^PORT=/.test(arg)));
  assert.deepEqual(args.slice(args.indexOf('node:22') + 1), [NODE, 'act.mjs', 'pass']);
  assert.ok(!args.includes('/bin/sh'));
});

test('engineArgs publishes a port on loopback only with the network on, and refuses an invalid port', () => {
  const base = { name: 'n', sessionId: 's', dataRoot: '/d', folders: { root: '/r', workdir: '/work' }, argv: ['x'], platform: 'linux', uid: 1, gid: 1 };
  const off = engineArgs({ ...base, config: { engine: 'docker', image: 'i', network: 'none', memoryMb: 64, cpus: 1, pidsLimit: 16 }, port: 4000 });
  assert.ok(!off.includes('--publish'));
  assert.ok(off.includes('PORT=4000'));
  const on = engineArgs({ ...base, config: { engine: 'docker', image: 'i', network: 'on', memoryMb: 64, cpus: 1, pidsLimit: 16 }, port: 4000 });
  assert.equal(on[on.indexOf('--publish') + 1], '127.0.0.1:4000:4000');
  assert.ok(on.indexOf('--publish') < on.indexOf('i'), 'before the image');
  for (const port of [0, 80, 1023, 65536, 1.5, '4000', NaN]) assert.throws(() => engineArgs({ ...base, config: { engine: 'docker', image: 'i', network: 'on', memoryMb: 64, cpus: 1, pidsLimit: 16 }, port }), /port/);
  assert.ok(!engineArgs({ ...base, config: { engine: 'docker', image: 'i', network: 'on', memoryMb: 64, cpus: 1, pidsLimit: 16 } }).includes('--publish'), 'without a port nothing changes');
});
