import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createSecrets } from '../core/secrets.mjs';
import { startServer } from '../core/server.mjs';
import { cleanup, git, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

// A small program the checks run, so the tests need no shell. The first argument picks what it does.
const CHECK = `
const [mode = 'pass'] = process.argv.slice(2);
console.log('check started');
if (mode === 'secret') console.log('the token is sk-test-secret-12345 and nothing else');
if (mode === 'big') { process.stdout.write('x'.repeat(100000)); console.log('\\nEND'); }
if (mode === 'fail') { console.error('1 test failed'); process.exit(3); }
if (mode === 'wait') { console.log('waiting'); setInterval(() => {}, 1000); }
if (mode === 'flood') { for (let i = 0; i < 950; i++) process.stdout.write(process.argv[3]); console.log('\\nEND'); }
if (mode === 'bg') {
  const { spawn } = await import('node:child_process');
  const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  console.log('inner ' + inner.pid);
  setInterval(() => {}, 1000);
}
`;

function fixtureRepo(t) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'check.mjs'), CHECK);
  writeFileSync(join(repo, 'old.txt'), 'old\n');
  writeFileSync(join(repo, 'notes.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 1, 2, 3, 255, 254]));
  writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');
  return repo;
}

const checkOf = (mode, extra = {}) => ({ command: process.execPath, args: ['check.mjs', mode], auto: false, timeoutSeconds: 60, ...extra });

async function setup(t, check = checkOf('pass')) {
  const repo = fixtureRepo(t);
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  if (check) await env.call('PATCH', 'projects/' + project.id, { check });
  const finished = async (id, status) => env.until(id, view => view.session.check?.status === status);
  // A session that has made its edit and is idle, with its own worktree.
  const idleSession = async (prompt = 'Add a note') => {
    const [session] = await env.start(project.id, prompt, { mode: 'auto-edit' });
    await env.until(session.id, idle);
    return session;
  };
  return { ...env, repo, project, finished, idleSession };
}

test('a project check is validated strictly and only the API can set it', async t => {
  const { call, project, raw, app } = await setup(t, null);
  const bad = [
    { command: 'npm test' }, { command: 'node; rm -rf x' }, { command: 'a|b' }, { command: '' }, { command: 5 },
    { command: 'sh\n' }, { command: 'x'.repeat(501) }, { command: './local.sh' }, { command: 'node', args: 'a b' },
    { command: 'node', args: [1] }, { command: 'node', args: Array(33).fill('a') }, { command: 'node', args: ['x'.repeat(501)] },
    { command: 'node', auto: 'yes' }, { command: 'node', timeoutSeconds: 0 }, { command: 'node', timeoutSeconds: 7201 },
    { command: 'node', timeoutSeconds: 1.5 }, { command: 'node', shell: true }, 'node', []
  ];
  for (const check of bad) {
    await assert.rejects(call('PATCH', 'projects/' + project.id, { check }), error => error.status === 400, JSON.stringify(check).slice(0, 60));
  }
  assert.equal(app.store.state.projects[0].check, undefined, 'nothing was saved');
  await assert.rejects(call('PATCH', 'projects/' + project.id, { name: 'x' }), error => error.status === 400);
  await assert.rejects(call('PATCH', 'projects/pr_missing', { check: null }), error => error.status === 404);

  const saved = await call('PATCH', 'projects/' + project.id, { check: { command: 'node', args: ['--test'] } });
  assert.deepEqual(saved.check, { command: 'node', args: ['--test'], auto: false, timeoutSeconds: 900 }, 'running by itself is a choice, not the default');
  const full = await call('PATCH', 'projects/' + project.id, { check: { command: process.execPath, args: [], auto: false, timeoutSeconds: 7200 } });
  assert.equal(full.check.timeoutSeconds, 7200);
  assert.equal((await call('GET', 'state')).projects[0].check.command, process.execPath);
  const cleared = await call('PATCH', 'projects/' + project.id, { check: null });
  assert.equal(cleared.check, undefined);
  assert.equal((await raw('POST', '/api/projects/' + project.id, { check: { command: 'node' } })).status, 404, 'a project is not created or changed by POST');
});

test('a check runs after a clean turn and records passed, then failed', async t => {
  const { call, until, start, finished, project, app } = await setup(t, checkOf('pass', { auto: true }));
  const events = [];
  app.hub.subscribe(event => { if (event.type === 'session' && event.session.check) events.push(event.session.check.status); });
  const [session] = await start(project.id, 'Add a note', { mode: 'auto-edit' });
  const done = await finished(session.id, 'passed');
  assert.equal(done.session.check.exitCode, 0);
  assert.ok(done.session.check.startedAt <= done.session.check.finishedAt);
  assert.ok(events.includes('running') && events.at(-1) === 'passed', 'open tabs hear about both changes');
  const { check, output } = await call('GET', 'sessions/' + session.id + '/check');
  assert.equal(check.status, 'passed');
  assert.match(output, /check started/);

  await call('PATCH', 'projects/' + project.id, { check: checkOf('fail') });
  await call('POST', 'sessions/' + session.id + '/check', {});
  const failed = await finished(session.id, 'failed');
  assert.equal(failed.session.check.exitCode, 3);
  assert.match((await call('GET', 'sessions/' + session.id + '/check')).output, /1 test failed/);

  // A turn that fails does not run the check.
  const [broken] = await start(project.id, 'please fail now', { mode: 'auto-edit' });
  await until(broken.id, view => view.session.status === 'error');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await call('GET', 'sessions/' + broken.id)).session.check, undefined);
});

