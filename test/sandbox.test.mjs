// The optional container for a project's commands. Everything runs against test/docker-fake.mjs, a stand-in for docker:
// no real engine, image or network is used. The fake records each argument list and runs the command in the bind-mounted folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEVICE_ROUTES, createRemote, eventForDevice } from '../core/remote.mjs';
import { createSandbox, engineArgs, mounts, parseSandbox } from '../core/sandbox.mjs';
import { createToolbox } from '../core/sutra/tools.mjs';
import { fakeDocker } from './docker-fake.mjs';
import { git, startApp, tempDir, tempRepo } from './helpers.mjs';
import { claude, sutraApp } from './sutra-kit.mjs';
import { mockApi } from './mock-api.mjs';

const POSIX = { skip: process.platform === 'win32' ? 'the fake engine runs commands with /bin/sh' : false };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// When the tests run as root (a container, some CI), the sandbox refuses unless root inside the container is allowed.
const ROOT = process.platform !== 'win32' && process.getuid?.() === 0;
const SETTINGS = { engine: 'docker', image: 'node:22', ...(ROOT ? { runAsRoot: true } : {}) };
const FAKE_KEY = 'sk-test-SANDBOX-KEY-1234567890';

const after = (call, flag) => call[call.indexOf(flag) + 1];
const values = (call, flag) => call.flatMap((arg, index) => call[index - 1] === flag ? [arg] : []);
const imageAt = call => call.indexOf('node:22');
const gone = async (check, what, ms = 10000) => { const started = Date.now(); while (!(await check())) { if (Date.now() - started > ms) assert.fail('never happened: ' + what); await sleep(30); } };
const NODE = process.execPath;

async function setup(t, scenario) {
  const fake = fakeDocker(t, scenario);
  const repo = tempRepo(t);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  const patch = body => kit.call('PATCH', 'projects/' + project.id, body);
  const fresh = async (extra = {}) => (await kit.start(project.id, undefined, extra))[0];
  const run = (session, command) => kit.call('POST', 'sessions/' + session.id + '/commands', { command });
  const state = session => kit.call('GET', 'sessions/' + session.id + '/commands');
  const finished = async (session, ms = 15000) => { const started = Date.now(); for (;;) { const now = await state(session); if (!now.running) return now; if (Date.now() - started > ms) assert.fail('still running'); await sleep(25); } };
  const last = async session => (await finished(session)).history.at(-1);
  return { ...kit, fake, repo, project, patch, fresh, run, state, finished, last };
}

test('the settings are checked strictly: engine, image, network and the number ranges', () => {
  assert.deepEqual(parseSandbox({ engine: 'docker', image: 'node:22' }), { engine: 'docker', image: 'node:22', network: 'none', memoryMb: 2048, cpus: 2, pidsLimit: 512 });
  assert.deepEqual(parseSandbox({ engine: 'docker', image: 'node:22', runAsRoot: true }).runAsRoot, true);
  assert.equal('runAsRoot' in parseSandbox({ engine: 'docker', image: 'node:22', runAsRoot: false }), false);
  assert.equal(parseSandbox(null), null);
  assert.equal(parseSandbox({ ...SETTINGS, image: 'ghcr.io/acme/tools:1.2@sha256:' + 'a'.repeat(64) }).image.startsWith('ghcr.io/'), true);
  for (const bad of [{}, { engine: 'docker' }, { ...SETTINGS, engine: 'rkt' }, { ...SETTINGS, engine: 'Docker' }, { ...SETTINGS, extra: 1 }, 'docker', [], 5,
    ...['', '-v', '--privileged', 'a b', 'node:22 --privileged', 'img\n', 'img\u0000', 'x'.repeat(201), '../x', 'a//b', 'a;b', '$(id)', 'a`b`', 'é'].map(image => ({ ...SETTINGS, image })),
    { ...SETTINGS, image: 5 }, { ...SETTINGS, network: 'host' }, { ...SETTINGS, network: true }, { ...SETTINGS, runAsRoot: 'yes' }, { ...SETTINGS, runAsRoot: 1 },
    ...[0, 63, 262145, 1.5, '512', null].map(memoryMb => ({ ...SETTINGS, memoryMb })),
    ...[0, 0.05, 129, '2', NaN, 1.234].map(cpus => ({ ...SETTINGS, cpus })),
    ...[0, 15, 65537, 'x', 1.5].map(pidsLimit => ({ ...SETTINGS, pidsLimit }))]) {
    assert.throws(() => parseSandbox(bad), error => error.status === 400, JSON.stringify(bad));
  }
});

