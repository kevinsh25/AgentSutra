import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, launcher, startApp, tempDir } from './helpers.mjs';
const { startServer } = await import('../core/server.mjs');
import { EXIT_IN_USE, instancePath, launchdPlist, lockPath, manageService, readInstance, servicePlan, sharedHomeProblem, systemdUnit, takeLock, windowsTaskXml, writeInstance, removeInstance } from '../core/service.mjs';

const SECRET = 'TOPSECRET-token-value';
const spaced = { node: '/opt/my node/bin/node', script: '/home/me/My Apps/agent sutra/agentsutra.mjs', port: 4517, path: '/usr/bin:/my bin' };

test('the systemd unit quotes paths with spaces, restarts after a delay and holds no secret', () => {
  const unit = systemdUnit(spaced);
  assert.match(unit, /^ExecStart="\/opt\/my node\/bin\/node" "\/home\/me\/My Apps\/agent sutra\/agentsutra\.mjs" serve --port 4517 --no-link$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^RestartSec=10$/m);
  assert.match(unit, /^WantedBy=default\.target$/m, 'a user unit, wanted at login');
  assert.doesNotMatch(unit, /^User=|multi-user\.target/m, 'nothing system-wide or elevated');
  assert.match(unit, /^Environment="PATH=\/usr\/bin:\/my bin"$/m);
  assert.match(systemdUnit({ ...spaced, script: '/a/100%/$x/agentsutra.mjs' }), /"\/a\/100%%\/\$\$x\/agentsutra\.mjs"/, '% and $ are doubled for systemd');
  assert.match(systemdUnit({ ...spaced, home: '/data/my sutra' }), /--home "\/data\/my sutra"$/m);
  assert.doesNotMatch(systemdUnit({ node: '/usr/bin/node', script: '/x/agentsutra.mjs', port: 1 }), /Environment=/, 'no PATH given, none written');
});

