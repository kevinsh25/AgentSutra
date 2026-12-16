// How a project's setup command works with checkpoints, team runs, automations, imported sessions, "send now", the person's own
// panels, paired devices and the container sandbox. test/setup.test.mjs covers setup on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICE_ROUTES, createRemote, eventForDevice } from '../core/remote.mjs';
import { createScheduler, outcomeOf } from '../core/scheduler.mjs';
import { fakeDocker } from './docker-fake.mjs';
import { git, idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';

// As root the sandbox runs only when the person has ticked "Run as root in the container".
const AS_ROOT = process.platform !== 'win32' && process.getuid?.() === 0 ? { runAsRoot: true } : {};

const NODE = process.execPath;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const POSIX = { skip: process.platform === 'win32' ? 'the fake container engine runs /bin/sh' : false };
const agentFile = fileURLToPath(new URL('./team-agent.mjs', import.meta.url));

// The setup program. `dir` is a folder shared by every run: the first run passes (it is the lead's), and later runs wait for
// `go`, or fail until `ok` exists. `install` writes a file that is not ignored, so a checkpoint could take it away.
const SETUP = `
import { existsSync, writeFileSync } from 'node:fs';
const [mode, dir] = process.argv.slice(2);
console.log('setup ' + mode);
if (mode === 'install') { writeFileSync('installed.txt', 'installed\\n'); process.exit(0); }
if (mode === 'wait') setInterval(() => {}, 1000);
else if (mode === 'later') {
  if (!existsSync(dir + '/first')) { writeFileSync(dir + '/first', '1'); process.exit(0); }
  for (let i = 0; i < 600 && !existsSync(dir + '/go') && !existsSync(dir + '/ok'); i++) await new Promise(resolve => setTimeout(resolve, 50));
  if (!existsSync(dir + '/go')) { console.error('install failed'); process.exit(3); }
}
`;
function fixtureRepo(t) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'setup.mjs'), SETUP);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'setup program');
  return repo;
}
const program = (mode, dir = '') => ({ command: NODE, args: ['setup.mjs', mode, dir], timeoutSeconds: 60 });
async function kitWith(t, setup, options = {}) {
  const repo = fixtureRepo(t);
  const kit = await startApp(t, options);
  const project = await kit.call('POST', 'projects', { path: repo });
  if (setup) await kit.call('PATCH', 'projects/' + project.id, { setup });
  return { ...kit, repo, project };
}

test('the checkpoint of the first message is taken after setup, and a restore is refused while setup runs or waits', async t => {
  const kit = await kitWith(t, program('install'));
  const { call, until } = kit;
  const [session] = await kit.start(kit.project.id, 'Add a note', { mode: 'auto-edit' });
  const done = await until(session.id, view => idle(view) && view.items.some(item => item.checkpoint !== undefined));
  assert.equal(done.session.setup.status, 'passed');
  const first = done.items.find(item => item.type === 'user');
  assert.ok(first.checkpoint !== undefined, 'the held message has its checkpoint');
  assert.ok(existsSync(join(session.cwd, 'installed.txt')) && existsSync(join(session.cwd, 'SUTRA_DEMO.md')));
  // "Restore to before this message" puts back the files as they were when the agent was started: the install stays.
  await call('POST', 'sessions/' + session.id + '/checkpoints/' + first.checkpoint + '/restore', {});
  assert.ok(existsSync(join(session.cwd, 'installed.txt')), 'the install was not undone');
  assert.ok(!existsSync(join(session.cwd, 'SUTRA_DEMO.md')), 'the agent\'s work was');

  // While setup runs again, and while it waits for an answer, nothing can be restored.
  await call('PATCH', 'projects/' + kit.project.id, { setup: program('wait') });
  await call('POST', 'sessions/' + session.id + '/setup', { action: 'retry' });
  const restore = () => call('POST', 'sessions/' + session.id + '/checkpoints/' + first.checkpoint + '/restore', {});
  await assert.rejects(restore(), error => error.status === 409 && /Wait for setup to finish/.test(error.message));
  await call('DELETE', 'sessions/' + session.id + '/setup', {});
  await until(session.id, view => view.session.setup.status === 'stopped');
  await assert.rejects(restore(), error => error.status === 409 && /Setup did not finish/.test(error.message));
  await call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  await until(session.id, idle);
  await restore();
});

test('a session imported into the project folder is not set up, and neither is one that works there directly', async t => {
  const kit = await kitWith(t, program('wait'));
  const meta = await kit.app.hub.importSession({ projectId: kit.project.id, provider: 'demo', mode: 'auto-edit', title: 'Imported', cwd: kit.repo, items: [] });
  assert.equal(meta.setup, undefined);
  assert.equal(meta.status, 'idle');
  await kit.call('POST', 'sessions/' + meta.id + '/messages', { text: 'Add a note' });
  const view = await kit.until(meta.id, v => idle(v) && v.items.some(item => item.type === 'assistant'));
  assert.equal(view.session.setup, undefined);
  assert.ok(!view.items.some(item => item.heldFor), 'the message was not held');
  assert.ok(!existsSync(join(kit.repo, 'installed.txt')));
});

