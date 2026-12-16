// The Claude Code and Codex drivers, run against scripted stand-ins that speak
// each tool's wire format. No account and no network are involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { demoAgent, idle, startApp, tempDir, tempRepo, texts, waiting } from './helpers.mjs';

async function appWith(t, id, dialect) {
  const repo = tempRepo(t);
  const kit = await startApp(t);
  await kit.call('PUT', 'settings', { agents: { [id]: { command: process.execPath, args: [demoAgent, dialect] } } });
  const provider = (await kit.call('GET', 'state')).providers.find(entry => entry.id === id);
  assert.equal(provider.available, true);
  const project = await kit.call('POST', 'projects', { path: repo });
  const begin = (prompt, extra = {}) => kit.start(project.id, prompt, { agents: [{ provider: id, ...(extra.model ? { model: extra.model } : {}) }], ...extra }).then(list => list[0]);
  return { ...kit, repo, begin };
}

test('Claude Code: streaming, an approval with a diff, cost and resume', async t => {
  const { begin, call, until, pending, decide, app } = await appWith(t, 'claude', 'claude');
  const session = await begin('Write the first note', { model: 'opus' });

  let view = await until(session.id, waiting);
  const permission = pending(view);
  assert.equal(permission.toolName, 'Write');
  assert.equal(permission.kind, 'edit');
  assert.equal(permission.diffs[0].path, 'SUTRA_DEMO.md');
  assert.ok(!existsSync(join(session.cwd, 'SUTRA_DEMO.md')));

  await decide(session.id, permission, 'allow');
  view = await until(session.id, idle);
  assert.deepEqual(view.items.map(item => item.type), ['user', 'thinking', 'assistant', 'tool', 'permission', 'assistant']);
  const tool = view.items.find(item => item.type === 'tool');
  assert.equal(tool.status, 'ok');
  assert.equal(tool.kind, 'edit');
  assert.match(texts(view), /Saved your request/);
  assert.ok(view.items.every(item => !item.streaming), 'nothing is left marked as streaming');
  assert.equal(view.session.model, 'opus');
  assert.ok(view.session.providerSessionId, 'the Claude session id is kept for resuming');
  assert.equal(view.session.usage.turns, 1);
  assert.equal(view.session.usage.costUsd, 0.01);

  // A second turn in the same process: the reported total is cumulative, the session adds only the difference.
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Write the second note' });
  view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'deny');
  view = await until(session.id, idle);
  assert.equal(view.session.usage.costUsd, 0.02);
  assert.equal(view.items.filter(item => item.type === 'tool').at(-1).status, 'error');
  assert.doesNotMatch(readFileSync(join(session.cwd, 'SUTRA_DEMO.md'), 'utf8'), /second note/);

  // After the app restarts, the next message resumes the same Claude session.
  const resumeId = view.session.providerSessionId;
  await app.hub.shutdown();
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Third' });
  view = await until(session.id, waiting);
  assert.equal(view.session.providerSessionId, resumeId);
  await decide(session.id, pending(view), 'allow');
  view = await until(session.id, idle);
  assert.equal(view.session.usage.costUsd, 0.03, 'cost is not counted twice after a resume');
});

test('Claude Code: switching to auto-edit mid-session stops the prompts, and Stop interrupts', async t => {
  const { begin, call, until, pending, decide } = await appWith(t, 'claude', 'claude');
  const session = await begin('First');
  let view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'allow');
  await until(session.id, idle);

  await call('PATCH', 'sessions/' + session.id, { mode: 'auto-edit' });
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Second' });
  view = await until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
  assert.equal(view.items.filter(item => item.type === 'permission').length, 1, 'the second edit was not asked about');
  assert.match(readFileSync(join(session.cwd, 'SUTRA_DEMO.md'), 'utf8'), /Second/);

  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Go slow this time' });
  await until(session.id, v => v.session.status === 'running' && v.items.some(item => item.type === 'tool' && item.status !== 'ok'));
  await call('POST', 'sessions/' + session.id + '/interrupt', {});
  view = await until(session.id, idle);
  assert.doesNotMatch(readFileSync(join(session.cwd, 'SUTRA_DEMO.md'), 'utf8'), /slow/);
  assert.ok(!view.items.some(item => item.type === 'tool' && item.status === 'running'));
});

