// Review findings for the setup command and the project's actions: what an agent's changes can make setup run, which environment
// these programs get, what a paired device is sent, what happens to an action removed while it runs, setup that still waits for
// an answer after Stop or a restart, what Stop ends, which program a name stands for, and the guards that had no test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActions } from '../core/actions.mjs';
import { bucketOf } from '../core/dashboard.mjs';
import { cleanEnv } from '../core/proc.mjs';
import { DEVICE_ROUTES, replyForDevice } from '../core/remote.mjs';
import { createSecrets } from '../core/secrets.mjs';
import { engineArgs } from '../core/sandbox.mjs';
import { fakeDocker } from './docker-fake.mjs';
import { cleanup, git, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

const { startServer } = await import('../core/server.mjs');
const POSIX = { skip: process.platform === 'win32' ? 'uses process groups, PATH rules of macOS and Linux and the fake container engine' : false };
const NODE = process.execPath;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'sk-test-saved-key-90909';
const ENV_KEY = 'sk-env-default-key-80808';
const CONN_KEY = 'sk-env-connection-key-70707';

// One program for setup, check and actions. The first argument picks what it does. It writes its environment to a file
// (a printed environment would be scrubbed of keys by the output filter and prove nothing).
const PROGRAM = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
const [mode = 'pass', extra] = process.argv.slice(2);
writeFileSync('env-' + mode + '.json', JSON.stringify(process.env));
appendFileSync('ran.txt', mode + '\\n');
if (mode === 'wait') { console.log('waiting'); setInterval(() => {}, 1000); }
if (mode === 'fail') { console.error('install failed'); process.exit(3); }
if (mode === 'secret') { console.log('the key is ' + (extra || '') + ' end'); setInterval(() => {}, 1000); }
if (mode === 'escape') { console.log('\\x1b[31mred\\x1b[0m and \\x1b]0;title\\x07plain'); setInterval(() => {}, 1000); }
if (mode === 'serve' || mode === 'detached') {
  const code = 'require("http").createServer((q, r) => r.end("x")).listen(Number(process.env.PORT), "127.0.0.1")';
  if (mode === 'detached') {
    const inner = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', env: process.env });
    inner.unref();
    writeFileSync('inner.pid', String(inner.pid));
    console.log('detached ' + inner.pid);
    setInterval(() => {}, 1000);
  } else {
    createServer((q, r) => r.end('x')).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening on ' + process.env.PORT));
  }
}
`;

function fixtureRepo(t) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'prog.mjs'), PROGRAM);
  writeFileSync(join(repo, '.gitignore'), 'ran.txt\nenv-*.json\ninner.pid\nran-from-repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');
  return repo;
}
const prog = (mode, extra) => ({ command: NODE, args: ['prog.mjs', mode, ...(extra ? [extra] : [])], timeoutSeconds: 60 });
const act = (id, name, mode, more = {}) => ({ id, name, ...prog(mode), longRunning: false, ...more });
const serve = (id = 'dev', mode = 'serve') => ({ id, name: 'Dev server', command: NODE, args: ['prog.mjs', mode], timeoutSeconds: null, longRunning: true });
const envOf = (dir, mode) => JSON.parse(readFileSync(join(dir, 'env-' + mode + '.json'), 'utf8'));
const poll = async (check, what, ms = 15000) => {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > ms) assert.fail('Timed out waiting for ' + what);
    await pause(30);
  }
};
const listening = port => new Promise(resolve => {
  const probe = connect({ port, host: '127.0.0.1' });
  probe.once('connect', () => { probe.destroy(); resolve(true); });
  probe.once('error', () => resolve(false));
});
function setEnv(t, values) {
  const before = {};
  for (const [name, value] of Object.entries(values)) { before[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  t.after(() => { for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
}

async function kit(t, { setup, actions, check, options } = {}) {
  const repo = fixtureRepo(t);
  const env = await startApp(t, options);
  const project = await env.call('POST', 'projects', { path: repo });
  const patch = { ...(setup ? { setup } : {}), ...(actions ? { actions } : {}), ...(check ? { check } : {}) };
  if (Object.keys(patch).length) await env.call('PATCH', 'projects/' + project.id, patch);
  const begin = async (extra = {}) => (await env.start(project.id, undefined, { mode: 'auto-edit', ...extra }))[0];
  const run = (id, action) => env.call('POST', 'sessions/' + id + '/actions/' + action, {});
  const stop = (id, action) => env.call('DELETE', 'sessions/' + id + '/actions/' + action, {});
  const list = id => env.call('GET', 'sessions/' + id + '/actions').then(data => data.actions);
  const state = async (id, action) => (await list(id)).find(entry => entry.id === action);
  const finished = (id, action) => poll(async () => { const now = await state(id, action); return now && now.status !== 'running' && now.status !== 'idle' ? now : null; }, 'the action to end');
  const output = async (id, action) => (await env.call('GET', 'sessions/' + id + '/actions/' + action)).output;
  const printed = (id, action, pattern) => poll(async () => pattern.test(await output(id, action)), 'output ' + pattern);
  return { ...env, repo, project, begin, run, stop, list, state, finished, output, printed };
}

// ---- 1. setup does not run what another agent wrote ---------------------------------------------------------------------------
const agentFile = fileURLToPath(new URL('./team-agent.mjs', import.meta.url));
async function teamKit(t) {
  const base = await kit(t, { setup: prog('pass') });
  await base.call('PUT', 'settings', { customAgents: [{ id: 'scripted', label: 'Scripted lead', command: NODE, args: [agentFile] }] });
  const dir = tempDir(t, 'sutra-team-');
  const begin = async steps => {
    const out = join(dir, 'report.json');
    const goal = 'Build the thing.\nSCRIPT:' + JSON.stringify({ out, steps: [...steps, { hold: true }] });
    const created = await base.call('POST', 'teams', { projectId: base.project.id, lead: { provider: 'scripted' }, goal, mode: 'full', agents: ['demo', 'scripted'] });
    await poll(() => existsSync(out), 'the lead\'s report', 30000);
    return { ...created, report: JSON.parse(readFileSync(out, 'utf8')), release: () => writeFileSync(out + '.release', '') };
  };
  return { ...base, begin };
}

test('a team worker started after another is not set up by itself: the person is asked, and the lead sees needs_person', async t => {
  const k = await teamKit(t);
  const { team, report, release } = await k.begin([
    { tool: 'start_worker', args: { title: 'First', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] },
    { tool: 'start_worker', args: { title: 'Second', prompt: 'Add another line.', agent: 'demo', after: ['$a'] }, as: 'b' },
    { tool: 'start_worker', args: { title: 'Alone', prompt: 'Add a line.', agent: 'demo' }, as: 'c' },
    { until: ['$c'], states: ['finished'] },
    { tool: 'list_workers' }
  ]);
  cleanup(t, release);
  const [a, , b, c, , list] = report.results;
  assert.ok(a.ok && b.ok && c.ok, JSON.stringify([a, b, c]));
  const workers = await poll(async () => { const view = await k.call('GET', 'teams/' + team.id); return view.workers.find(w => w.id === b.value.id).state === 'needs_person' ? view.workers : null; }, 'the held worker');
  const held = workers.find(w => w.id === b.value.id);
  assert.match(held.note, /contains changes made by another agent; setup would run them/);
  assert.match(held.pending[0], /changes made by another agent/);
  assert.equal(list.value.workers.find(w => w.id === b.value.id).state, 'needs_person', 'the lead is told the same');

  const sessions = (await k.call('GET', 'state')).sessions.filter(s => s.teamId === team.id);
  const second = sessions.find(s => s.workerId === b.value.id), first = sessions.find(s => s.workerId === a.value.id), alone = sessions.find(s => s.workerId === c.value.id);
  assert.deepEqual([second.status, second.setup.status], ['waiting', 'held']);
  assert.ok(!existsSync(join(second.cwd, 'ran.txt')), 'setup did not run in the worktree that holds another agent\'s changes');
  assert.ok(existsSync(join(first.cwd, 'ran.txt')) && existsSync(join(alone.cwd, 'ran.txt')), 'a worker started without after is set up by itself');
  // The first message waits, and nothing the lead can do answers the question.
  const view = await k.call('GET', 'sessions/' + second.id);
  assert.equal(view.items.find(item => item.type === 'user')?.heldFor, 'setup');
  await assert.rejects(k.call('POST', 'sessions/' + second.id + '/actions/none', {}), error => error.status === 409 || error.status === 404);
  // The person answers: Run setup runs it on the files as they are.
  await k.call('POST', 'sessions/' + second.id + '/setup', { action: 'retry' });
  await k.until(second.id, v => v.session.setup?.status === 'passed' && idle(v));
  assert.ok(existsSync(join(second.cwd, 'ran.txt')));
});

test('a hand-off the person clicks still sets up by itself, and the screens say what setup runs', () => {
  const dialog = readFileSync(join(root, 'web/views/candidate.mjs'), 'utf8');
  assert.match(dialog, /runs whatever those changes add/, 'the hand-off confirmation');
  assert.match(dialog, /as trusted as the repository\\'s content at that moment/, 'the setup dialog, next to "An agent cannot change it."');
  assert.match(readFileSync(join(root, 'docs/setup.md'), 'utf8'), /as trusted as the repository's content at that moment/);
});

// ---- 2. the environment of setup, actions, the check and the Commands panel -------------------------------------------------
test('setup, actions, the check and the Commands panel get the environment without the app\'s keys and token', POSIX, async t => {
  setEnv(t, { ANTHROPIC_API_KEY: ENV_KEY, CONN_VAR_KEY: CONN_KEY, WRAPPED_VALUE: 'prefix-' + KEY + '-suffix', KEEP_ME: 'harmless', AGENTSUTRA_MODEL_KEY: 'x'.repeat(8) });
  const k = await kit(t, { setup: prog('pass'), actions: [act('test', 'Test', 'pass'), serve()], check: { command: NODE, args: ['prog.mjs', 'check'], auto: false, timeoutSeconds: 60 } });
  createSecrets(k.home).set('conn1', KEY);
  k.app.store.state.settings.models = [{ id: 'm1', keyVar: 'CONN_VAR_KEY' }];
  setEnv(t, { WITH_TOKEN: 'http://x/?t=' + k.app.token });
  const session = await k.begin();
  await k.until(session.id, idle);
  await k.run(session.id, 'test');
  await k.finished(session.id, 'test');
  await k.run(session.id, 'dev');
  await poll(async () => existsSync(join(session.cwd, 'env-serve.json')), 'the server');
  await k.call('POST', 'sessions/' + session.id + '/check', {});
  await poll(async () => existsSync(join(session.cwd, 'env-check.json')), 'the check');
  await k.call('POST', 'sessions/' + session.id + '/commands', { command: NODE + ' prog.mjs commands' });
  await poll(async () => existsSync(join(session.cwd, 'env-commands.json')), 'the command');
  const seen = { setup: envOf(session.cwd, 'pass'), action: envOf(session.cwd, 'pass'), server: envOf(session.cwd, 'serve'), check: envOf(session.cwd, 'check'), commands: envOf(session.cwd, 'commands') };
  for (const [what, env] of Object.entries(seen)) {
    const text = JSON.stringify(env);
    for (const secret of [KEY, ENV_KEY, CONN_KEY, k.app.token, 'x'.repeat(8)]) assert.ok(!text.includes(secret), what + ' was given ' + secret.slice(0, 10) + '…');
    assert.equal(env.KEEP_ME, 'harmless', what + ' keeps the person\'s other variables');
  }
  assert.ok(/^\d+$/.test(seen.server.PORT) && seen.server.PORT === seen.server.AGENTSUTRA_PORT, 'an action that keeps running still gets its port');
  assert.equal(seen.action.PORT, undefined);
  await k.stop(session.id, 'dev');
});

test('cleanEnv drops the app\'s own names and any variable holding a hidden value, and adds what the app gives afterwards', t => {
  setEnv(t, { AGENTSUTRA_TOKEN: 'a-launch-token', AGENTSUTRA_TEAM_KEY: 'a-team-capability', SUTRA_KEY_X: 'abcd', HOLDS: 'x-hidden-value-x', NODE_OPTIONS: '--inspect' });
  const env = cleanEnv({ PORT: '5000', TERM: 'dumb' }, ['hidden-value', 'ab']);
  assert.deepEqual(['AGENTSUTRA_TOKEN', 'AGENTSUTRA_TEAM_KEY', 'SUTRA_KEY_X', 'HOLDS', 'NODE_OPTIONS'].filter(name => name in env), []);
  assert.deepEqual([env.PORT, env.TERM], ['5000', 'dumb']);
});

// ---- 3. a paired device is sent no action state, in any reply ---------------------------------------------------------------
const PUBLIC = 'sutra.example.ts.net';
const ORIGIN = 'https://' + PUBLIC;
function send(app, path, { method = 'GET', host, origin, cookie, body } = {}) {
  const port = host && !/^127\./.test(host) && app.tunnelPort ? app.tunnelPort : app.port;
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers = { ...(host ? { host } : {}), ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) };
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('every route a device may use, and the event stream, leave out commands, arguments, output, ports and action names and ids', POSIX, async t => {
  const repo = fixtureRepo(t);
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: PUBLIC }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const api = async (method, path, body) => { const r = await send(app, '/api/' + path, { method, body, ...owner }); return { ...r, json: r.text ? JSON.parse(r.text) : null }; };
  const SECRETS = ['Zebra deploy', 'zebra-id', 'ZEBRA-ARG', 'prog.mjs', 'setup-arg-secret', 'ZEBRA-OUTPUT'];
  const project = (await api('POST', 'projects', { path: repo })).json;
  await api('PATCH', 'projects/' + project.id, {
    actions: [{ id: 'zebra-id', name: 'Zebra deploy', command: NODE, args: ['prog.mjs', 'serve', 'ZEBRA-ARG'], timeoutSeconds: null, longRunning: true }],
    setup: { command: NODE, args: ['prog.mjs', 'pass', 'setup-arg-secret'], timeoutSeconds: 60 }
  });
  // A session without a worktree (its meta has no .worktree) and one with a worktree, each with a running server.
  const plain = (await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: false })).json.sessions[0];
  const boxed = (await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true })).json.sessions[0];
  for (const session of [plain, boxed]) {
    await poll(async () => (await api('GET', 'sessions/' + session.id)).json.session.status === 'idle', 'an idle session');
    assert.equal((await api('POST', 'sessions/' + session.id + '/actions/zebra-id', {})).status, 202);
  }
  const port = (await api('GET', 'sessions/' + plain.id)).json.session.actions['zebra-id'].port;
  assert.ok(port, 'the owner is told the port');

  const code = (await api('POST', 'devices/pairing', {})).json.code;
  const token = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ code, name: 'phone' });
    const req = httpRequest({ host: '127.0.0.1', port: app.tunnelPort, path: '/pair/claim', method: 'POST', headers: { host: PUBLIC, origin: ORIGIN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
      response.resume();
      response.on('end', () => resolve(/agentsutra_device=([^;]+)/.exec(response.headers['set-cookie']?.[0] || '')?.[1]));
    });
    req.on('error', reject); req.end(body);
  });
  assert.ok(token, 'a device token');
  const asDevice = (path, options = {}) => send(app, path, { host: PUBLIC, cookie: 'agentsutra_device=' + token, origin: options.method && options.method !== 'GET' ? ORIGIN : undefined, ...options });

  // The event stream, read for the whole test.
  const events = [];
  const stream = httpRequest({ host: '127.0.0.1', port: app.tunnelPort, path: '/api/events', headers: { host: PUBLIC, cookie: 'agentsutra_device=' + token } }, response => { response.setEncoding('utf8'); response.on('data', chunk => events.push(chunk)); });
  stream.on('error', () => {});
  stream.end();
  cleanup(t, () => stream.destroy());

  const replies = {};
  const note = async (route, path, options) => { const reply = await asDevice(path, options); replies[route] = reply.text; return reply; };
  for (const session of [plain, boxed]) {
    const s = '/api/sessions/' + session.id;
    await note('GET state', '/api/state');
    await note('GET sessions/:id', s);
    await note('GET sessions/:id/diff', s + '/diff');
    await note('PATCH sessions/:id', s, { method: 'PATCH', body: { unread: false } });
    assert.equal((await note('POST sessions/:id/messages', s + '/messages', { method: 'POST', body: { text: 'hello from the phone' } })).status, 202);
    await poll(async () => (await api('GET', 'sessions/' + session.id)).json.session.status !== 'running', 'the turn');
    await note('POST sessions/:id/interrupt', s + '/interrupt', { method: 'POST', body: {} });
    await note('POST sessions/:id/permissions/:id', s + '/permissions/p_none', { method: 'POST', body: { decision: 'allow' } });
    await note('GET sessions/:id/attachments/:id', s + '/attachments/a_none');
    await note('GET push', '/api/push');
    await note('POST push', '/api/push', { method: 'POST', body: {} });
    await note('PUT push', '/api/push', { method: 'PUT', body: { endpoint: 'https://example.invalid/refused' } });
    await note('DELETE push', '/api/push', { method: 'DELETE' });
    for (const [route, text] of Object.entries(replies)) {
      for (const secret of SECRETS) assert.ok(!text.includes(secret), route + ' showed ' + secret);
      assert.ok(!/"actions"\s*:/.test(text) && !text.includes('"port"') && !text.includes('"portHeld"'), route + ' showed action state: ' + text.slice(0, 300));
      assert.ok(!text.includes(String(port)) || route === 'GET sessions/:id/attachments/:id', route + ' showed the port');
    }
  }
  await api('POST', 'sessions/' + plain.id + '/actions/zebra-id', {}).catch(() => {});   // events about the running action keep coming
  await api('DELETE', 'sessions/' + plain.id + '/actions/zebra-id', {});
  await pause(300);
  const stream_text = events.join('');
  assert.match(stream_text, /"type":"session"/, 'the device did receive session events');
  for (const secret of SECRETS) assert.ok(!stream_text.includes(secret), 'an event showed ' + secret);
  assert.ok(!/"actions"\s*:/.test(stream_text) && !stream_text.includes('"port"'), 'an event showed action state');
  for (const route of Object.keys(DEVICE_ROUTES).filter(name => name !== 'GET events')) assert.ok(route in replies, 'no test for the device route ' + route);
  for (const session of [plain, boxed]) await api('DELETE', 'sessions/' + session.id);
});

test('replyForDevice filters by the shape of a reply: a session, a list, and the wrappers', () => {
  const meta = { id: 's_1', projectId: 'p_1', title: 't', actions: { x: { port: 5000 } }, setup: { command: 'secret', args: ['a'], status: 'failed' } };
  const shown = JSON.stringify([replyForDevice(meta), replyForDevice({ session: meta, items: [] }), replyForDevice({ sessions: [meta] }), replyForDevice([meta]), replyForDevice({ ok: true })]);
  assert.ok(!/actions|5000|secret/.test(shown), shown);
  assert.match(shown, /"status":"failed"/);
  assert.deepEqual(replyForDevice({ ok: true }), { ok: true });
});

// ---- 4. an action removed while it runs ---------------------------------------------------------------------------------------
test('an action removed or changed while it runs is stopped, in every session, before the save is answered', POSIX, async t => {
  const k = await kit(t, { actions: [act('plain', 'Plain', 'wait'), act('kept', 'Kept', 'wait'), serve('dev'), act('renamed', 'Old name', 'wait')] });
  const a = await k.begin(), b = await k.begin();
  for (const s of [a, b]) await k.until(s.id, idle);
  for (const s of [a, b]) for (const id of ['plain', 'kept', 'dev', 'renamed']) await k.run(s.id, id);
  await poll(async () => (await k.state(a.id, 'dev')).status === 'running' && (await k.state(b.id, 'renamed')).status === 'running', 'every action running');
  // A different name keeps a run going; a changed program, a changed kind and a removal stop it.
  await k.call('PATCH', 'projects/' + k.project.id, { actions: [act('kept', 'Kept', 'wait'), { ...serve('dev'), args: ['prog.mjs', 'detached-not'] }, { ...act('renamed', 'New name', 'wait') }, act('plain', 'Plain', 'wait', { args: ['prog.mjs', 'pass'] })] });
  for (const s of [a, b]) {
    const now = Object.fromEntries((await k.list(s.id)).map(entry => [entry.id, entry.status]));
    assert.deepEqual(now, { kept: 'running', dev: 'stopped', renamed: 'running', plain: 'stopped' }, 'only runs whose program changed were stopped');
  }
  await k.call('PATCH', 'projects/' + k.project.id, { actions: null });
  for (const s of [a, b]) {
    assert.deepEqual(await k.list(s.id), []);
    assert.equal(k.app.hub.actionRunning(s.id), false, 'nothing is left running');
    const meta = (await k.call('GET', 'sessions/' + s.id)).session;
    assert.ok(Object.values(meta.actions).every(entry => entry.status !== 'running'), JSON.stringify(meta.actions));
  }
});

test('stop, list and a commit work from what runs, not from the project\'s current list', POSIX, async t => {
  const k = await kit(t, { actions: [act('plain', 'Plain', 'wait')] });
  const session = await k.begin();
  await k.until(session.id, idle);
  await k.run(session.id, 'plain');
  await k.printed(session.id, 'plain', /waiting/);
  // The definition disappears without updateProject (an older copy of the settings, a hand-edited file): the run is still there.
  k.app.store.state.projects.find(entry => entry.id === k.project.id).actions = [];
  const listed = await k.list(session.id);
  assert.deepEqual(listed.map(entry => [entry.id, entry.name, entry.status, entry.removed]), [['plain', 'Plain', 'running', true]]);
  assert.equal((await k.call('GET', 'sessions/' + session.id + '/actions/plain')).action.status, 'running');
  await assert.rejects(k.call('POST', 'sessions/' + session.id + '/git', { action: 'commit', message: 'x' }), error => error.status === 409 && /action/i.test(error.message), 'a plain action that still runs holds up a commit');
  assert.equal((await k.stop(session.id, 'plain')).action.removed, true);
  await poll(async () => !k.app.hub.actionRunning(session.id), 'the run to end');
  await assert.rejects(k.stop(session.id, 'plain'), error => error.status === 404, 'nothing running and nothing defined');
  await k.call('POST', 'sessions/' + session.id + '/git', { action: 'commit', message: 'x' });
});

// ---- 5. setup that still waits for an answer, after Stop and after a restart ------------------------------------------------------
test('setup that waits for an answer holds actions, check, commit and hand-off after Stop and after a restart, and the board says Needs you', POSIX, async t => {
  const k = await kit(t, { setup: prog('wait'), actions: [act('test', 'Test', 'pass')], check: { command: NODE, args: ['prog.mjs', 'check'], auto: false, timeoutSeconds: 60 } });
  const session = await k.begin();
  await poll(async () => (await k.call('GET', 'sessions/' + session.id + '/setup')).output.includes('waiting'), 'setup output');
  await k.call('POST', 'sessions/' + session.id + '/interrupt', {});   // the session's own Stop
  const stopped = await k.until(session.id, v => v.session.setup?.status === 'stopped' && v.session.status === 'idle');
  assert.equal(stopped.session.setup.continued, undefined);
  const refused = async (what, promise) => assert.rejects(promise, error => error.status === 409 && /[Ss]etup/.test(error.message), what);
  const probe = async () => {
    await refused('an action', k.call('POST', 'sessions/' + session.id + '/actions/test', {}));
    await refused('the check', k.call('POST', 'sessions/' + session.id + '/check', {}));
    await refused('a commit', k.call('POST', 'sessions/' + session.id + '/git', { action: 'commit', message: 'x' }));
    await refused('a merge', k.call('POST', 'sessions/' + session.id + '/git', { action: 'merge' }));
    await refused('a hand-off', k.call('POST', 'sessions/' + session.id + '/handoff', { provider: 'demo' }));
    await refused('a restore', k.call('POST', 'sessions/' + session.id + '/checkpoints/1/restore', {}));
    const board = await k.call('GET', 'dashboard?fresh=1');
    assert.ok(board.buckets['needs-you'].some(entry => entry.id === session.id), 'listed under Needs you');
    assert.ok(!board.buckets.done.some(entry => entry.id === session.id), 'not under Done');
  };
  await probe();
  // A restart: setup is still stopped and unanswered, and nothing changes.
  await k.app.close();
  const again = await startServer({ port: 0, home: k.home, demo: true });
  cleanup(t, () => again.close());
  const call = async (method, path, body) => {
    const response = await fetch('http://127.0.0.1:' + again.port + '/api/' + path, { method, headers: { cookie: 'agentsutra_session=' + again.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
    return data;
  };
  k.call = call;
  await probe();
  // Discarding the worktree stays possible, and the person's answer lifts every hold.
  await call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  assert.equal((await call('POST', 'sessions/' + session.id + '/actions/test', {})).action.id, 'test');
});

test('bucketOf puts a session with unanswered setup under Needs you, whatever its status', () => {
  for (const status of ['idle', 'error']) for (const state of ['stopped', 'failed', 'error', 'held']) assert.equal(bucketOf({ status, setup: { status: state } }, null), 'needs-you', status + '/' + state);
  assert.equal(bucketOf({ status: 'idle', setup: { status: 'passed' } }, null), 'done');
  assert.equal(bucketOf({ status: 'idle', setup: { status: 'stopped', continued: true } }, null), 'done');
  assert.equal(bucketOf({ status: 'idle', closed: true, setup: { status: 'stopped' } }, null), 'done', 'a closed session has nothing to answer');
  assert.equal(bucketOf({ status: 'running', setup: { status: 'running' } }, null), 'working');
});

// ---- 6. what Stop ends -------------------------------------------------------------------------------------------------------------------------
test('after Stop the page is told when a program that detached itself still holds the port', POSIX, async t => {
  const k = await kit(t, { actions: [serve('dev', 'detached'), serve('plain', 'serve')] });
  const session = await k.begin();
  await k.until(session.id, idle);
  await k.run(session.id, 'dev');
  await k.printed(session.id, 'dev', /detached \d+/);
  const pid = Number(/detached (\d+)/.exec(await k.output(session.id, 'dev'))[1]);
  cleanup(t, () => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });   // before the folders go
  const port = (await k.state(session.id, 'dev')).port;
  await poll(() => listening(port), 'the detached server');
  const reply = await k.stop(session.id, 'dev');
  const now = await k.finished(session.id, 'dev');
  assert.equal(now.status, 'stopped');
  assert.equal((reply.action.portHeld || now.portHeld), true, 'the port is still held by what detached itself');
  assert.equal(await listening(port), true);
  // An ordinary server leaves nothing behind and says nothing.
  await k.run(session.id, 'plain');
  await k.printed(session.id, 'plain', /listening on/);
  await k.stop(session.id, 'plain');
  assert.equal((await k.finished(session.id, 'plain')).portHeld, undefined);
  const guide = readFileSync(join(root, 'docs/actions.md'), 'utf8') + readFileSync(join(root, 'docs/setup.md'), 'utf8');
  assert.match(guide, /process group/);
  assert.match(guide, /docker compose up -d/);
});

// ---- 7. a program that is not installed never runs a file of the worktree ------------------------------------------------------
test('with an empty or relative PATH entry, a program that is not installed is refused and nothing of the worktree runs', POSIX, async t => {
  const bin = dirname(NODE);
  setEnv(t, { PATH: bin + ':/usr/bin:/bin:' });
  const k = await kit(t, { actions: [{ id: 'ghost', name: 'Ghost', command: 'notinstalledprog', args: [], timeoutSeconds: 30, longRunning: false }, act('ok', 'Ok', 'pass', { command: 'node' })],
    setup: { command: 'notinstalledprog', args: [], timeoutSeconds: 30 }, check: { command: 'notinstalledprog', args: [], auto: false, timeoutSeconds: 30 } });
  const session = await k.begin();
  // The repository's own file of that name, as an agent could have written it.
  const plant = join(session.cwd, 'notinstalledprog');
  writeFileSync(plant, '#!/bin/sh\ntouch ran-from-repo\n');
  chmodSync(plant, 0o755);
  await k.until(session.id, v => v.session.setup?.status === 'error');
  assert.match((await k.call('GET', 'sessions/' + session.id + '/setup')).output, /not found on your PATH/);
  await k.call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  await k.until(session.id, idle);
  await k.run(session.id, 'ghost');
  assert.equal((await k.finished(session.id, 'ghost')).status, 'error');
  assert.match(await k.output(session.id, 'ghost'), /not found on your PATH/);
  await k.call('POST', 'sessions/' + session.id + '/check', {});
  await poll(async () => (await k.call('GET', 'sessions/' + session.id + '/check')).check?.status === 'error', 'the check');
  assert.match((await k.call('GET', 'sessions/' + session.id + '/check')).output, /not found on your PATH/);
  assert.ok(!existsSync(join(session.cwd, 'ran-from-repo')), 'the file in the worktree was never run');
  // An installed program is found by name, and the program's own PATH has no empty or relative entries.
  setEnv(t, { PATH: bin + ':/usr/bin:/bin:.:relative/bin::' });
  await k.run(session.id, 'ok');
  assert.equal((await k.finished(session.id, 'ok')).status, 'passed');
  const path = envOf(session.cwd, 'pass').PATH.split(':');
  assert.ok(path.length >= 2 && path.every(entry => entry.startsWith('/')), 'PATH given to the program: ' + path.join(':'));
});

test('a container is not given a PATH from this computer, so the image\'s own is used', () => {
  const base = { name: 'n', sessionId: 's', dataRoot: '/d', folders: { root: '/r', workdir: '/work' }, argv: ['notinstalledprog'], platform: 'linux', uid: 1, gid: 1 };
  const args = engineArgs({ ...base, config: { engine: 'docker', image: 'i', network: 'none', memoryMb: 64, cpus: 1, pidsLimit: 16 } });
  assert.ok(!args.some(arg => /^PATH=/i.test(arg)));
  assert.equal(args.at(-1), 'notinstalledprog', 'the name goes to the container as it is');
});

// ---- 8. guards ------------------------------------------------------------------------------------------------------------------------------------
test('output is hidden of saved keys while the program still runs, not only once it has ended', POSIX, async t => {
  const k = await kit(t, { actions: [act('secret', 'Secret', 'secret', { args: ['prog.mjs', 'secret', KEY] })] });
  createSecrets(k.home).set('conn1', KEY);
  const session = await k.begin();
  await k.until(session.id, idle);
  await k.run(session.id, 'secret');
  await k.printed(session.id, 'secret', /the key is/);
  const live = await k.output(session.id, 'secret');
  assert.equal((await k.state(session.id, 'secret')).status, 'running');
  assert.match(live, /the key is \[key hidden\] end/);
  assert.ok(!live.includes(KEY));
  await k.stop(session.id, 'secret');
});

test('two starts of one action at the same moment: one runs, the other is refused by the start guard', POSIX, async t => {
  const k = await kit(t, { actions: [serve()] });
  const session = await k.begin();
  await k.until(session.id, idle);
  // In the app itself, with no request in between, so the second start comes while the first is still picking its port.
  const results = await Promise.allSettled([1, 2, 3].map(() => k.app.hub.actions.start(session.id, 'dev')));
  const refused = results.filter(r => r.status === 'rejected');
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(refused.length, 2);
  for (const r of refused) assert.match(r.reason.message, /already running in this session\. Stop it first/);
  await k.stop(session.id, 'dev');
});

test('a session deleted while the port is being picked starts nothing', POSIX, async t => {
  const k = await kit(t, { actions: [serve()] });
  const session = await k.begin();
  await k.until(session.id, idle);
  const started = k.app.hub.actions.start(session.id, 'dev');
  const deleting = k.app.hub.deleteSession(session.id);
  const [start, removal] = await Promise.allSettled([started, deleting]);
  assert.equal(removal.status, 'fulfilled', removal.reason?.message);
  assert.equal(start.status, 'rejected', 'the start was refused');
  assert.match(start.reason.message, /being removed/);
  assert.equal(k.app.hub.sessions().some(meta => meta.id === session.id), false);
});

test('ports handed to running actions are different, even when the system offers the same port twice', POSIX, async t => {
  const k = await kit(t, { actions: [serve()] });
  const offered = [];
  const queue = [41234, 41234, 41234, 41999];
  const touch = (session, patch) => Object.assign(session.meta, patch);
  const actions = createActions({ store: k.app.store, touch, sandbox: null, env: extra => ({ ...process.env, ...extra }), pickPort: async () => { const port = queue.shift(); offered.push(port); return port; } });
  const dirs = [tempDir(t, 'sutra-cwd-'), tempDir(t, 'sutra-cwd-')];
  for (const dir of dirs) writeFileSync(join(dir, 'prog.mjs'), 'setInterval(() => {}, 1000);\n');
  const sessions = dirs.map((cwd, index) => ({ gone: false, meta: { id: 's_ports' + index, projectId: k.project.id, cwd } }));
  const one = await actions.start(sessions[0], 'dev'), two = await actions.start(sessions[1], 'dev');
  cleanup(t, () => actions.stopAll());   // before the folders go
  assert.equal(one.action.port, 41234);
  assert.notEqual(two.action.port, 41234, 'a port that is in use by a running action is not handed out again');
  assert.equal(two.action.port, 41999);
  assert.deepEqual(offered, [41234, 41234, 41234, 41999]);
});

test('retry or continue while the agent is working is refused', POSIX, async t => {
  const k = await kit(t, { setup: prog('fail') });
  const session = await k.begin({ mode: 'ask' });
  await k.until(session.id, v => v.session.setup?.status === 'failed');
  await k.call('POST', 'sessions/' + session.id + '/messages', { text: 'Add a note' });   // held; setup has not been answered
  await k.call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  const asking = await k.until(session.id, v => v.session.status === 'waiting' && v.items.some(item => item.type === 'permission' && item.status === 'pending'));
  assert.equal(asking.session.setup.continued, true);
  await assert.rejects(k.call('POST', 'sessions/' + session.id + '/setup', { action: 'retry' }), error => error.status === 409 && /Wait for the agent/.test(error.message));
  await assert.rejects(k.call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' }), error => error.status === 409);
  assert.equal((await k.call('GET', 'sessions/' + session.id)).session.setup.status, 'failed', 'setup did not start in the middle of the agent\'s turn');
  await k.call('POST', 'sessions/' + session.id + '/interrupt', {});
});

// ---- 9. minor ------------------------------------------------------------------------------------------------------------------------------------------
test('setup output is cleaned of escape sequences like an action\'s, while it runs and after', POSIX, async t => {
  const k = await kit(t, { setup: prog('escape'), actions: [act('esc', 'Esc', 'escape')] });
  const session = await k.begin();
  const live = await poll(async () => { const out = (await k.call('GET', 'sessions/' + session.id + '/setup')).output; return out.includes('plain') ? out : null; }, 'setup output');
  assert.equal(live.trim(), 'red and plain');
  await k.call('DELETE', 'sessions/' + session.id + '/setup', {});
  await k.until(session.id, v => v.session.setup?.status === 'stopped');
  assert.equal((await k.call('GET', 'sessions/' + session.id + '/setup')).output.trim(), 'red and plain', 'the stored output reads the same');
  assert.ok(readFileSync(join(k.home, 'sessions', session.id, 'setup.log'), 'utf8').includes('\u001b'), 'the file keeps what was printed; it is cleaned when read');
  await k.call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  await k.until(session.id, idle);
  await k.run(session.id, 'esc');
  await k.printed(session.id, 'esc', /red and plain/);
  assert.equal((await k.output(session.id, 'esc')).trim(), 'red and plain');
  await k.stop(session.id, 'esc');
});

test('whether a link works is decided when the action starts, not by the sandbox setting at the time it is asked', POSIX, async t => {
  const fake = fakeDocker(t);
  const k = await kit(t, { actions: [serve()] });
  const sandbox = network => ({ engine: 'docker', image: 'node:22', network, ...(process.getuid?.() === 0 ? { runAsRoot: true } : {}) });
  await k.call('PATCH', 'projects/' + k.project.id, { sandbox: sandbox('on') });
  const session = await k.begin();
  await k.until(session.id, idle);
  await k.run(session.id, 'dev');
  await k.printed(session.id, 'dev', /listening on \d+/);
  assert.equal((await k.state(session.id, 'dev')).reach, 'published');
  assert.ok(fake.runs().at(-1).includes('--publish'));
  await k.call('PATCH', 'projects/' + k.project.id, { sandbox: sandbox('none') });
  assert.equal((await k.state(session.id, 'dev')).reach, 'published', 'the running program was published when it started');
  await k.stop(session.id, 'dev');
  await k.finished(session.id, 'dev');
  await k.run(session.id, 'dev');
  await k.printed(session.id, 'dev', /listening on \d+/);
  assert.equal((await k.state(session.id, 'dev')).reach, 'none');
  await k.stop(session.id, 'dev');
  assert.match(readFileSync(join(root, 'docs/actions.md'), 'utf8'), /picked, then released/i);
});
