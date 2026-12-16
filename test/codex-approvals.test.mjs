// Codex driven through its app-server, with a stand-in that speaks the protocol of Codex 0.178
// (test/fake-agent-cli.mjs). No account, no network and no real Codex.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';
import { probeAppServer } from '../core/providers/index.mjs';
import { changeDiffs } from '../core/providers/codex-app.mjs';

const fake = fileURLToPath(new URL('./fake-agent-cli.mjs', import.meta.url));
const failed = view => view.session.status === 'error';

async function setup(t, { absent = false, flag = true } = {}) {
  const kit = await startApp(t);
  const log = join(tempDir(t), 'codex.log');
  await kit.call('PUT', 'settings', { agents: { codex: { command: process.execPath, args: [fake, 'codex', log, ...(absent ? ['no-app'] : [])], ...(flag ? { appServer: true } : {}) } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const begin = async (prompt, extra = {}) => (await kit.start(project.id, prompt, { agents: [{ provider: 'codex' }], mode: 'ask', isolate: true, ...extra }))[0];
  const send = (session, text) => kit.call('POST', 'sessions/' + session.id + '/messages', { text });
  const decisions = () => entries().filter(entry => entry.event === 'decision').map(entry => entry.kind + ':' + entry.decision);
  return { ...kit, log, entries, begin, send, decisions };
}

test('Codex: a command asks first, with the command shown, and runs once allowed', async t => {
  const { begin, until, pending, decide, entries, decisions } = await setup(t);
  const session = await begin('please run it');
  let view = await until(session.id, waiting);
  const permission = pending(view);
  assert.equal(permission.kind, 'bash');
  assert.equal(permission.title, 'ls');
  assert.equal(permission.canAlways, true, 'the stand-in offers acceptForSession');
  assert.equal(view.items.find(item => item.type === 'tool').status, 'running');

  await decide(session.id, permission, 'allow');
  view = await until(session.id, idle);
  assert.deepEqual(decisions(), ['command:accept']);
  const tool = view.items.find(item => item.type === 'tool');
  assert.equal(tool.status, 'ok');
  assert.equal(tool.kind, 'bash');
  assert.match(tool.output, /README\.md/);
  assert.match(view.items.filter(item => item.type === 'assistant').at(-1).text, /stand-in heard: please run it/);
  assert.ok(view.items.some(item => item.type === 'thinking'));
  assert.equal(view.session.usage.inputTokens, 20, 'the tokens of this turn, from the last model call');
  assert.ok(view.session.providerSessionId);
  assert.equal(entries().find(entry => entry.method === 'initialize').params.clientInfo.name, 'agentsutra');
});

test('Codex: a declined command is not run and the turn carries on', async t => {
  const { begin, until, pending, decide, decisions } = await setup(t);
  const session = await begin('please run it');
  let view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'deny');
  view = await until(session.id, idle);
  assert.deepEqual(decisions(), ['command:decline']);
  assert.equal(view.items.find(item => item.type === 'tool').status, 'error');
  assert.equal(view.items.find(item => item.type === 'permission').status, 'denied');
  assert.match(view.items.filter(item => item.type === 'assistant').at(-1).text, /I will not run it/);
});

test('Codex: "always allow" is answered as acceptForSession', async t => {
  const { begin, until, pending, decide, decisions } = await setup(t);
  const session = await begin('please run it');
  const view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'always');
  await until(session.id, idle);
  assert.deepEqual(decisions(), ['command:acceptForSession']);
});

test('Codex: a file change asks with a diff of every file, and nothing is written until it is allowed', async t => {
  const { begin, until, pending, decide, decisions } = await setup(t);
  const session = await begin('apply a patch');
  let view = await until(session.id, waiting);
  const permission = pending(view);
  assert.equal(permission.kind, 'edit');
  assert.equal(permission.title, 'notes.txt, README.md');
  assert.deepEqual(permission.diffs, [
    { path: 'notes.txt', oldText: '', newText: 'hello from codex\n' },
    { path: 'README.md', oldText: '# test', newText: '# test\nmore' }
  ]);
  assert.ok(!existsSync(join(session.cwd, 'notes.txt')));

  await decide(session.id, permission, 'allow');
  view = await until(session.id, idle);
  assert.deepEqual(decisions(), ['patch:accept']);
  assert.equal(readFileSync(join(session.cwd, 'notes.txt'), 'utf8'), 'hello from codex\n');
  const tool = view.items.find(item => item.type === 'tool');
  assert.equal(tool.kind, 'edit');
  assert.equal(tool.status, 'ok');
  assert.deepEqual(tool.files.map(file => file.path + ':' + file.change), ['notes.txt:add', 'README.md:update']);
});

test('Codex: a declined file change writes nothing', async t => {
  const { begin, until, pending, decide, decisions } = await setup(t);
  const session = await begin('apply a patch');
  let view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'deny');
  view = await until(session.id, idle);
  assert.deepEqual(decisions(), ['patch:decline']);
  assert.ok(!existsSync(join(session.cwd, 'notes.txt')));
  assert.equal(view.items.find(item => item.type === 'tool').status, 'error');
});