test('a check that is switched off, missing or on a busy session does not run by itself', async t => {
  const { call, until, start, idleSession, project } = await setup(t, checkOf('pass', { auto: false }));
  const session = await idleSession();
  assert.equal((await call('GET', 'sessions/' + session.id)).session.check, undefined, 'auto is off');
  await call('PATCH', 'projects/' + project.id, { check: null });
  await assert.rejects(call('POST', 'sessions/' + session.id + '/check', {}), error => error.status === 409 && /no check/.test(error.message));
  await call('PATCH', 'projects/' + project.id, { check: checkOf('pass') });
  const [slow] = await start(project.id, 'a slow one', { mode: 'auto-edit' });
  await until(slow.id, view => view.session.status === 'running');
  await assert.rejects(call('POST', 'sessions/' + slow.id + '/check', {}), error => error.status === 409);
  await call('POST', 'sessions/' + slow.id + '/interrupt', {});
  await until(slow.id, idle);
});

test('check output is kept in the data folder, capped and scrubbed of saved keys', async t => {
  const { call, project, idleSession, finished, home } = await setup(t, checkOf('secret'));
  createSecrets(home).set('conn1', 'sk-test-secret-12345');
  const session = await idleSession();
  await call('POST', 'sessions/' + session.id + '/check', {});
  await finished(session.id, 'passed');
  const { output } = await call('GET', 'sessions/' + session.id + '/check');
  assert.ok(!output.includes('sk-test-secret-12345'));
  assert.match(output, /the token is \[key hidden\] and nothing else/);
  const file = join(home, 'sessions', session.id, 'check.log');
  assert.ok(!readFileSync(file, 'utf8').includes('sk-test-secret-12345'), 'the stored file is scrubbed too');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(home, 'state.json'), 'utf8').includes('sk-test-secret-12345'));

  await call('PATCH', 'projects/' + project.id, { check: checkOf('big') });
  await call('POST', 'sessions/' + session.id + '/check', {});
  await until100(call, session.id);
  const big = (await call('GET', 'sessions/' + session.id + '/check')).output;
  assert.equal(big.length, 48000);
  assert.ok(big.endsWith('END\n'), 'the end of the output is what is kept');

  // A key cut in half where the output was shortened no longer matches the whole key. No part of it is kept.
  const long = 'sk-' + 'Zq9'.repeat(30) + 'TAILSECRETMARK';
  createSecrets(home).set('conn2', long);
  await call('PATCH', 'projects/' + project.id, { check: checkOf('flood', { args: ['check.mjs', 'flood', long] }) });
  await call('POST', 'sessions/' + session.id + '/check', {});
  await until100(call, session.id);
  const flood = (await call('GET', 'sessions/' + session.id + '/check')).output;
  assert.ok(!flood.includes('TAILSECRET') && !flood.includes('Zq9Zq9'), 'no fragment of the key survives: ' + flood.slice(0, 120));
  assert.ok(!readFileSync(join(home, 'sessions', session.id, 'check.log'), 'utf8').includes('TAILSECRET'));
});
async function until100(call, id) {
  for (let i = 0; i < 400; i++) {
    const { session } = await call('GET', 'sessions/' + id);
    if (session.check?.status === 'passed' && session.check.startedAt > Date.now() - 20000 && (await call('GET', 'sessions/' + id + '/check')).output.endsWith('END\n')) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('the big check did not finish');
}

test('a check can be started by hand, watched and stopped', async t => {
  const { call, project, idleSession, finished } = await setup(t, checkOf('wait'));
  const session = await idleSession();
  const started = await call('POST', 'sessions/' + session.id + '/check', {});
  assert.equal(started.check.status, 'running');
  await assert.rejects(call('POST', 'sessions/' + session.id + '/check', {}), error => error.status === 409);
  for (let i = 0; i < 200 && !(await call('GET', 'sessions/' + session.id + '/check')).output.includes('waiting'); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match((await call('GET', 'sessions/' + session.id + '/check')).output, /waiting/, 'output can be read while it runs');
  await call('DELETE', 'sessions/' + session.id + '/check');
  const stopped = await finished(session.id, 'stopped');
  assert.ok(stopped.session.check.finishedAt);
  await call('DELETE', 'sessions/' + session.id + '/check');   // stopping again is harmless
  assert.equal((await call('GET', 'sessions/' + session.id)).session.check.status, 'stopped');

  // The time limit ends it as an error that says so.
  await call('PATCH', 'projects/' + project.id, { check: checkOf('wait', { timeoutSeconds: 1 }) });
  await call('POST', 'sessions/' + session.id + '/check', {});
  await finished(session.id, 'error');
  assert.match((await call('GET', 'sessions/' + session.id + '/check')).output, /longer than its limit of 1 seconds/);

  // A program that does not exist is an error, not a hang.
  await call('PATCH', 'projects/' + project.id, { check: { command: 'sutra-no-such-program', args: [], auto: false, timeoutSeconds: 5 } });
  await call('POST', 'sessions/' + session.id + '/check', {});
  await finished(session.id, 'error');
  assert.match((await call('GET', 'sessions/' + session.id + '/check')).output, /no program with that name/);
});

test('a running check is stopped by a new message, by discard and by delete, and the folder can then be removed', async t => {
  const { call, until, idleSession, finished, app } = await setup(t, checkOf('wait'));

  const first = await idleSession();
  await call('POST', 'sessions/' + first.id + '/check', {});
  await call('POST', 'sessions/' + first.id + '/messages', { text: 'another note' });
  const after = await until(first.id, idle);
  assert.equal(after.session.check, undefined, 'the earlier result said nothing about the files as they are now');
  assert.match((await call('GET', 'sessions/' + first.id + '/check')).output, /^$/);

  const second = await idleSession('second one');
  await call('POST', 'sessions/' + second.id + '/check', {});
  await call('POST', 'sessions/' + second.id + '/git', { action: 'discard' });
  assert.ok(!existsSync(second.worktree.path), 'the worktree is gone');
  assert.equal((await call('GET', 'sessions/' + second.id)).session.check.status, 'stopped');

  const third = await idleSession('third one');
  await call('POST', 'sessions/' + third.id + '/check', {});
  await call('DELETE', 'sessions/' + third.id);
  assert.ok(!existsSync(third.worktree.path));
  await assert.rejects(call('GET', 'sessions/' + third.id), error => error.status === 404);

  // Closing the app also ends a running check before its folder is touched.
  const fourth = await idleSession('fourth one');
  await call('POST', 'sessions/' + fourth.id + '/check', {});
  await app.hub.shutdown();
  assert.equal(app.hub.sessions().find(meta => meta.id === fourth.id).check.status, 'stopped');
});

test('stopping a check also ends what its program started', async t => {
  const { call, idleSession, finished } = await setup(t, checkOf('bg'));
  const session = await idleSession();
  await call('POST', 'sessions/' + session.id + '/check', {});
  let inner;
  for (let i = 0; i < 200 && !inner; i++) {
    inner = /inner (\d+)/.exec((await call('GET', 'sessions/' + session.id + '/check')).output)?.[1];
    if (!inner) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(inner, 'the program reported the process it started');
  const alive = () => { try { process.kill(+inner, 0); return true; } catch { return false; } };
  assert.ok(alive());
  await call('DELETE', 'sessions/' + session.id + '/check');
  await finished(session.id, 'stopped');
  for (let i = 0; i < 80 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(alive(), false, 'nothing is left running in the session folder');
});

test('a result only counts for the changes it was run on, and nothing is committed while a check runs', async t => {
  const { call, idleSession, finished, project } = await setup(t, checkOf('pass'));
  const session = await idleSession();
  await call('POST', 'sessions/' + session.id + '/check', {});
  await finished(session.id, 'passed');
  assert.equal((await call('GET', 'sessions/' + session.id + '/brief')).check.status, 'passed');

  // Someone edits a file afterwards: the patch is no longer the one that passed.
  appendFileSync(join(session.worktree.path, 'notes.txt'), 'edited later\n');
  const brief = await call('GET', 'sessions/' + session.id + '/brief');
  assert.equal(brief.check.status, 'outdated');
  assert.deepEqual(Object.keys(brief.check).sort(), ['exitCode', 'finishedAt', 'startedAt', 'status']);

  await call('PATCH', 'projects/' + project.id, { check: checkOf('wait') });
  await call('POST', 'sessions/' + session.id + '/check', {});
  for (const action of ['commit', 'merge']) {
    await assert.rejects(call('POST', 'sessions/' + session.id + '/git', { action }), error => error.status === 409 && /check/.test(error.data.error));
  }
  await call('DELETE', 'sessions/' + session.id + '/check');
});

test('a session being deleted takes no new work and never comes back', async t => {
  const { call, until, start, project, app, home } = await setup(t, checkOf('pass'));
  const [session] = await start(project.id, 'slow and steady', { mode: 'full' });
  await until(session.id, view => view.session.status === 'running' && view.items.some(item => item.type === 'assistant'));

  const deleting = app.hub.deleteSession(session.id);
  assert.throws(() => app.hub.send(session.id, 'one more thing'), /being removed/);
  await assert.rejects(app.hub.startCheck(session.id), /being removed/);
  await assert.rejects(app.hub.gitAction(session.id, { action: 'commit' }), /being removed/);
  await deleting;

  // The stopped turn finishes a moment later. It must not write the session back or announce it.
  const seen = [];
  const stop = app.hub.subscribe(event => { if (event.sessionId === session.id || event.session?.id === session.id) seen.push(event.type); });
  await new Promise(resolve => setTimeout(resolve, 400));
  stop();
  assert.deepEqual(seen, []);
  assert.ok(!existsSync(join(home, 'sessions', session.id)), 'no session files reappear');
  assert.ok(!existsSync(session.worktree.path));
  assert.ok(!app.hub.sessions().some(meta => meta.id === session.id));
});

test('a person\'s Git settings do not change the patch, and a nested repository is refused', async t => {
  const { call, raw, idleSession, repo } = await setup(t, null);
  // Settings like these rewrite paths or content in an ordinary diff.
  git(repo, 'config', 'diff.noprefix', 'true');
  git(repo, 'config', 'diff.mnemonicPrefix', 'true');
  git(repo, 'config', 'diff.upper.textconv', 'sutra-no-such-filter');
  const source = await idleSession();
  const tree = source.worktree.path;
  mkdirSync(join(tree, 'sub'));
  writeFileSync(join(tree, 'sub', 'new.txt'), 'lower\n');
  writeFileSync(join(tree, '.gitattributes'), '*.txt diff=upper\n');
  appendFileSync(join(tree, 'notes.txt'), 'four\n');

  const text = Buffer.from(await (await raw('GET', '/api/sessions/' + source.id + '/patch')).arrayBuffer()).toString('utf8');
  assert.match(text, /^diff --git a\/sub\/new\.txt b\/sub\/new\.txt$/m);
  assert.match(text, /^\+lower$/m);
  const { session: next } = await call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', mode: 'plan' });
  assert.equal(readFileSync(join(next.worktree.path, 'sub', 'new.txt'), 'utf8'), 'lower\n', 'the file lands where it was, with what it held');
  assert.equal(readFileSync(join(next.worktree.path, 'notes.txt'), 'utf8'), 'one\ntwo\nthree\nfour\n');

  // A folder that is its own repository would be left out of a patch without a word.
  const other = await idleSession('another one');
  const nested = join(other.worktree.path, 'scaffold');
  mkdirSync(nested);
  git(nested, 'init', '-q', '-b', 'main');
  writeFileSync(join(nested, 'app.js'), '1\n');
  git(nested, 'add', '.');
  git(nested, 'commit', '-qm', 'scaffold');
  for (const path of ['brief', 'patch']) {
    const response = await raw('GET', '/api/sessions/' + other.id + '/' + path);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /Git repository of its own/);
  }
  const before = (await call('GET', 'state')).sessions.length;
  await assert.rejects(call('POST', 'sessions/' + other.id + '/handoff', { provider: 'demo' }), error => error.status === 409);

  // A message too long to send is refused before anything is made.
  const folders = () => readdirSync(join(tree, '..')).length;
  const branches = () => git(repo, 'branch', '--list', 'sutra/*').split('\n').length;
  const had = [folders(), branches()];
  await assert.rejects(call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', prompt: 'x'.repeat(399990) }), error => error.status === 413);
  assert.deepEqual([folders(), branches()], had, 'no worktree folder or branch was left behind');
  assert.equal((await call('GET', 'state')).sessions.length, before);
});

test('a check left running when the app stopped reads as stopped after a restart', async t => {
  const { idleSession, home, app } = await setup(t, checkOf('pass'));
  const session = await idleSession();
  await app.close();
  const path = join(home, 'sessions', session.id, 'meta.json');
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.check = { status: 'running', exitCode: null, startedAt: 1, finishedAt: null };
  writeFileSync(path, JSON.stringify(meta));
  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  assert.equal(again.hub.sessions().find(entry => entry.id === session.id).check.status, 'stopped');
});

test('picking a candidate is exclusive within a group and refused outside one', async t => {
  const { call, project, until, idleSession } = await setup(t);
  const { sessions } = await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }, { provider: 'demo' }], mode: 'auto-edit', isolate: true, prompt: 'Add a note' });
  for (const session of sessions) await until(session.id, idle);
  const [a, b] = sessions;
  const mergedBefore = git(project.path, 'rev-parse', 'HEAD');

  assert.equal((await call('POST', 'sessions/' + a.id + '/pick', { picked: true })).picked, true);
  assert.equal((await call('POST', 'sessions/' + b.id + '/pick', { picked: true })).picked, true);
  const metas = (await call('GET', 'state')).sessions;
  assert.equal(metas.find(s => s.id === a.id).picked, undefined, 'picking another moves the pick');
  assert.equal(metas.find(s => s.id === b.id).picked, true);
  assert.equal((await call('POST', 'sessions/' + b.id + '/pick', { picked: false })).picked, undefined);
  assert.equal(git(project.path, 'rev-parse', 'HEAD'), mergedBefore, 'a pick applies nothing');
  assert.ok(!existsSync(join(project.path, 'SUTRA_DEMO.md')));
  await assert.rejects(call('POST', 'sessions/' + a.id + '/pick', { picked: 'yes' }), error => error.status === 400);

  const alone = await idleSession('alone');
  await assert.rejects(call('POST', 'sessions/' + alone.id + '/pick', { picked: true }), error => error.status === 409);
});