test('"send now" is refused while setup runs or waits, with a plain message', async t => {
  const kit = await kitWith(t, program('wait'));
  const { call, until } = kit;
  const [session] = await kit.start(kit.project.id, 'Add a note', { mode: 'auto-edit' });
  const held = (await until(session.id, view => view.items.some(item => item.heldFor === 'setup'))).items.find(item => item.heldFor === 'setup');
  assert.equal(held.typed, undefined, 'a message that came with the new session is not one the person typed in the box');
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'and another' });
  const typed = (await call('GET', 'sessions/' + session.id)).items.find(item => item.text === 'and another');
  assert.deepEqual([typed.queued, typed.typed, typed.heldFor], [true, true, 'setup']);
  const now = () => call('POST', 'sessions/' + session.id + '/queue/' + typed.id + '/now', {});
  await assert.rejects(now(), error => error.status === 409 && /held until setup is done/.test(error.message) && /Wait for setup to finish/.test(error.message));
  await call('DELETE', 'sessions/' + session.id + '/setup', {});
  await until(session.id, waiting);
  await assert.rejects(now(), error => error.status === 409 && /Setup did not finish/.test(error.message));
  const still = (await call('GET', 'sessions/' + session.id)).items.find(item => item.id === typed.id);
  assert.equal(still.queued, true, 'the message is still waiting, not lost');
  await call('PATCH', 'projects/' + kit.project.id, { setup: null });
  await call('POST', 'sessions/' + session.id + '/setup', { action: 'continue' });
  await until(session.id, view => idle(view) && view.items.filter(item => item.type === 'user' && !item.queued).length === 2);
});

test('the Commands panel and the Files panel work while setup runs', POSIX, async t => {
  const kit = await kitWith(t, program('wait'));
  const { call } = kit;
  const [session] = await kit.start(kit.project.id, undefined, { mode: 'auto-edit' });
  assert.equal(session.setup.status, 'running');
  const started = await call('POST', 'sessions/' + session.id + '/commands', { command: 'echo from the panel' });
  assert.ok(started.run);
  for (let i = 0; i < 200; i++) { const state = await call('GET', 'sessions/' + session.id + '/commands'); if (!state.running && state.history.length) break; await pause(25); }
  assert.match((await call('GET', 'sessions/' + session.id + '/commands')).history.at(-1).output, /from the panel/);
  const files = await call('GET', 'sessions/' + session.id + '/files');
  assert.ok(files.entries.some(entry => entry.name === 'setup.mjs'));
  assert.equal((await call('GET', 'sessions/' + session.id)).session.setup.status, 'running', 'setup went on meanwhile');
  await call('DELETE', 'sessions/' + session.id, {});
});

test('a paired device sees that setup runs or failed, not what was run, and cannot retry, continue or stop it from the setup routes', t => {
  for (const route of ['GET sessions/:id/setup', 'POST sessions/:id/setup', 'DELETE sessions/:id/setup']) assert.equal(DEVICE_ROUTES[route], undefined, route);
  assert.ok(DEVICE_ROUTES['POST sessions/:id/interrupt'], 'stopping an agent is already allowed to a device, and it ends setup the same way');
  const remote = createRemote({ root: tempDir(t, 'sutra-remote-'), publicHost: 'box.example.test' });
  t.after(() => remote.close());
  for (const route of ['GET sessions/:id/setup', 'POST sessions/:id/setup', 'DELETE sessions/:id/setup']) assert.throws(() => remote.gate(route, {}), error => error.status === 403, route);
  const session = { id: 's', projectId: 'p', status: 'waiting', pending: 1, setup: { command: 'install-secret', args: ['--token=abc'], status: 'failed', exitCode: 3, startedAt: 1, finishedAt: 2 } };
  const shown = eventForDevice({ type: 'session', session }).session;
  assert.deepEqual([shown.status, shown.pending, shown.setup.status, shown.setup.exitCode], ['waiting', 1, 'failed', 3]);
  assert.ok(!JSON.stringify(shown).includes('install-secret') && !JSON.stringify(shown).includes('token=abc'));
});