test('Codex: the four modes become an approval policy and a sandbox, sent with every turn', async t => {
  const kit = await setup(t);
  const session = await kit.begin('hello', { mode: 'ask' });
  await kit.until(session.id, idle);
  const policies = () => kit.entries().filter(entry => entry.method === 'turn/start').map(entry => entry.params.approvalPolicy + '/' + entry.params.sandboxPolicy.type);
  const thread = kit.entries().find(entry => entry.method === 'thread/start').params;
  assert.equal(thread.approvalPolicy, 'untrusted');
  assert.equal(thread.sandbox, 'workspace-write');
  assert.equal(thread.approvalsReviewer, 'user');
  assert.equal(thread.cwd, session.cwd);
  for (const [mode, expected] of [['auto-edit', 'on-request/workspaceWrite'], ['plan', 'never/readOnly'], ['full', 'never/dangerFullAccess'], ['ask', 'untrusted/workspaceWrite']]) {
    await kit.call('PATCH', 'sessions/' + session.id, { mode });
    await kit.send(session, 'hello ' + mode);
    await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === policies().length);
    assert.equal(policies().at(-1), expected);
  }
  assert.equal(kit.entries().filter(entry => entry.event === 'start').length, 1, 'one process served every turn');
});

test('Codex: Full access and Plan only ask nothing, so a command runs straight away', async t => {
  const { begin, until, decisions, entries } = await setup(t);
  const session = await begin('please run it', { mode: 'full' });
  const view = await until(session.id, idle);
  assert.ok(!view.items.some(item => item.type === 'permission'));
  assert.equal(view.items.find(item => item.type === 'tool').status, 'ok');
  assert.deepEqual(decisions(), []);
  assert.equal(entries().filter(entry => entry.event === 'asked').length, 0);
});

test('Codex: Stop ends a running command and the turn, quickly', async t => {
  const { begin, until, call, entries } = await setup(t);
  const session = await begin('wait for me', { mode: 'full' });
  await until(session.id, v => v.items.some(item => item.type === 'tool' && item.status === 'running'));
  await call('POST', 'sessions/' + session.id + '/interrupt', {});
  const view = await until(session.id, idle, 6000);
  assert.ok(entries().some(entry => entry.method === 'turn/interrupt' && entry.params.turnId === 'turn-1'));
  assert.ok(!view.items.some(item => item.type === 'tool' && item.status === 'running'));
  assert.equal(view.items.at(-1).text, 'Stopped.');
});

test('Codex: Stop while a request is open cancels it, which ends the turn', async t => {
  const { begin, until, call, decisions } = await setup(t);
  const session = await begin('please run it');
  await until(session.id, waiting);
  await call('POST', 'sessions/' + session.id + '/interrupt', {});
  const view = await until(session.id, idle, 6000);
  assert.deepEqual(decisions(), ['command:cancel']);
  assert.equal(view.items.find(item => item.type === 'permission').status, 'cancelled');
  assert.ok(!view.items.some(item => item.type === 'tool' && item.status === 'running'));
});