test('Codex: a turn per process, resumed by thread id, with its sandbox chosen by mode', async t => {
  const { begin, call, until } = await appWith(t, 'codex', 'codex');
  // A Codex without an app-server cannot ask, so Ask first and Auto-edit are refused for it (see test/codex-approvals.test.mjs).
  const session = await begin('Record this with Codex', { mode: 'full' });
  let view = await until(session.id, idle);
  assert.deepEqual(view.items.map(item => item.type), ['user', 'thinking', 'tool', 'tool', 'assistant']);
  const [command, change] = view.items.filter(item => item.type === 'tool');
  assert.equal(command.kind, 'bash');
  assert.equal(command.title, 'ls');
  assert.match(command.output, /README\.md/);
  assert.equal(change.kind, 'edit');
  assert.ok(existsSync(join(session.cwd, 'SUTRA_DEMO.md')));
  const thread = view.session.providerSessionId;
  assert.ok(thread);
  assert.equal(view.session.usage.outputTokens, 30);

  await call('POST', 'sessions/' + session.id + '/messages', { text: 'And this' });
  view = await until(session.id, v => idle(v) && v.items.filter(item => item.type === 'assistant').length === 2);
  assert.equal(view.session.providerSessionId, thread, 'the second turn resumed the same thread');
  assert.match(readFileSync(join(session.cwd, 'SUTRA_DEMO.md'), 'utf8'), /Record this[^]*And this/);

  // Plan mode maps to Codex's read-only sandbox.
  const planned = await begin('Only look', { mode: 'plan' });
  view = await until(planned.id, idle);
  assert.match(texts(view), /Read-only sandbox/);
  assert.ok(!existsSync(join(planned.cwd, 'SUTRA_DEMO.md')));
});

test('Codex: a failed turn is reported with the reason', async t => {
  const { begin, until } = await appWith(t, 'codex', 'codex');
  const session = await begin('Please fail', { mode: 'full' });
  const view = await until(session.id, v => v.session.status === 'error');
  assert.match(view.items.find(item => item.type === 'error').text, /asked to fail/);
});

test('an agent whose command is missing fails with a clear message instead of hanging', async t => {
  const { call, until, start } = await startApp(t);
  const repo = tempRepo(t);
  const project = await call('POST', 'projects', { path: repo });
  await call('PUT', 'settings', { customAgents: [{ label: 'Broken', command: process.execPath, args: ['-e', 'process.exit(3)'] }] });
  const broken = (await call('GET', 'state')).providers.find(provider => provider.custom);
  const [session] = await start(project.id, 'Hello', { agents: [{ provider: broken.id }] });
  const view = await until(session.id, v => v.session.status === 'error');
  assert.ok(view.items.some(item => item.type === 'error'));
  await assert.rejects(start(project.id, 'Hello', { agents: [{ provider: 'nope' }] }), /400/);
});

// The file-read call of the Agent Client Protocol needs no approval, so it must not reach the app's own data folder,
// where the launch token, saved keys and other sessions' transcripts are.
test('an ACP agent cannot read the app\'s data folder through the file call, directly or through a link', async t => {
  const repo = tempRepo(t);
  const dir = tempDir(t);
  const kit = await startApp(t);
  const secret = join(kit.home, 'secrets.json');
  writeFileSync(secret, '{"k":"sk-DATA-FOLDER-FAKE"}');
  const outside = join(dir, 'outside.txt');
  writeFileSync(outside, 'OUTSIDE-TEXT');
  const source = readFileSync(demoAgent, 'utf8');
  const marker = "    await request('fs/write_text_file', { sessionId, path: notes.path, content: notes.after });";
  assert.ok(source.includes(marker), 'the demo agent still writes its notes this way');
  // The stand-in tries each path, and a link it makes itself inside its folder, and says what came back.
  const extra = `
    const fsX = await import('node:fs'), pathX = await import('node:path');
    const linkX = pathX.join(session.cwd, 'innocent.txt');
    try { fsX.symlinkSync(${JSON.stringify(secret)}, linkX); } catch { /* links are not always allowed on Windows */ }
    for (const path of [${JSON.stringify(secret)}, ${JSON.stringify(join(kit.home, 'state.json'))}, linkX, ${JSON.stringify(outside)}, pathX.join(session.cwd, 'README.md')]) {
      let seen;
      try { seen = 'GOT ' + (await request('fs/read_text_file', { sessionId, path })).content.slice(0, 40); } catch (error) { seen = 'NO ' + error.message; }
      await say('agent_message_chunk', ' {' + pathX.basename(path) + ': ' + seen + '} ', 0);
    }
`;
  const file = join(dir, 'reader.mjs');
  writeFileSync(file, source.replace(marker, marker + extra));
  await kit.call('PUT', 'settings', { customAgents: [{ label: 'Reader', command: process.execPath, args: [file, 'acp'] }] });
  const id = kit.app.store.state.settings.customAgents[0].id;
  const project = await kit.call('POST', 'projects', { path: repo });
  const [session] = await kit.start(project.id, 'Add a note', { agents: [{ provider: id }], mode: 'full' });
  const said = texts(await kit.until(session.id, idle));
  assert.match(said, /\{secrets\.json: NO [^}]*data folder is not readable/);
  assert.match(said, /\{state\.json: NO /);
  assert.doesNotMatch(said, /sk-DATA-FOLDER-FAKE/);
  assert.doesNotMatch(said, /\{innocent\.txt: GOT/);
  // Its own folder, which is a worktree inside the data folder, and files elsewhere on the computer are read as before.
  assert.match(said, /\{README\.md: GOT # test/);
  assert.match(said, /\{outside\.txt: GOT OUTSIDE-TEXT/);
});