test('a handoff continues from the original base with every change applied and left uncommitted', async t => {
  const { call, until, idleSession, repo } = await setup(t, checkOf('pass'));
  const source = await idleSession('zebra prompt that is private');
  const tree = source.worktree.path;
  writeFileSync(join(tree, 'committed.txt'), 'committed\n');
  git(tree, 'add', 'committed.txt');
  git(tree, 'commit', '-qm', 'a commit on the branch');
  appendFileSync(join(tree, 'notes.txt'), 'four\n');
  rmSync(join(tree, 'old.txt'));
  writeFileSync(join(tree, 'logo.bin'), Buffer.from([9, 0, 8, 0, 255]));
  writeFileSync(join(tree, 'new.bin'), Buffer.from([0, 255, 0, 128, 7]));
  writeFileSync(join(tree, 'fresh.txt'), 'fresh\n');
  writeFileSync(join(tree, 'ignored.log'), 'never copied\n');

  const { session } = await call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', mode: 'plan' });
  assert.equal(session.parentId, source.id);
  assert.ok(session.groupId);
  assert.equal((await call('GET', 'sessions/' + source.id)).session.groupId, session.groupId, 'the source joins the same group');
  assert.notEqual(session.worktree.path, tree);
  assert.equal(session.worktree.base, source.worktree.base, 'a new worktree at the original base');
  const view = await until(session.id, idle);
  const first = view.items.find(item => item.type === 'user').text;
  assert.match(first, /already applied in this folder, uncommitted/);
  assert.match(first, /Review these changes and fix any problems you find\.$/);

  const copy = session.cwd;
  assert.equal(git(copy, 'rev-parse', 'HEAD'), source.worktree.base);
  assert.equal(git(copy, 'rev-list', '--count', 'HEAD'), git(repo, 'rev-list', '--count', source.worktree.base));
  const same = name => assert.deepEqual(readFileSync(join(copy, name)), readFileSync(join(tree, name)), name + ' matches');
  for (const name of ['committed.txt', 'notes.txt', 'logo.bin', 'new.bin', 'fresh.txt', 'SUTRA_DEMO.md']) same(name);
  assert.ok(!existsSync(join(copy, 'old.txt')), 'the deletion is applied');
  assert.ok(!existsSync(join(copy, 'ignored.log')), 'ignored files stay behind');
  const status = git(copy, 'status', '--porcelain');
  for (const name of ['committed.txt', 'notes.txt', 'old.txt', 'logo.bin', 'new.bin', 'fresh.txt']) assert.ok(status.includes(name), name + ' is uncommitted');
  assert.equal(git(copy, 'diff', '--cached', '--name-only'), '', 'nothing is staged');
  const diff = await call('GET', 'sessions/' + session.id + '/diff');
  assert.ok(['committed.txt', 'old.txt', 'new.bin'].every(name => diff.files.some(file => file.path === name)), 'the new session shows the inherited edits');

  // A prompt of the person's own follows the preamble.
  const again = (await call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', mode: 'plan', prompt: 'Make the tests pass' })).session;
  const second = await until(again.id, idle);
  assert.match(second.items.find(item => item.type === 'user').text, /Make the tests pass$/);
  assert.equal(again.groupId, session.groupId);

  assert.equal(git(repo, 'status', '--porcelain'), '', 'the project itself is untouched');
  await assert.rejects(call('POST', 'sessions/' + source.id + '/handoff', { provider: 'nope' }), error => error.status === 400);
  await assert.rejects(call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', mode: 'wild' }), error => error.status === 400);
});

test('a handoff is refused for a session that is busy, has no worktree or has no changes', async t => {
  const { call, project, until, start } = await setup(t);
  const [busy] = await start(project.id, 'a slow one', { mode: 'auto-edit' });
  await until(busy.id, view => view.session.status === 'running');
  await assert.rejects(call('POST', 'sessions/' + busy.id + '/handoff', { provider: 'demo' }), error => error.status === 409);
  await call('POST', 'sessions/' + busy.id + '/interrupt', {});
  await until(busy.id, idle);

  const [plain] = await start(project.id, undefined, { isolate: false });
  await assert.rejects(call('POST', 'sessions/' + plain.id + '/handoff', { provider: 'demo' }), error => error.status === 409 && /no worktree/.test(error.message));
  await assert.rejects(call('GET', 'sessions/' + plain.id + '/patch'), error => error.status === 409);

  const [empty] = await start(project.id, undefined);
  await assert.rejects(call('POST', 'sessions/' + empty.id + '/handoff', { provider: 'demo' }), error => error.status === 409 && /no changes/.test(error.message));
  await assert.rejects(call('GET', 'sessions/' + empty.id + '/brief'), error => error.status === 409);
});

test('a handoff that cannot be applied leaves no worktree, branch or session behind', async t => {
  const { call, project, idleSession, repo, app } = await setup(t);
  const source = await idleSession();
  appendFileSync(join(source.worktree.path, 'notes.txt'), 'four\n');

  // A smudge filter in the repository's own config changes the notes in the next worktree, so the patch fails to apply there.
  // (The app's Git runs no hooks, but the person's own filters run as they would in a terminal.)
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'notes.txt filter=sabotage\n');
  git(repo, 'config', 'filter.sabotage.clean', 'cat');
  git(repo, 'config', 'filter.sabotage.smudge', 'sh -c \'cat; if [ -e "$(git rev-parse --path-format=absolute --git-common-dir)/sabotage" ]; then echo tampered; fi\'');
  writeFileSync(join(repo, '.git', 'sabotage'), '');

  const folders = () => readdirSync(join(app.store.worktreesDir, project.id)).sort();
  const before = { folders: folders(), branches: git(repo, 'branch', '--list', 'sutra/*'), sessions: app.hub.sessions().length, worktrees: git(repo, 'worktree', 'list') };
  await assert.rejects(call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo' }),
    error => error.status === 409 && /nothing was created/.test(error.message), 'the failure is reported in plain words');
  assert.deepEqual(folders(), before.folders);
  assert.equal(git(repo, 'branch', '--list', 'sutra/*'), before.branches);
  assert.equal(git(repo, 'worktree', 'list'), before.worktrees);
  assert.equal(app.hub.sessions().length, before.sessions);
  assert.deepEqual(app.hub.pendingWorktrees(), []);
  assert.equal((await call('GET', 'sessions/' + source.id)).session.groupId, undefined, 'no group was made for nothing');

  rmSync(join(repo, '.git', 'sabotage'));
  assert.equal((await call('POST', 'sessions/' + source.id + '/handoff', { provider: 'demo', mode: 'plan' })).session.parentId, source.id, 'it works again once the cause is gone');
});

test('the patch applies to a fresh checkout of the base and the brief digest matches its bytes', async t => {
  const { call, raw, project, idleSession, repo } = await setup(t);
  const prompt = 'Quokka prompt that must never leave this computer in a review brief';
  const source = await idleSession(prompt);
  const tree = source.worktree.path;
  appendFileSync(join(tree, 'notes.txt'), 'four\n');
  rmSync(join(tree, 'old.txt'));
  writeFileSync(join(tree, 'logo.bin'), Buffer.from([9, 0, 8, 0, 255]));
  writeFileSync(join(tree, 'extra.txt'), 'extra\n');
  git(tree, 'add', 'extra.txt');
  git(tree, 'commit', '-qm', 'committed');

  const brief = await call('GET', 'sessions/' + source.id + '/brief');
  const response = await raw('GET', '/api/sessions/' + source.id + '/patch');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/x-diff; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const disposition = response.headers.get('content-disposition');
  assert.match(disposition, /^attachment; filename="[a-z0-9_-]+\.patch"$/);
  const bytes = Buffer.from(await response.arrayBuffer());

  assert.equal(brief.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(brief.bytes, bytes.length);
  assert.equal(brief.base, source.worktree.base);
  assert.equal(disposition, 'attachment; filename="' + brief.filename + '"');
  assert.deepEqual(Object.keys(brief).sort(), ['additions', 'base', 'bytes', 'check', 'deletions', 'filename', 'files', 'sha256']);
  assert.equal(brief.files, 5, 'notes, old, logo, extra and the demo notes');
  assert.ok(brief.additions >= 3 && brief.deletions >= 1);
  const text = JSON.stringify(brief);
  for (const secret of [prompt, 'private', 'review brief', 'SUTRA_DEMO', 'notes.txt', 'logo.bin', 'extra.txt', repo, tree, source.title, '\\\\']) {
    assert.ok(!text.includes(secret), 'the brief leaves out ' + secret);
  }
  assert.equal(brief.check, null);

  const fresh = join(tempDir(t, 'sutra-fresh-'), 'checkout');
  // A clone does not inherit the repository's settings, and Git for Windows would check files out with CRLF.
  git(repo, 'clone', '-q', '-c', 'core.autocrlf=false', repo, fresh);
  git(fresh, 'checkout', '-q', brief.base);
  const file = join(tempDir(t, 'sutra-patch-'), 'change.patch');
  writeFileSync(file, bytes);
  git(fresh, 'apply', '--check', file);
  git(fresh, 'apply', file);
  assert.deepEqual(readFileSync(join(fresh, 'logo.bin')), Buffer.from([9, 0, 8, 0, 255]));
  assert.ok(!existsSync(join(fresh, 'old.txt')));
  assert.equal(readFileSync(join(fresh, 'notes.txt'), 'utf8'), 'one\ntwo\nthree\nfour\n');

  // The digest follows the bytes: change a file and it changes; the check result is reported without its output.
  appendFileSync(join(tree, 'extra.txt'), 'more\n');
  assert.notEqual((await call('GET', 'sessions/' + source.id + '/brief')).sha256, brief.sha256);
  await call('PATCH', 'projects/' + project.id, { check: checkOf('pass') });
  await call('POST', 'sessions/' + source.id + '/check', {});
  for (let i = 0; i < 200 && (await call('GET', 'sessions/' + source.id + '/brief')).check?.status !== 'passed'; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const after = await call('GET', 'sessions/' + source.id + '/brief');
  assert.equal(after.check.status, 'passed');
  assert.ok(!JSON.stringify(after).includes('check started'));
});

test('the patch is refused above 20 MB', async t => {
  const { raw, idleSession } = await setup(t);
  const source = await idleSession();
  writeFileSync(join(source.worktree.path, 'big.txt'), 'a'.repeat(1024 * 1024) + '\n');
  assert.equal((await raw('GET', '/api/sessions/' + source.id + '/patch')).status, 200);
  writeFileSync(join(source.worktree.path, 'big.txt'), ('a'.repeat(1023) + '\n').repeat(21 * 1024));
  const big = await raw('GET', '/api/sessions/' + source.id + '/patch');
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /20 MB/);
});

test('the new routes need the token and a local, same-origin request', async t => {
  const { app, base, raw, cookie, project, idleSession } = await setup(t);
  const source = await idleSession();
  const routes = [
    ['PATCH', '/api/projects/' + project.id, { check: null }], ['GET', '/api/sessions/' + source.id + '/check'],
    ['POST', '/api/sessions/' + source.id + '/check', {}], ['DELETE', '/api/sessions/' + source.id + '/check'],
    ['POST', '/api/sessions/' + source.id + '/pick', { picked: true }], ['POST', '/api/sessions/' + source.id + '/handoff', { provider: 'demo' }],
    ['GET', '/api/sessions/' + source.id + '/patch'], ['GET', '/api/sessions/' + source.id + '/brief']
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
  assert.equal((await raw('GET', '/api/sessions/' + source.id + '/check')).status, 200);
  assert.equal(git(project.path, 'status', '--porcelain'), '');
});