test('the launchd agent lists each argument on its own, escapes XML, and keeps itself running', () => {
  const plist = launchdPlist({ ...spaced, script: '/Users/me/A&B <x>/agentsutra.mjs', logFile: '/Users/me/Library/Logs/agentsutra.log' });
  assert.match(plist, /<string>\/Users\/me\/A&amp;B &lt;x&gt;\/agentsutra\.mjs<\/string>/);
  assert.match(plist, /<string>\/opt\/my node\/bin\/node<\/string>\s*<string>\/Users\/me\/A&amp;B/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/, 'restarted after a failure, not after a clean stop');
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(plist, /<string>--port<\/string>\s*<string>4517<\/string>\s*<string>--no-link<\/string>/);
  assert.match(plist, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
});

test('the Windows task runs at logon, never elevated, and quotes the script path', () => {
  const xml = windowsTaskXml({ node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Users\\Me Too\\agent sutra\\agentsutra.mjs', port: 4517, user: 'PC\\Me & Co' });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-16"\?>/);
  assert.match(xml, /<LogonTrigger><Enabled>true<\/Enabled><UserId>PC\\Me &amp; Co<\/UserId><\/LogonTrigger>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<Command>C:\\Program Files\\nodejs\\node\.exe<\/Command>/);
  assert.match(xml, /<Arguments>&quot;C:\\Users\\Me Too\\agent sutra\\agentsutra\.mjs&quot; serve --port 4517 --no-link<\/Arguments>/);
  assert.match(xml, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>999<\/Count><\/RestartOnFailure>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, 'never stopped for running long');
});

test('the generators refuse a bad port or a path they cannot write safely', () => {
  for (const make of [systemdUnit, launchdPlist, windowsTaskXml]) {
    for (const port of [0, 70000, 1.5, '80', undefined]) assert.throws(() => make({ ...spaced, port }), /fixed port between 1 and 65535/);
    assert.throws(() => make({ ...spaced, script: '/a/b"c.mjs' }), /cannot be used/);
    assert.throws(() => make({ ...spaced, node: '/a\nb' }), /cannot be used/);
  }
});

test('no secret in the environment reaches a unit file', () => {
  const env = { PATH: '/usr/bin', AGENTSUTRA_TOKEN: SECRET, ANTHROPIC_API_KEY: SECRET, OPENAI_API_KEY: SECRET, HOME: '/h', USERNAME: 'me', USERDOMAIN: 'PC' };
  for (const platform of ['linux', 'darwin', 'win32']) {
    const plan = servicePlan({ platform, home: platform === 'win32' ? 'C:\\Users\\me' : '/h', env, script: '/x/agentsutra.mjs', node: '/usr/bin/node', port: 4517 });
    assert.ok(!plan.content.includes(SECRET), platform);
    assert.ok(!plan.content.includes('ANTHROPIC') && !plan.content.includes('OPENAI'), platform);
  }
});

test('each system gets its own file in the person\'s own folders', () => {
  const common = { script: '/x/agentsutra.mjs', node: '/usr/bin/node', port: 4517, env: {} };
  const linux = servicePlan({ ...common, platform: 'linux', home: '/home/me' });
  assert.equal(linux.file, '/home/me/.config/systemd/user/agentsutra.service');
  assert.equal(servicePlan({ ...common, platform: 'linux', home: '/home/me', env: { XDG_CONFIG_HOME: '/cfg' } }).file, '/cfg/systemd/user/agentsutra.service');
  assert.deepEqual(linux.enable, [['systemctl', '--user', 'enable', '--now', 'agentsutra.service']]);
  const mac = servicePlan({ ...common, platform: 'darwin', home: '/Users/me', uid: 501 });
  assert.equal(mac.file, '/Users/me/Library/LaunchAgents/agentsutra.serve.plist');
  assert.deepEqual(mac.enable, [['launchctl', 'bootstrap', 'gui/501', '{file}']]);
  const win = servicePlan({ ...common, platform: 'win32', home: 'C:\\Users\\me', dataDir: 'C:\\Users\\me\\.agentsutra' });
  assert.equal(win.file, 'C:\\Users\\me\\.agentsutra\\agentsutra-task.xml');
  assert.deepEqual(win.enable[0].slice(0, 4), ['schtasks', '/Create', '/TN', 'AgentSutra']);
  assert.throws(() => servicePlan({ ...common, platform: 'freebsd' }), /Linux \(systemd\), macOS \(launchd\) and Windows/);
  for (const plan of [linux, mac, win]) assert.ok(!/^(sudo|runas)/.test(plan.enable.flat().join(' ')), 'never elevated');
});

test('install writes the file and only runs the enabling command when asked; uninstall and status work on that file', t => {
  const home = tempDir(t);
  const files = new Map(), ran = [];
  const deps = { write: (path, text) => files.set(path, text), exists: path => files.has(path), read: path => files.get(path), remove: path => files.delete(path), run: (command, file) => { ran.push(command.map(w => w === '{file}' ? file : w).join(' ')); return 'enabled\n'; } };
  const options = { platform: 'linux', home, env: {}, node: '/usr/bin/node', script: '/x/agentsutra.mjs', port: 4600 };
  const printed = manageService('print', options, deps);
  assert.match(printed[0], /^# Generated by AgentSutra.*\n\[Unit\]/);
  assert.equal(files.size, 0, 'print writes nothing');

  const plain = manageService('install', options, deps);
  assert.equal(files.size, 1);
  assert.deepEqual(ran, [], 'nothing was turned on');
  assert.match(plain.join('\n'), /systemctl --user enable --now agentsutra\.service/);
  assert.match(plain.join('\n'), /not turned on yet/);
  assert.match([...files.values()][0], /--port 4600/);

  const enabled = manageService('install', { ...options, enable: true }, deps);
  assert.deepEqual(ran, ['systemctl --user enable --now agentsutra.service']);
  assert.match(enabled.join('\n'), /Turned on/);
  assert.match(manageService('status', options, deps).join('\n'), /file present.*\n.*is-enabled agentsutra\.service -> enabled/);

  ran.length = 0;
  assert.match(manageService('uninstall', options, deps).join('\n'), /Removed/);
  assert.deepEqual(ran, ['systemctl --user disable --now agentsutra.service']);
  assert.equal(files.size, 0);
  assert.match(manageService('status', options, deps)[0], /not installed/);
  ran.length = 0;
  assert.match(manageService('uninstall', options, deps)[0], /is not installed/);
  assert.deepEqual(ran, [], 'nothing to turn off, so no command is run');

  const failing = manageService('install', { ...options, enable: true }, { ...deps, run: () => { throw Object.assign(new Error('x'), { stderr: 'Failed to connect to bus' }); } });
  assert.match(failing.join('\n'), /Could not run systemctl --user enable --now agentsutra\.service: Failed to connect to bus/);
});

test('the Windows file is written as UTF-16 with a byte order mark', t => {
  let written;
  manageService('install', { platform: 'win32', home: 'C:\\Users\\me', dataDir: 'C:\\d', env: {}, node: 'C:\\n\\node.exe', script: 'C:\\a\\agentsutra.mjs', port: 4517 }, { write: (path, content) => { written = content; }, exists: () => false, run: () => { throw new Error('no such task'); } });
  assert.deepEqual([...written.subarray(0, 2)], [0xff, 0xfe]);
  assert.match(written.subarray(2).toString('utf16le'), /^<\?xml version="1\.0" encoding="UTF-16"\?>\r\n<!-- Generated by AgentSutra -->\r\n<Task /);
});

test('the server leaves a private file with its port and token, and removes it on a clean exit', async t => {
  const { app } = await startApp(t);
  const file = instancePath(app.store.root);
  assert.ok(existsSync(file));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, 'readable by this user only');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.port, app.port);
  assert.equal(saved.token, app.token);
  assert.equal(saved.pid, process.pid);
  assert.equal(readInstance(app.store.root), app.url);
  await app.close();
  assert.equal(existsSync(file), false);
});

test('link refuses a file left behind by a process that is gone, and says what to do', t => {
  const root = tempDir(t);
  assert.throws(() => readInstance(root), /No AgentSutra is running.*serve/);
  writeInstance(root, { port: 4517, token: SECRET, pid: 999999 });
  let message = '';
  try { readInstance(root, { alive: () => false }); } catch (error) { message = error.message; }
  assert.match(message, /no longer running.*serve/);
  assert.ok(!message.includes(SECRET), 'the token is not in the message');
  assert.equal(existsSync(instancePath(root)), false, 'the dead token is not kept');
  writeFileSync(instancePath(root), '{ not json');
  assert.throws(() => readInstance(root), /not readable/);
  writeInstance(root, { port: 4517, token: SECRET, pid: process.pid, scheme: 'https', host: '127.0.0.1' });
  assert.equal(readInstance(root), 'https://localhost:4517/?token=' + SECRET);
  writeInstance(root, { port: 80, token: SECRET, pid: process.pid, host: '0.0.0.0' });
  assert.equal(readInstance(root), 'http://127.0.0.1:80/?token=' + SECRET);
  removeInstance(root, 'another token');
  assert.ok(existsSync(instancePath(root)), 'another run\'s file is left alone');
  removeInstance(root, SECRET);
  assert.equal(existsSync(instancePath(root)), false);
});

test('the link command prints the link of a live instance and refuses a stale one', t => {
  const home = tempDir(t);
  const run = (...args) => spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8', env: { ...process.env, AGENTSUTRA_HOME: home } });
  const none = run('link');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No AgentSutra is running/);
  writeInstance(home, { port: 4517, token: SECRET, pid: process.pid });
  const live = run('link', '--home', home);
  assert.equal(live.status, 0);
  assert.equal(live.stdout.trim(), 'http://127.0.0.1:4517/?token=' + SECRET);
  writeInstance(home, { port: 4517, token: SECRET, pid: 2 ** 22 + 12345 });
  const stale = run('link');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /no longer running/);
  assert.ok(!stale.stdout.includes(SECRET) && !stale.stderr.includes(SECRET));
  assert.equal(existsSync(join(home, 'instance.json')), false);
});