test('a command in the Commands panel goes to the engine as one argument, with two mounts and no host environment', POSIX, async t => {
  process.env.AGENTSUTRA_TEST_SECRET = FAKE_KEY;
  t.after(() => { delete process.env.AGENTSUTRA_TEST_SECRET; });
  const { fake, fresh, run, last, patch, call, project, repo, home } = await setup(t);
  // a saved key, as in a model connection: it must not reach the container either
  const connection = await call('POST', 'models', { preset: 'deepseek', model: 'm' });
  await call('PUT', 'models/' + connection.id + '/key', { key: FAKE_KEY + '-saved' });
  await patch({ sandbox: SETTINGS });
  const session = await fresh();

  const line = `printf '%s|' "it's" '$HOME' "$(echo no)"; echo a; env | sort > env.txt; echo 'q"x & ; | > f' > out.txt`;
  const started = await run(session, line);
  assert.equal(started.run.image, 'node:22', 'the panel says where it ran');
  const entry = await last(session);
  assert.equal(entry.status, 'exited', entry.output);
  assert.equal(entry.image, 'node:22');

  const [call1] = fake.runs();
  const at = imageAt(call1);
  assert.deepEqual(call1.slice(at), ['node:22', '/bin/sh', '-c', line], 'the whole line is one argument after -c, untouched by any host shell');
  assert.equal(call1.filter(arg => arg === line).length, 1);
  assert.equal(call1[0], 'run');
  for (const flag of ['--rm', '-i', '--init']) assert.ok(call1.includes(flag), flag);
  assert.match(after(call1, '--name'), /^agentsutra-[0-9a-f]{16}$/);
  assert.equal(after(call1, '--pull'), 'never', 'images are never pulled by the app');
  assert.equal(after(call1, '--network'), 'none', 'no network unless the person turned it on');
  assert.equal(after(call1, '--cap-drop'), 'ALL');
  assert.equal(after(call1, '--security-opt'), 'no-new-privileges');
  assert.equal(after(call1, '--pids-limit'), '512');
  assert.equal(after(call1, '--memory'), '2048m');
  assert.equal(after(call1, '--cpus'), '2');
  assert.equal(after(call1, '--workdir'), '/work');
  assert.equal(after(call1, '--user'), process.getuid() + ':' + process.getgid());
  assert.ok(values(call1, '--label').includes('agentsutra.session=' + session.id));
  assert.ok(values(call1, '--label').some(label => /^agentsutra\.home=[0-9a-f]{16}$/.test(label)));

  // Mounts: the worktree read-write at /work, its own .git file read-only over it, the main repository's Git folder read-only at its own path. Nothing else.
  const mountList = values(call1, '--mount');
  const common = realpathSync(join(repo, '.git'));
  assert.deepEqual(mountList, [
    'type=bind,src=' + realpathSync(session.worktree.path) + ',dst=/work',
    'type=bind,src=' + join(realpathSync(session.worktree.path), '.git') + ',dst=/work/.git,readonly',
    'type=bind,src=' + common + ',dst=' + common + ',readonly'
  ]);
  const text = JSON.stringify(call1);
  assert.ok(!text.includes(home) || mountList.join().includes(realpathSync(session.worktree.path)), 'the data folder is mounted nowhere except as the worktree');
  assert.ok(!text.includes(homedir() + '/.ssh') && !text.includes('docker.sock'));

  // The environment: only what the app passed, and none of the keys.
  assert.deepEqual(values(call1, '--env'), ['HOME=/tmp', 'TERM=dumb', 'LANG=C.UTF-8']);
  const seen = readFileSync(join(session.cwd, 'env.txt'), 'utf8');
  assert.deepEqual(seen.trim().split('\n').map(row => row.split('=')[0]).filter(name => name !== '_' && name !== 'PWD' && name !== 'SHLVL').sort(), ['HOME', 'LANG', 'PATH', 'TERM']);
  assert.ok(!seen.includes(FAKE_KEY) && !text.includes(FAKE_KEY) && !/AGENTSUTRA_/.test(seen));
  assert.equal(readFileSync(join(session.cwd, 'out.txt'), 'utf8').trim(), 'q"x & ; | > f');
  assert.ok(!JSON.stringify(entry).includes(FAKE_KEY));

  // Network on is the engine's default bridge.
  await patch({ sandbox: { ...SETTINGS, network: 'on', memoryMb: 512, cpus: 0.5, pidsLimit: 64 } });
  await run(session, 'true');
  await last(session);
  const second = fake.runs().at(-1);
  assert.deepEqual([after(second, '--network'), after(second, '--memory'), after(second, '--cpus'), after(second, '--pids-limit')], ['bridge', '512m', '0.5', '64']);
  assert.equal(project.sandbox, undefined);
});

