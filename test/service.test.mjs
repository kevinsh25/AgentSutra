import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, launcher, startApp, tempDir } from './helpers.mjs';
import { instancePath, launchdPlist, manageService, readInstance, servicePlan, systemdUnit, windowsTaskXml, writeInstance, removeInstance } from '../core/service.mjs';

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
  const deps = { write: (path, text) => files.set(path, text), exists: path => files.has(path), remove: path => files.delete(path), run: (command, file) => { ran.push(command.map(w => w === '{file}' ? file : w).join(' ')); return 'enabled\n'; } };
  const options = { platform: 'linux', home, env: {}, node: '/usr/bin/node', script: '/x/agentsutra.mjs', port: 4600 };
  const printed = manageService('print', options, deps);
  assert.match(printed[0], /^\[Unit\]/);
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
  assert.match(manageService('uninstall', options, deps)[0], /is not installed/);

  const failing = manageService('install', { ...options, enable: true }, { ...deps, run: () => { throw Object.assign(new Error('x'), { stderr: 'Failed to connect to bus' }); } });
  assert.match(failing.join('\n'), /Could not run systemctl --user enable --now agentsutra\.service: Failed to connect to bus/);
});

test('the Windows file is written as UTF-16 with a byte order mark', t => {
  let written;
  manageService('install', { platform: 'win32', home: 'C:\\Users\\me', dataDir: 'C:\\d', env: {}, node: 'C:\\n\\node.exe', script: 'C:\\a\\agentsutra.mjs', port: 4517 }, { write: (path, content) => { written = content; }, exists: () => false });
  assert.deepEqual([...written.subarray(0, 2)], [0xff, 0xfe]);
  assert.match(written.subarray(2).toString('utf16le'), /^<\?xml version="1\.0" encoding="UTF-16"\?>\r\n<Task /);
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
  assert.match(printed.stdout, /serve --port 4999 --no-link/);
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
