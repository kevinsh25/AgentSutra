// Races and edge cases that CI found on Windows and macOS, each reproduced here on any system.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openFile } from '../core/import.mjs';
import { idle, startApp, tempDir, tempRepo } from './helpers.mjs';

test('Stop pressed while the agent is still starting ends the turn, and the message is never sent', async t => {
  const { app, call, start, until } = await startApp(t);
  const project = await call('POST', 'projects', { path: tempRepo(t) });
  const open = app.providers.open.bind(app.providers);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  app.providers.open = async (...args) => { await gate; return open(...args); };   // a slow start, as on a loaded Windows runner
  const [session] = await start(project.id, 'a slow one', { isolate: false, mode: 'auto-edit' });
  await until(session.id, view => view.session.status === 'running');
  await call('POST', 'sessions/' + session.id + '/interrupt', {});   // there is no agent to interrupt yet
  release();
  const view = await until(session.id, idle, 5000);
  assert.deepEqual(view.items.filter(item => item.type === 'tool' || item.type === 'assistant').length, 0, 'the agent was never handed the message');
  assert.equal(view.session.stopped, true);
});

// On Windows the temporary folder is spelled with an 8.3 name (RUNNER~1) in one place and its long name in another; a link gives the same
// two spellings of one folder on any other system.
test('a data folder named by another spelling of the same folder still opens its files', { skip: process.platform === 'win32' && 'creating links needs a privilege on Windows' }, t => {
  const real = tempDir(t, 'sutra-real-');
  const alias = join(tempDir(t, 'sutra-alias-'), 'data');
  symlinkSync(real, alias);
  writeFileSync(join(real, 'ok.jsonl'), '{}\n');
  const opened = openFile(join(alias, 'ok.jsonl'), alias);
  assert.ok(opened && opened.size === 3);
  closeSync(opened.fd);
});

test('a project added through another spelling of its folder is the same folder to the Git guard', { skip: process.platform === 'win32' && 'creating links needs a privilege on Windows' }, async t => {
  const gitOps = await import('../core/git.mjs');
  const { realpathSync } = await import('node:fs');
  const repo = tempRepo(t);
  const alias = join(tempDir(t, 'sutra-alias-'), 'project');
  symlinkSync(repo, alias);
  const project = { path: alias };
  await gitOps.adoptProject(project);
  assert.equal(project.git, true);
  assert.equal(project.repo.top, realpathSync.native(repo), 'the record names the folder by its real path');
  assert.equal((await gitOps.repoInfo(repo)).git, true, 'and the other spelling finds the same record');
  assert.equal((await gitOps.repoInfo(alias)).git, true);
});

test('text files are kept with LF line endings on every system, so the command-line tool\'s first line stays a valid shebang', async () => {
  const { readFileSync } = await import('node:fs');
  const attributes = readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8');
  assert.match(attributes, /^\* +text=auto +eol=lf$/m);
  assert.ok(!readFileSync(new URL('../agentsutra.mjs', import.meta.url), 'utf8').includes('\r'), 'the checkout holds no carriage return in the launcher');
});

test('closing the app waits for a follow-up round that is running, and the round takes no further step', async () => {
  const { createPullWrite } = await import('../core/pull-write.mjs');
  let release, sent = 0;
  const reading = new Promise(resolve => { release = resolve; });
  const session = { meta: { id: 's_x', mode: 'ask', status: 'idle', followUp: { on: true, rounds: 0, max: 3 } }, busy: false, driver: {} };
  const write = createPullWrite({
    store: {}, get: () => session, leaving() {}, touch() {}, note() {}, publish() {}, followMs: 5,
    send: () => { sent++; },
    pull: async () => { await reading; return { available: true, pull: { state: 'open', number: 1, headSha: 'a', checks: [{ name: 'ci', status: 'failed' }], reviews: [], comments: [], inline: [] } }; }
  });
  write.followStart(() => [session]);
  await new Promise(resolve => setTimeout(resolve, 60));   // a round is now waiting for GitHub
  let stopped = false;
  const stopping = write.followStop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(stopped, false, 'stop waits for the round');
  release();
  await stopping;
  assert.equal(sent, 0, 'nothing was sent to the agent after the app began to close');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(sent, 0, 'and no new round started');
});