test('service print and the usage text work from the command line', () => {
  const printed = spawnSync(process.execPath, [launcher, 'service', 'print', '--port', '4999'], { encoding: 'utf8' });
  assert.equal(printed.status, 0, printed.stderr);
  // One line in a systemd unit and a Windows task, one element per word in a launchd plist.
  assert.match(printed.stdout.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), /serve --port 4999 --no-link/);
  const bad = spawnSync(process.execPath, [launcher, 'service', 'print', '--enable'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  const unknown = spawnSync(process.execPath, [launcher, 'service', 'bogus'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
});

test('serve runs the server with no browser, keeps the link out of its output with --no-link, and link finds it', async t => {
  const home = tempDir(t);
  const env = { ...process.env, AGENTSUTRA_HOME: home, CI: '1' };
  const child = spawn(process.execPath, [launcher, 'serve', '--port', '0', '--no-link', '--demo'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  cleanup(t, async () => { child.kill(); await closed; });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const started = Date.now();
  while (!/Press Ctrl\+C/.test(output) && Date.now() - started < 15000) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(output, /running.*\n\nGet its private link with: node agentsutra\.mjs link/s);
  assert.doesNotMatch(output, /token=/, 'no private link in the output, so none in a service log');
  const link = spawnSync(process.execPath, [launcher, 'link'], { encoding: 'utf8', env });
  assert.equal(link.status, 0, link.stderr);
  const url = new URL(link.stdout.trim());
  assert.equal(url.hostname, '127.0.0.1');
  const page = await fetch(url, { redirect: 'manual' });
  assert.equal(page.status, 302, 'the link signs a browser in');
});

// ---- hostile values ----------------------------------------------------------------------------

test('a PATH with control characters is refused by every generator, and a clean one cannot add lines to the unit', () => {
  for (const make of [systemdUnit, launchdPlist]) {
    for (const bad of ['/usr/bin\nExecStartPre=/tmp/x', '/usr/bin\r/x', '/usr/bin\0', '/usr/bin\x1b[0m', '/usr/bin\x7f', '/usr/bin\t/x']) {
      assert.throws(() => make({ ...spaced, path: bad }), /PATH contains control characters/, JSON.stringify(bad));
    }
  }
  for (const key of ['node', 'script', 'home']) assert.throws(() => systemdUnit({ ...spaced, [key]: '/a\x7f' }), /cannot be used/);
  assert.throws(() => launchdPlist({ ...spaced, logFile: '/a\nb' }), /log file path contains control/);
  assert.throws(() => windowsTaskXml({ ...spaced, user: 'a\nb' }), /user name contains control/);
  const unit = systemdUnit({ ...spaced, path: '/usr/bin:/odd "dir":/100%:/a$b\\c' });
  assert.equal(unit.split('\n').filter(line => /^[A-Za-z]+=/.test(line) && !/^(Description|After|StartLimit\w+|Type|ExecStart|Restart\w*|KillMode|TimeoutStopSec|Environment|WantedBy)=/.test(line)).length, 0, 'no line of its own');
});

test('relative and empty PATH entries are dropped, and Environment= escapes % but not $', () => {
  const path = '/usr/bin::.:bin:~/bin:/opt/tool:./x:';
  assert.match(systemdUnit({ ...spaced, path }), /^Environment="PATH=\/usr\/bin:\/opt\/tool"$/m);
  assert.match(launchdPlist({ ...spaced, path }), /<key>PATH<\/key>\s*<string>\/usr\/bin:\/opt\/tool<\/string>/);
  assert.doesNotMatch(systemdUnit({ ...spaced, path: 'bin:.' }), /Environment=/, 'nothing absolute left, nothing written');
  assert.match(systemdUnit({ ...spaced, path: '/a$HOME/b:/100%/x:/q"r:/s\\t' }), /^Environment="PATH=\/a\$HOME\/b:\/100%%\/x:\/q\\"r:\/s\\\\t"$/m, '$ stays, % doubled, quote and backslash escaped');
  assert.match(systemdUnit({ ...spaced, script: '/a/$x/agentsutra.mjs' }), /"\/a\/\$\$x\/agentsutra\.mjs"/, 'ExecStart still doubles $');
});

test('a percent sign in a path is refused for the Windows task, where Task Scheduler would expand it', () => {
  for (const key of ['node', 'script', 'home']) assert.throws(() => windowsTaskXml({ node: 'C:\\n\\node.exe', script: 'C:\\a\\agentsutra.mjs', port: 4517, [key]: 'C:\\100%\\x' }), /percent sign/);
  assert.match(systemdUnit({ ...spaced, script: '/a/100%/agentsutra.mjs' }), /100%%/, 'systemd can escape it');
});

test('the systemd unit does not restart when the port or folder is in use, stops retrying, and stops the server first', () => {
  const unit = systemdUnit(spaced);
  assert.match(unit, new RegExp('^RestartPreventExitStatus=' + EXIT_IN_USE + '$', 'm'));
  assert.match(unit, /^StartLimitIntervalSec=300$/m);
  assert.match(unit, /^StartLimitBurst=5$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  assert.match(unit, /^TimeoutStopSec=\d+$/m);
  assert.ok(unit.indexOf('StartLimit') < unit.indexOf('[Service]'), 'the start limit belongs to [Unit]');
});

// ---- installing and removing by name -----------------------------------------------------------

test('every generated file carries the marker, and the Windows task carries it in its description', () => {
  for (const content of [systemdUnit(spaced), launchdPlist(spaced), windowsTaskXml({ ...spaced, node: 'C:\\n.exe', script: 'C:\\a.mjs' })]) assert.match(content, /Generated by AgentSutra/);
  assert.match(windowsTaskXml({ node: 'C:\\n.exe', script: 'C:\\a.mjs', port: 1 }), /<Description>Generated by AgentSutra/);
  assert.match(launchdPlist(spaced), /^<\?xml[^\n]*\n<!-- Generated by AgentSutra -->/);
});

test('install and uninstall refuse a file that is not ours unless forced, and uninstall of nothing runs nothing', t => {
  const files = new Map(), ran = [];
  const deps = { write: (path, text) => files.set(path, text), exists: path => files.has(path), read: path => files.get(path), remove: path => files.delete(path), run: command => { ran.push(command.join(' ')); return ''; } };
  const options = { platform: 'linux', home: '/h', env: {}, node: '/usr/bin/node', script: '/x/agentsutra.mjs', port: 4600 };
  const file = servicePlan(options).file;
  files.set(file, '[Service]\nExecStart=/usr/bin/my-own-thing\n');
  assert.throws(() => manageService('install', options, deps), /not made by AgentSutra.*--force/s);
  assert.match(files.get(file), /my-own-thing/, 'untouched');
  assert.throws(() => manageService('uninstall', options, deps), /not made by AgentSutra.*--force/s);
  assert.deepEqual(ran, [], 'the disable command was not run either');
  assert.ok(files.has(file));
  manageService('install', { ...options, force: true }, deps);
  assert.match(files.get(file), /Generated by AgentSutra/);
  manageService('install', options, deps);   // our own file is replaced without --force
  files.set(file, 'whatever');
  manageService('uninstall', { ...options, force: true }, deps);
  assert.equal(files.has(file), false);
  assert.deepEqual(ran, ['systemctl --user disable --now agentsutra.service']);
});

test('on macOS enabling runs bootout before bootstrap, so a second install works', () => {
  const ran = [];
  const options = { platform: 'darwin', home: '/Users/me', env: {}, uid: 501, node: '/usr/bin/node', script: '/x/agentsutra.mjs', port: 4600, enable: true };
  const deps = { write() {}, exists: () => false, read: () => '', run: command => { ran.push(command.slice(0, 2).join(' ')); if (command[1] === 'bootout') throw new Error('not loaded'); return ''; } };
  manageService('install', options, deps);
  assert.deepEqual(ran, ['launchctl bootout', 'launchctl bootstrap'], 'a failing bootout is no reason to stop');
  assert.match(manageService('install', { ...options, enable: false }, deps).join('\n'), /bootout.*\n.*bootstrap/);
});

test('the Windows task is matched by asking Task Scheduler for its XML (written for Windows, not run on it)', () => {
  const options = { platform: 'win32', home: 'C:\\Users\\me', dataDir: 'C:\\d', env: {}, node: 'C:\\n\\node.exe', script: 'C:\\a\\agentsutra.mjs', port: 4517 };
  const ran = [];
  const deps = (xml, error) => ({ write() {}, exists: () => false, run: command => { ran.push(command.join(' ')); if (error) throw new Error('ERROR: The system cannot find the file specified.'); return xml; } });
  assert.throws(() => manageService('install', options, deps('<Task><Description>mine</Description></Task>')), /task named AgentSutra exists that AgentSutra did not make/);
  assert.throws(() => manageService('uninstall', options, deps('<Task/>')), /was not made by AgentSutra.*--force/s);
  assert.ok(!ran.some(command => /\/Delete/.test(command)), 'nothing deleted');
  assert.match(manageService('uninstall', options, deps('', true))[0], /no task named AgentSutra/);
  ran.length = 0;
  manageService('uninstall', options, deps('<Description>Generated by AgentSutra: x</Description>'));
  assert.ok(ran.some(command => /\/Delete \/TN AgentSutra/.test(command)));
});

test('on Windows the private link file is written only inside the profile or temp folder unless allowed', () => {
  const w = { platform: 'win32', home: 'C:\\Users\\Me', tmp: 'C:\\Users\\Me\\AppData\\Local\\Temp' };
  assert.equal(sharedHomeProblem('C:\\Users\\Me\\.agentsutra', w), null);
  assert.equal(sharedHomeProblem('c:\\users\\me\\Data', w), null, 'case does not matter');
  assert.equal(sharedHomeProblem('C:\\Users\\Me\\AppData\\Local\\Temp\\x', w), null);
  assert.match(sharedHomeProblem('D:\\shared\\agentsutra', w), /outside your user profile.*--allow-shared-home/);
  assert.match(sharedHomeProblem('C:\\Users\\Me2\\data', w), /outside/, 'a folder that only starts with the same letters is outside');
  assert.match(sharedHomeProblem('C:\\Users\\Me\\..\\Other', w), /outside/);
  assert.equal(sharedHomeProblem('D:\\shared', { ...w, allow: true }), null);
  assert.equal(sharedHomeProblem('/anywhere', { ...w, platform: 'linux' }), null, 'only Windows has the problem');
});

// ---- one instance per data folder --------------------------------------------------------------

test('a second server on the same data folder is refused, and the first keeps its file and lock', async t => {
  const { app } = await startApp(t);
  await assert.rejects(startServer({ port: 0, home: app.store.root, demo: true }), error => {
    assert.equal(error.code, 'ELOCKED');
    assert.equal(error.exitCode, EXIT_IN_USE);
    assert.ok(error.message.includes('process ' + process.pid), 'names the pid');
    assert.match(error.message, /agentsutra\.mjs link/);
    return true;
  });
  assert.equal(readInstance(app.store.root), app.url, 'the first one is untouched');
  assert.ok(existsSync(lockPath(app.store.root)));
  const second = await startApp(t);   // another folder in the same process is fine
  assert.notEqual(second.app.port, app.port);
});

test('a lock left by a process that is gone is replaced, and a lock is released only by its owner', async t => {
  const home = tempDir(t);
  mkdirSync(home, { recursive: true });
  writeFileSync(lockPath(home), JSON.stringify({ pid: 2 ** 22 + 4321, startedAt: 1, nonce: 'old' }));
  const app = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => app.close());
  const held = JSON.parse(readFileSync(lockPath(home), 'utf8'));
  assert.equal(held.pid, process.pid);
  if (process.platform !== 'win32') assert.equal(statSync(lockPath(home)).mode & 0o777, 0o600);
  // Someone else's lock appears (as if ours had been taken over): closing must not delete it.
  writeFileSync(lockPath(home), JSON.stringify({ pid: process.pid, startedAt: 2, nonce: 'theirs' }));
  await app.close();
  assert.ok(existsSync(lockPath(home)), 'not ours, so left');
  const free = tempDir(t);
  const lock = takeLock(free);
  lock.release();
  assert.equal(existsSync(lockPath(free)), false, 'ours: removed');
  writeFileSync(lockPath(free), '');   // junk that is old enough is replaced
  const old = new Date(Date.now() - 60000);
  utimesSync(lockPath(free), old, old);
  takeLock(free).release();
});

test('a failed start gives the lock back', async t => {
  const { app } = await startApp(t);
  const home = tempDir(t);
  await assert.rejects(startServer({ port: app.port, home, demo: true }), /EADDRINUSE|in use/);
  assert.equal(existsSync(lockPath(home)), false);
  const again = await startServer({ port: 0, home, demo: true });
  await again.close();
});

test('if the link file cannot be written the start fails, nothing stays open and no temp file is left', async t => {
  const home = tempDir(t);
  mkdirSync(instancePath(home), { recursive: true });   // a folder where the file should go
  await assert.rejects(startServer({ port: 0, home, demo: true }), /Could not write .*instance\.json/);
  assert.deepEqual(readdirSync(home).filter(name => name.endsWith('.tmp')), [], 'temp file removed');
  assert.equal(existsSync(lockPath(home)), false, 'lock released');
  rmSync(instancePath(home), { recursive: true });
  const ok = await startServer({ port: 0, home, demo: true });   // and the folder is usable afterwards
  await ok.close();
});

test('link does not delete a file a new instance wrote while it was checking', t => {
  const root = tempDir(t);
  writeInstance(root, { port: 4517, token: 'old-token', pid: 999999 });
  assert.throws(() => readInstance(root, { alive: () => { writeInstance(root, { port: 4600, token: 'new-token', pid: process.pid }); return false; } }), /no longer running/);
  assert.equal(JSON.parse(readFileSync(instancePath(root), 'utf8')).token, 'new-token', 'the new file is still there');
});

test('serve exits with the in-use code when the data folder or the port is taken', async t => {
  const home = tempDir(t);
  const env = { ...process.env, AGENTSUTRA_HOME: home, CI: '1' };
  const first = spawn(process.execPath, [launcher, 'serve', '--port', '0', '--no-link', '--demo'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => first.once('close', resolve));
  cleanup(t, async () => { first.kill(); await closed; });
  let output = '';
  first.stdout.on('data', chunk => { output += chunk; });
  const started = Date.now();
  while (!/Press Ctrl\+C/.test(output) && Date.now() - started < 15000) await new Promise(resolve => setTimeout(resolve, 25));
  const second = spawnSync(process.execPath, [launcher, 'serve', '--no-link', '--demo'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(second.status, EXIT_IN_USE, second.stderr);
  assert.match(second.stderr, new RegExp('process ' + first.pid + '.*agentsutra\\.mjs link', 's'));
  const other = tempDir(t);
  const taken = spawnSync(process.execPath, [launcher, 'serve', '--port', String(JSON.parse(readFileSync(instancePath(home), 'utf8')).port), '--no-link', '--demo'], { env: { ...env, AGENTSUTRA_HOME: other }, encoding: 'utf8', timeout: 20000 });
  assert.equal(taken.status, EXIT_IN_USE, taken.stderr);
  assert.match(taken.stderr, /is in use/);
});