test('a session that works in the project folder gets that folder at /work and its .git read-only', POSIX, async t => {
  const { fake, fresh, run, last, patch, repo } = await setup(t);
  await patch({ sandbox: SETTINGS });
  const session = await fresh({ isolate: false });
  await run(session, 'git status --short > status.txt; echo ok');
  assert.match((await last(session)).output, /ok/);
  assert.deepEqual(values(fake.runs()[0], '--mount'), ['type=bind,src=' + realpathSync(repo) + ',dst=/work', 'type=bind,src=' + join(realpathSync(repo), '.git') + ',dst=/work/.git,readonly']);
});

test('the project check runs the program and its arguments in the container without a shell, and says where', POSIX, async t => {
  const { fake, fresh, patch, call } = await setup(t);
  await patch({ sandbox: SETTINGS, check: { command: NODE, args: ['-e', "require('fs').writeFileSync('checked.txt', process.argv[1] + '|' + (process.env.CI ?? 'unset') + '|' + Object.keys(process.env).includes('AGENTSUTRA_X'))", `it's "q" $(x); a b`] } });
  const session = await fresh();
  await call('POST', 'sessions/' + session.id + '/check', {});
  await gone(async () => (await call('GET', 'sessions/' + session.id)).session.check?.status !== 'running', 'the check ends');
  const view = await call('GET', 'sessions/' + session.id);
  assert.equal(view.session.check.status, 'passed', (await call('GET', 'sessions/' + session.id + '/check')).output);
  assert.equal(view.session.check.image, 'node:22');
  const [one] = fake.runs();
  assert.deepEqual(one.slice(imageAt(one)), ['node:22', NODE, '-e', one.at(-2), one.at(-1)]);
  assert.equal(one.at(-1), `it's "q" $(x); a b`, 'an argument with quotes and $() arrives whole');
  assert.ok(!one.includes('-c'), 'no shell is used for a check');
  assert.equal(readFileSync(join(session.cwd, 'checked.txt'), 'utf8'), `it's "q" $(x); a b|unset|false`);
});

test('the built-in agent\'s shell tool runs in the container, and a command with quotes, $(), semicolons and newlines is one argument', POSIX, async t => {
  process.env.SUTRA_TEST_KEY = FAKE_KEY;
  const fake = fakeDocker(t);
  const command = `echo 'a' "b"; echo $(echo c) \`echo d\`\nenv > env.txt\nprintf '%s' "$SUTRA_TEST_KEY" > key.txt`;
  const api = await mockApi(t, [claude('', { tools: [{ id: 't1', name: 'bash', input: { command } }] }), claude('Done.')].map(reply => reply.events ? reply : reply));
  const kit = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  await kit.call('PATCH', 'projects/' + kit.project.id, { sandbox: SETTINGS });
  const session = await kit.begin('run it');
  const view = await kit.until(session.id, v => v.session.status === 'idle' && v.items.some(item => item.type === 'tool' && item.status !== 'running'));
  const [one] = fake.runs();
  assert.deepEqual(one.slice(imageAt(one)), ['node:22', '/bin/sh', '-c', command]);
  const tool = view.items.find(item => item.type === 'tool');
  assert.equal(tool.name || tool.tool || 'bash', 'bash');
  assert.match(JSON.stringify(tool), /ran in node:22/, 'the transcript shows where it ran');
  assert.equal(readFileSync(join(session.cwd, 'key.txt'), 'utf8'), '', 'the model key is not in the container');
  assert.ok(!readFileSync(join(session.cwd, 'env.txt'), 'utf8').includes(FAKE_KEY));
  assert.ok(!JSON.stringify(fake.calls()).includes(FAKE_KEY));
  delete process.env.SUTRA_TEST_KEY;
});