test('Codex: after a restart the next message resumes the same thread', async t => {
  const kit = await setup(t);
  const session = await kit.begin('hello', { mode: 'full' });
  let view = await kit.until(session.id, idle);
  const thread = view.session.providerSessionId;
  await kit.app.hub.shutdown();
  await kit.send(session, 'hello again');
  view = await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
  assert.equal(view.session.providerSessionId, thread);
  const resume = kit.entries().find(entry => entry.method === 'thread/resume');
  assert.equal(resume.params.threadId, thread);
  assert.equal(kit.entries().filter(entry => entry.method === 'thread/start').length, 1, 'no second thread');
  assert.equal(kit.entries().filter(entry => entry.event === 'start').length, 2);
});

test('Codex: a thread that cannot be reopened starts a new one and says so', async t => {
  const kit = await setup(t);
  const session = await kit.begin('hello', { mode: 'full' });
  await kit.until(session.id, idle);
  await kit.app.hub.shutdown();
  rmSync(kit.log + '.threads');
  await kit.send(session, 'hello again');
  const view = await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
  assert.ok(view.items.some(item => item.type === 'info' && /could not reopen the earlier thread/.test(item.text)));
  assert.equal(kit.entries().filter(entry => entry.method === 'thread/start').length, 2);
});

test('Codex: a failed turn is reported with the reason', async t => {
  const { begin, until } = await setup(t);
  const session = await begin('please fail', { mode: 'full' });
  const view = await until(session.id, failed);
  assert.match(view.items.find(item => item.type === 'error').text, /asked to fail/);
});

test('Codex without an app-server is run with `codex exec` as before', async t => {
  const kit = await setup(t, { absent: true, flag: false });
  const session = await kit.begin('hello exec', { mode: 'auto-edit' });
  const view = await kit.until(session.id, idle);
  assert.match(view.items.find(item => item.type === 'assistant').text, /exec stand-in heard: hello exec/);
  const starts = kit.entries().filter(entry => entry.event === 'start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].program, 'codex exec');
  assert.ok(starts[0].argv.join(' ').includes('sandbox_mode="workspace-write"'));
});

test('a Codex whose app-server does not start falls back to `exec` for the session, and says so', async t => {
  const kit = await setup(t, { absent: true, flag: true });
  const session = await kit.begin('hello exec', { mode: 'auto-edit' });
  let view = await kit.until(session.id, idle);
  assert.match(view.items.find(item => item.type === 'info').text, /app-server could not be used/);
  assert.match(view.items.find(item => item.type === 'assistant').text, /exec stand-in heard: hello exec/);
  await kit.send(session, 'second');
  view = await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
  assert.equal(view.items.filter(item => item.type === 'info').length, 1, 'it only says so once');
  assert.equal(view.session.providerSessionId, 'exec-thread-1');
});

test('the installed program is asked whether it has an app-server', async () => {
  assert.equal(await probeAppServer(process.execPath, [fake, 'codex', join(tmpdir(), 'probe.log')]), true);
  assert.equal(await probeAppServer(process.execPath, [fake, 'codex', join(tmpdir(), 'probe.log'), 'no-app']), false);
  assert.equal(await probeAppServer(process.execPath, ['-e', 'console.log("hello")']), false);
  assert.equal(await probeAppServer(join(tmpdir(), 'does-not-exist'), []), false);
});

test('patch diffs are turned into old and new text, with a blank line between hunks', () => {
  const [update] = changeDiffs([{ path: '/w/a.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n@@ -9 +9 @@\n-nine\n+NINE\n' }], '/w');
  assert.deepEqual(update, { path: 'a.txt', oldText: 'one\ntwo\n\nnine', newText: 'ONE\ntwo\n\nNINE' });
  assert.deepEqual(changeDiffs([{ path: '/w/b', kind: { type: 'delete' }, diff: 'gone\n' }], '/w'), [{ path: 'b', oldText: 'gone\n', newText: '' }]);
  assert.deepEqual(changeDiffs([{ path: '/w/c', kind: 'add', diff: 'new\n' }], '/w'), [{ path: 'c', oldText: '', newText: 'new\n' }]);
});