test('a worker whose setup is running or did not finish is reported as waiting for setup or needing the person, and only the person can answer', async t => {
  const dir = tempDir(t, 'sutra-gate-');
  const kit = await kitWith(t, program('later', dir));
  const { call } = kit;
  await call('PUT', 'settings', { customAgents: [{ id: 'scripted', label: 'Scripted lead', command: NODE, args: [agentFile] }] });
  const out = join(dir, 'report.json');
  const goal = 'Build the thing.\nSCRIPT:' + JSON.stringify({ out, steps: [
    { tool: 'start_worker', args: { title: 'Part', prompt: 'Write it.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['waiting_for_setup'] },
    { tool: 'message_worker', args: { id: '$a', text: 'hello' } },
    { tool: 'list_workers' }
  ] });
  const { team } = await call('POST', 'teams', { projectId: kit.project.id, lead: { provider: 'scripted' }, goal, mode: 'full', agents: ['demo', 'scripted'] });
  const began = Date.now();
  while (!existsSync(out)) { if (Date.now() - began > 30000) assert.fail('no report'); await pause(50); }
  const report = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(report.tools, ['start_worker', 'list_workers', 'read_worker', 'message_worker', 'wait', 'stop_worker'], 'the lead has no tool for setup');
  const [started, waited, messaged, listed] = report.results;
  assert.ok(started.ok);
  assert.equal(waited.workers[0].state, 'waiting_for_setup', 'the worker is not "working", and not finished');
  assert.equal(messaged.ok, false);
  assert.match(messaged.text, /waiting for its setup command/);
  assert.equal(listed.value.workers[0].state, 'waiting_for_setup');
  const sessionOf = async () => (await call('GET', 'state')).sessions.find(session => session.teamRole === 'worker');
  const worker = await sessionOf();
  assert.equal(worker.setup.status, 'running');
  assert.equal((await call('GET', 'sessions/' + worker.id)).items.find(item => item.type === 'user').heldFor, 'setup', 'its first message is held like any other');

  // The setup fails: the worker needs the person, the page says why, and the lead's view says "needs_person", never failed or finished.
  writeFileSync(join(dir, 'ok'), '1');
  for (let i = 0; i < 400 && (await sessionOf()).setup.status === 'running'; i++) await pause(50);
  assert.equal((await sessionOf()).setup.status, 'failed');
  const view = await call('GET', 'teams/' + team.id);
  assert.equal(view.workers[0].state, 'needs_person');
  assert.match(view.workers[0].pending[0], /Setup did not finish/);
  const lead = (await call('GET', 'state')).sessions.find(session => session.teamRole === 'lead');
  await assert.rejects(call('POST', 'sessions/' + lead.id + '/setup', { action: 'continue' }), error => error.status === 409, 'the lead\'s own session has nothing to continue');

  // The person runs setup again, now that what it needs is there, and the worker goes on to finish.
  writeFileSync(join(dir, 'go'), '1');
  await call('POST', 'sessions/' + worker.id + '/setup', { action: 'retry' });
  await kit.until(worker.id, view => idle(view) && view.items.some(item => item.type === 'assistant'));
  assert.equal((await call('GET', 'teams/' + team.id)).workers[0].state, 'finished');
});

test('an automation whose setup did not finish is recorded as such, waits under Needs you, and blocks the next run', async t => {
  const dir = tempDir(t, 'sutra-gate-');
  const kit = await kitWith(t, program('later', dir));
  const { call } = kit;
  // The first run of the program passes: use it up on a session of the person's own, so the automation's run is the second, and fails.
  await kit.start(kit.project.id, undefined, { mode: 'auto-edit' });
  writeFileSync(join(dir, 'ok'), '1');
  const automation = await call('POST', 'automations', { name: 'nightly', prompt: 'Add a note', projectId: kit.project.id, provider: 'demo', isolate: true, schedule: { type: 'interval', minutes: 60 } });
  const fired = await call('POST', 'automations/' + automation.id + '/run', {});
  const sessionId = fired.lastSessionId;
  await kit.until(sessionId, view => view.session.setup?.status === 'failed' || view.session.setup?.status === 'error');
  const stuck = await kit.until(sessionId, waiting);
  assert.equal(stuck.session.setup.status, 'failed');
  const card = (await call('GET', 'dashboard')).buckets['needs-you'].find(entry => entry.id === sessionId);
  assert.equal(card.pending.kind, 'setup');
  let entry;
  for (let i = 0; i < 200; i++) { entry = (await call('GET', 'state')).automations.find(a => a.id === automation.id).history[0]; if (entry.ended === 'setup') break; await pause(25); }
  assert.equal(entry.ended, 'setup', 'the run history says setup did not finish');
});

test('outcome and no-overlap rules: a run stuck in setup is not finished', async t => {
  assert.equal(outcomeOf({ status: 'waiting', setup: { status: 'failed' } }), 'setup');
  assert.equal(outcomeOf({ status: 'idle', setup: { status: 'stopped' }, note: 'The app restarted while this session was working. Send a message to continue.' }), 'setup', 'also after a restart');
  assert.equal(outcomeOf({ status: 'running', setup: { status: 'running' } }), 'running');
  assert.equal(outcomeOf({ status: 'idle', setup: { status: 'failed', continued: true } }), 'finished', 'the person continued without it');
  assert.equal(outcomeOf({ status: 'idle', setup: { status: 'passed' } }), 'finished');
  const sessions = [];
  const clock = { time: new Date(2026, 5, 10, 8).getTime() };
  const hub = { broadcast() {}, subscribe: () => () => {}, sessions: () => sessions,
    async createSessions(options) { const meta = { id: 's_' + (sessions.length + 1), status: 'idle', createdAt: clock.time, provider: 'demo', projectId: options.projectId, automationId: options.automationId, usage: { costUsd: 0 } }; sessions.push(meta); return [meta]; } };
  const state = { automations: [], projects: [{ id: 'p1' }], settings: { limits: { dailyUsd: null, monthlyUsd: null } } };
  const scheduler = createScheduler({ store: { state, save() {} }, hub, clock: () => clock.time });
  t.after(() => scheduler.stop());
  const automation = scheduler.create({ name: 'Check', prompt: 'Look', projectId: 'p1', provider: 'demo', schedule: { type: 'interval', minutes: 60 }, skipIfRunning: true });
  await scheduler.start();
  clock.time += 3600000; await scheduler.tick();
  assert.equal(sessions.length, 1);
  Object.assign(sessions[0], { status: 'waiting', setup: { status: 'failed' } });   // nobody is there to answer
  clock.time += 3600000; await scheduler.tick();
  assert.equal(sessions.length, 1, 'no second run on top of one that did not finish');
  assert.match(automation.history[0].note, /setup did not finish/);
  Object.assign(sessions[0], { status: 'idle', setup: { status: 'stopped' } });   // after a restart the status is idle, but the setup still waits for an answer
  clock.time += 3600000; await scheduler.tick();
  assert.equal(sessions.length, 1, 'a setup that still waits is not finished, whatever the status says');
  Object.assign(sessions[0], { status: 'idle', setup: { status: 'failed', continued: true } });
  clock.time += 3600000; await scheduler.tick();
  assert.equal(sessions.length, 2, 'once the person has answered, runs go on');
});

test('in a sandbox setup runs in the container with the same mounts and environment as a check', POSIX, async t => {
  const fake = fakeDocker(t);
  const kit = await kitWith(t, program('install'));
  await kit.call('PATCH', 'projects/' + kit.project.id, { sandbox: { ...AS_ROOT, engine: 'docker', image: 'node:22' } });
  const [session] = await kit.start(kit.project.id, 'Add a note', { mode: 'auto-edit' });
  const done = await kit.until(session.id, view => idle(view) && view.items.some(item => item.type === 'assistant'));
  assert.equal(done.session.setup.status, 'passed');
  assert.equal(done.session.setup.image, 'node:22', 'the result says where it ran');
  const [run] = fake.runs();
  assert.ok(run, 'the engine was asked to run it');
  assert.deepEqual(run.slice(run.indexOf('node:22') + 1), [NODE, 'setup.mjs', 'install', ''], 'the program and its arguments go as they are, with no shell');
  assert.equal(run[run.indexOf('--network') + 1], 'none');
  assert.ok(run.includes('--cap-drop') && run.includes('no-new-privileges'));
  assert.ok(run.some(arg => arg.startsWith('type=bind,src=') && arg.endsWith(',dst=/work')), 'the session\'s folder is mounted');
  const env = run.flatMap((arg, i) => run[i - 1] === '--env' ? [arg] : []);
  assert.deepEqual(env, ['HOME=/tmp', 'TERM=dumb', 'LANG=C.UTF-8']);
  assert.ok(existsSync(join(session.cwd, 'installed.txt')), 'it wrote into the worktree through the mount');

  // Without the engine nothing runs on this computer instead: setup fails, and the person is asked.
  // A container that cannot be started ends setup too, with the engine's own reason and the hint about its exit code.
  fake.update({ runFails: true });
  const [refused] = await kit.start(kit.project.id, undefined, { mode: 'auto-edit' });
  const stuck = await kit.until(refused.id, view => view.session.setup.status !== 'running');
  assert.equal(stuck.session.setup.status, 'failed');
  assert.match((await kit.call('GET', 'sessions/' + refused.id + '/setup')).output, /cannot start the container[\s\S]*exit code 125/);
  fake.update({ runFails: false });
  fake.missing();
  const [again] = await kit.start(kit.project.id, undefined, { mode: 'auto-edit' });
  const failed = await kit.until(again.id, view => view.session.setup.status !== 'running');
  assert.equal(failed.session.setup.status, 'error');
  assert.ok(!existsSync(join(again.cwd, 'installed.txt')), 'it was not run outside the container');
});