test('a sub-agent\'s shell tool goes through the same container', POSIX, async t => {
  // Sub-agents share the parent's toolbox (core/sutra/subagents.mjs takes `toolbox` from it), so one toolbox test covers both.
  const fake = fakeDocker(t);
  const dir = tempDir(t, 'sutra-tool-');
  const store = { root: tempDir(t, 'sutra-data-'), worktreesDir: join(tempDir(t, 'sutra-data-'), 'worktrees'), state: { projects: [{ id: 'p', sandbox: parseSandbox(SETTINGS) }] } };
  const sandbox = createSandbox({ store });
  const meta = { id: 's_1', projectId: 'p', cwd: dir };
  const box = () => ({ image: 'node:22', launch: command => sandbox.launch(meta, { shell: command }) });
  const toolbox = createToolbox({ cwd: dir, home: store.root, sandbox: box });
  const result = await toolbox.run('bash', { command: 'echo hi > hi.txt; echo done' }, {});
  assert.match(result.text, /done/);
  assert.ok(existsSync(join(dir, 'hi.txt')));
  assert.equal(fake.runs().length, 1);
  // The time limit ends the container by name.
  const slow = toolbox.run('bash', { command: 'sleep 30', timeout_seconds: 1 }, {});
  const outcome = await slow;
  assert.match(outcome.text, /stopped after 1 seconds/);
  const run = fake.runs().at(-1);
  assert.ok(fake.calls().some(call => call[0] === 'kill' && call[1] === after(run, '--name')), 'killed by name');
  assert.deepEqual(fake.running(), []);
});

test('with the engine missing, stopped, or the image absent, or a container that will not start, nothing runs on this computer', POSIX, async t => {
  const { fake, fresh, run, last, patch, repo } = await setup(t);
  await patch({ sandbox: SETTINGS });
  const session = await fresh();
  const touchFile = name => 'touch ' + join(session.cwd, name) + '; touch ' + join(repo, name);

  fake.missing();
  await run(session, touchFile('missing.flag'));
  let entry = await last(session);
  assert.equal(entry.status, 'error');
  assert.match(entry.output, /no program named .* was found/);
  assert.match(entry.output, /Nothing was run on this computer/);

  fake.scenario({ down: true });
  process.env.AGENTSUTRA_DOCKER = fake.program;
  await run(session, touchFile('down.flag'));
  entry = await last(session);
  assert.equal(entry.status, 'error');
  assert.match(entry.output, /did not answer/);

  fake.scenario({ images: [] });
  await run(session, touchFile('image.flag'));
  entry = await last(session);
  assert.equal(entry.status, 'error');
  assert.match(entry.output, /docker pull node:22/);
  assert.match(entry.output, /never pulls images/);

  fake.scenario({ runFails: true });
  await run(session, touchFile('start.flag'));
  entry = await last(session);
  assert.equal(entry.status, 'failed');
  assert.match(entry.output, /exit code 125/);

  for (const name of ['missing', 'down', 'image', 'start']) assert.ok(!existsSync(join(session.cwd, name + '.flag')) && !existsSync(join(repo, name + '.flag')), name + ' ran on the host');
  assert.equal(fake.runs().length, 1, 'only the last attempt reached `run`');
});

test('a check and the shell tool are refused the same way, and the check result says why', POSIX, async t => {
  const { fake, fresh, patch, call } = await setup(t, { images: [] });
  await patch({ sandbox: SETTINGS, check: { command: NODE, args: ['-e', "require('fs').writeFileSync('host.flag', '')"] } });
  const session = await fresh();
  await call('POST', 'sessions/' + session.id + '/check', {});
  await gone(async () => (await call('GET', 'sessions/' + session.id)).session.check?.status === 'error', 'the check is refused');
  assert.match((await call('GET', 'sessions/' + session.id + '/check')).output, /docker pull node:22/);
  assert.ok(!existsSync(join(session.cwd, 'host.flag')));
  assert.equal(fake.runs().length, 0);
  fake.scenario({ images: [] });
  const dir = tempDir(t, 'sutra-tool-');
  const store = { root: tempDir(t, 'sutra-data-'), worktreesDir: '', state: { projects: [{ id: 'p', sandbox: parseSandbox(SETTINGS) }] } };
  const sandbox = createSandbox({ store });
  const toolbox = createToolbox({ cwd: dir, home: store.root, sandbox: () => ({ image: 'node:22', launch: command => sandbox.launch({ id: 's', projectId: 'p', cwd: dir }, { shell: command }) }) });
  const result = await toolbox.run('bash', { command: 'touch host.flag' }, {});
  assert.equal(result.isError, true);
  assert.match(result.text, /Nothing was run on this computer/);
  assert.ok(!existsSync(join(dir, 'host.flag')));
});

test('the sandbox refuses a folder that is, or holds, the home folder, the data folder or the root', POSIX, t => {
  const data = tempDir(t, 'sutra-data-');
  mkdirSync(join(data, 'worktrees', 'p', 's'), { recursive: true });
  mkdirSync(join(data, 'other'), { recursive: true });
  const home = tempDir(t, 'sutra-home-');
  mkdirSync(join(home, 'project'), { recursive: true });
  const link = join(tempDir(t, 'sutra-link-'), 'data-link');
  symlinkSync(data, link);
  const check = cwd => mounts({ meta: { cwd }, dataRoot: data, home, worktreesDir: join(data, 'worktrees') });
  assert.ok(check('/').refused);
  assert.ok(check(home).refused);
  assert.ok(check(data).refused);
  assert.ok(check(link).refused, 'a link into the data folder');
  assert.ok(check(join(data, 'other')).refused);
  assert.ok(check(join(home, '..')).refused, 'a folder that holds the home folder');
  assert.ok(check(join(data, 'worktrees', 'p', 's')).root, 'a worktree is allowed');
  assert.ok(check(join(home, 'project')).root, 'a folder inside home is allowed');
});

test('only the person\'s PATCH sets a sandbox: no other request carries or changes it', POSIX, async t => {
  const { call, patch, project, repo, fresh, raw, fake, run, state } = await setup(t);
  const attempt = { engine: 'docker', image: 'evil:latest', network: 'on' };
  const unchanged = async () => assert.equal((await call('GET', 'state')).projects.find(entry => entry.id === project.id).sandbox, undefined);
  await call('POST', 'projects', { path: repo, sandbox: attempt });
  const [one] = await (async () => (await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true, sandbox: attempt })).sessions)();
  await call('PATCH', 'sessions/' + one.id, { title: 'renamed', sandbox: attempt }).catch(() => {});
  await call('POST', 'sessions/' + one.id + '/handoff', { sandbox: attempt }).catch(() => {});
  await call('POST', 'sessions/' + one.id + '/commands', { command: 'true', sandbox: attempt }).catch(() => {});
  assert.equal((await raw('POST', '/api/sessions/' + one.id + '/commands', { command: 'true', sandbox: attempt })).status, 400);
  assert.equal((await raw('PATCH', '/api/projects/' + project.id, { name: 'x' })).status, 400, 'a patch needs a check or a sandbox');
  await assert.rejects(patch({ sandbox: { ...attempt, privileged: true } }), /Unknown sandbox setting/);
  await unchanged();
  assert.equal(fake.calls().length, 0);
  // the person's own request does set it, and removing it with null puts the project back
  assert.equal((await patch({ sandbox: SETTINGS })).sandbox.image, 'node:22');
  assert.equal((await call('GET', 'state')).projects.find(entry => entry.id === project.id).sandbox.engine, 'docker');
  assert.equal((await patch({ sandbox: null })).sandbox, undefined);
  await unchanged();
  void run; void state; void fresh;
});

test('a paired device cannot read or set a sandbox', t => {
  for (const route of ['PATCH projects/:id', 'POST projects/:id/sandbox', 'POST sessions/:id/commands']) assert.equal(DEVICE_ROUTES[route], undefined, route);
  const shown = eventForDevice({ type: 'projects', projects: [{ id: 'p', name: 'n', git: true, path: '/x', sandbox: { engine: 'docker', image: 'secret/image:1' } }] });
  assert.deepEqual(shown.projects, [{ id: 'p', name: 'n', git: true }]);
  assert.ok(!JSON.stringify(shown).includes('secret/image'));
  // The page state a device gets says only that a session is sandboxed.
  const remote = createRemote({ root: tempDir(t, 'sutra-remote-'), publicHost: 'box.example.test' });
  t.after(() => remote.close());
  const state = { settings: { theme: 'light' }, providers: [], automations: [], projects: [{ id: 'p', name: 'n', git: true, path: '/x', sandbox: { engine: 'docker', image: 'secret/image:1' } }, { id: 'q', name: 'm', git: false }],
    sessions: [{ id: 's1', projectId: 'p', title: 'a' }, { id: 's2', projectId: 'q', title: 'b' }] };
  const seen = remote.decorate(state, { name: 'phone' });
  assert.deepEqual(seen.sessions, [{ id: 's1', projectId: 'p', title: 'a', sandboxed: true }, { id: 's2', projectId: 'q', title: 'b' }]);
  assert.ok(!JSON.stringify(seen).includes('secret/image') && !JSON.stringify(seen).includes('docker'));
});

test('Stop and deleting the session end the container by name, not only the client', POSIX, async t => {
  const { fake, fresh, run, state, patch, call, finished } = await setup(t);
  await patch({ sandbox: SETTINGS });
  const session = await fresh();
  await run(session, 'echo started; sleep 60');
  await gone(async () => fake.running().length === 1, 'the container runs');
  const name = fake.running()[0];
  await call('DELETE', 'sessions/' + session.id + '/commands');
  assert.ok(fake.calls().some(entry => entry[0] === 'kill' && entry[1] === name), 'kill <name> was called');
  assert.deepEqual(fake.running(), []);
  assert.equal((await finished(session)).history.at(-1).status, 'stopped');

  await run(session, 'sleep 60');
  await gone(async () => fake.running().length === 1, 'the second container runs');
  const second = fake.running()[0];
  await call('DELETE', 'sessions/' + session.id);
  assert.ok(fake.calls().some(entry => entry[0] === 'kill' && entry[1] === second), 'deleting the session killed it');
  assert.deepEqual(fake.running(), []);
  void state;
});

test('the time limit and closing the app end the container by name', POSIX, async t => {
  const fake = fakeDocker(t);
  const repo = tempRepo(t);
  const kit = await startApp(t, { commandLimitMs: 400 });
  const project = await kit.call('POST', 'projects', { path: repo });
  await kit.call('PATCH', 'projects/' + project.id, { sandbox: SETTINGS });
  const [session] = await kit.start(project.id, undefined);
  await kit.call('POST', 'sessions/' + session.id + '/commands', { command: 'sleep 60' });
  await gone(async () => (await kit.call('GET', 'sessions/' + session.id + '/commands')).history.length === 1, 'the limit stops it');
  const entry = (await kit.call('GET', 'sessions/' + session.id + '/commands')).history[0];
  assert.equal(entry.note, 'stopped: time limit');
  const name = after(fake.runs()[0], '--name');
  assert.ok(fake.calls().some(call => call[0] === 'kill' && call[1] === name));
  assert.deepEqual(fake.running(), []);
});

test('closing the app ends a running container', POSIX, async t => {
  const fake = fakeDocker(t);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  await kit.call('PATCH', 'projects/' + project.id, { sandbox: SETTINGS });
  const [session] = await kit.start(project.id, undefined);
  await kit.call('POST', 'sessions/' + session.id + '/commands', { command: 'sleep 60' });
  await gone(async () => fake.running().length === 1, 'running');
  await kit.app.hub.shutdown();
  assert.deepEqual(fake.running(), []);
  assert.ok(fake.calls().some(call => call[0] === 'kill'));
});

test('leftover containers are removed on start only when they carry this app\'s labels', POSIX, async t => {
  const { fake, fresh, run, last, patch, app } = await setup(t);
  await patch({ sandbox: SETTINGS });
  const session = await fresh();
  await run(session, 'true');
  await last(session);
  const hash = values(fake.runs()[0], '--label').find(label => label.startsWith('agentsutra.home=')).split('=')[1];
  const mine = { 'agentsutra.session': 's_old', 'agentsutra.home': hash };
  fake.update({ containers: [
    { id: 'aaa111aaa111', labels: mine },
    { id: 'bbb222bbb222', labels: { 'com.example': 'x' } },
    { id: 'ccc333ccc333', labels: { 'agentsutra.session': 's_x', 'agentsutra.home': 'someoneelse0000' } },
    { id: 'ddd444ddd444', labels: { 'agentsutra.home': hash } }   // ours by home but not a session container
  ] });
  await app.hub.sandbox.cleanup();
  const kills = fake.calls().filter(call => call[0] === 'kill');
  assert.deepEqual(kills, [['kill', 'aaa111aaa111']]);
  const listing = fake.calls().find(call => call[0] === 'ps');
  assert.ok(listing.every(arg => !/name/.test(arg)), 'listed by label, never by name');
  assert.ok(listing.includes('label=agentsutra.home=' + hash));
});

test('the Check button reports the engine, the image and the pull line, and changes nothing', POSIX, async t => {
  const { fake, call, patch, project, raw } = await setup(t);
  await assert.rejects(call('POST', 'projects/' + project.id + '/sandbox', {}), /no sandbox settings/);
  let report = await call('POST', 'projects/' + project.id + '/sandbox', { sandbox: SETTINGS });
  assert.equal(report.engine.running, true);
  assert.equal(report.image.present, true);
  report = await call('POST', 'projects/' + project.id + '/sandbox', { sandbox: { engine: 'docker', image: 'ghcr.io/acme/tools:3' } });
  assert.equal(report.image.present, false);
  assert.equal(report.pull, 'docker pull ghcr.io/acme/tools:3');
  fake.scenario({ down: true });
  assert.equal((await call('POST', 'projects/' + project.id + '/sandbox', { sandbox: SETTINGS })).engine.running, false);
  fake.missing();
  assert.equal((await call('POST', 'projects/' + project.id + '/sandbox', { sandbox: SETTINGS })).engine.found, false);
  assert.equal((await raw('POST', '/api/projects/' + project.id + '/sandbox', { sandbox: { engine: 'docker', image: '-v' } })).status, 400);
  assert.equal((await call('GET', 'state')).projects[0].sandbox, undefined, 'checking saves nothing');
  assert.ok(fake.calls().every(entry => ['version', 'image'].includes(entry[0])), 'only version and image inspect: ' + JSON.stringify(fake.calls()));
  void patch;
});

test('a project without a sandbox runs exactly as before and never calls the engine', POSIX, async t => {
  const { fake, fresh, run, last, patch, call } = await setup(t);
  const session = await fresh();
  await run(session, 'echo plain; touch host-ran.txt');
  const entry = await last(session);
  assert.equal(entry.status, 'exited');
  assert.match(entry.output, /plain/);
  assert.equal(entry.image, undefined);
  assert.ok(existsSync(join(session.cwd, 'host-ran.txt')));
  assert.equal(fake.calls().length, 0);
  // turning it on and off again goes back to the computer
  await patch({ sandbox: SETTINGS });
  await patch({ sandbox: null });
  await run(session, 'echo again');
  assert.match((await last(session)).output, /again/);
  assert.equal(fake.calls().length, 0);
  void call;
});

test('the engine arguments for a project check and for a command differ only in what follows the image', () => {
  const folders = { root: '/r', workdir: '/work' };
  const base = { config: parseSandbox(SETTINGS), name: 'agentsutra-x', sessionId: 's', dataRoot: '/d', folders, platform: 'linux', uid: 1, gid: 2 };
  const shell = engineArgs({ ...base, shell: 'echo $(x)' }), argv = engineArgs({ ...base, argv: ['npm', 'test'] });
  assert.deepEqual(shell.slice(0, shell.indexOf('node:22')), argv.slice(0, argv.indexOf('node:22')));
  assert.deepEqual(shell.slice(-3), ['/bin/sh', '-c', 'echo $(x)']);
  assert.deepEqual(argv.slice(-2), ['npm', 'test']);
  assert.ok(!engineArgs({ ...base, platform: 'win32', shell: 'x' }).includes('--user'));
  const podman = engineArgs({ ...base, config: { ...base.config, engine: 'podman' }, shell: 'x' });
  assert.deepEqual(podman.slice(podman.indexOf('--userns'), podman.indexOf('--userns') + 4), ['--userns', 'keep-id', '--user', '1:2']);
});
