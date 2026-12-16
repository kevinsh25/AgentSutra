// Run AgentSutra in the background: the unit files for a per-user service, and the small file a
// running server leaves so `agentsutra link` can find it. Nothing here is elevated or system-wide.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { writeAtomic } from './util.mjs';

export const SERVICE_NAME = 'agentsutra';
export const LABEL = 'agentsutra.serve';
export const TASK = 'AgentSutra';
export const DEFAULT_PORT = 4517;

// ---- the running instance ---------------------------------------------------------------------
// instance.json in the data folder holds the port and the private token. It is as sensitive as the
// link itself: it is written with mode 0600, removed on a clean exit, and never logged or printed
// except as the link that `agentsutra link` hands to the person who asked for it.
export const instancePath = root => path.join(root, 'instance.json');
export const dataHome = (env = process.env, home = homedir()) => path.resolve(env.AGENTSUTRA_HOME || path.join(home, '.agentsutra'));

export function writeInstance(root, { port, token, scheme = 'http', host = '127.0.0.1', pid = process.pid }) {
  writeAtomic(instancePath(root), JSON.stringify({ pid, port, token, scheme, host, startedAt: Date.now() }), 0o600);
}
export function removeInstance(root, token) {
  try {
    if (JSON.parse(readFileSync(instancePath(root), 'utf8')).token === token) rmSync(instancePath(root), { force: true });   // not another run's file
  } catch { /* nothing there */ }
}
export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
// The private link of the running instance. Throws an Error that says what to do when there is none.
export function readInstance(root, { alive = pidAlive } = {}) {
  const file = instancePath(root);
  if (!existsSync(file)) throw new Error('No AgentSutra is running in ' + root + '. Start one with: node agentsutra.mjs serve');
  let info;
  try { info = JSON.parse(readFileSync(file, 'utf8')); } catch { info = null; }
  if (!info || !Number.isInteger(info.pid) || !Number.isInteger(info.port) || typeof info.token !== 'string') {
    throw new Error('The file ' + file + ' is not readable. Delete it and start AgentSutra again with: node agentsutra.mjs serve');
  }
  if (!alive(info.pid)) {
    rmSync(file, { force: true });   // left behind by a crash: the token in it is dead, so do not keep it around
    throw new Error('The AgentSutra that wrote this file (process ' + info.pid + ') is no longer running. Start it again with: node agentsutra.mjs serve');
  }
  const shown = info.host === '::1' ? '[::1]' : info.host === '0.0.0.0' ? '127.0.0.1' : info.host;
  return (info.scheme === 'https' ? 'https://localhost' : 'http://' + shown) + ':' + info.port + '/?token=' + info.token;
}

// ---- unit files -------------------------------------------------------------------------------
function check(options) {
  const { node, script, port } = options;
  for (const [name, value] of [['node', node], ['script', script], ['home', options.home]]) {
    if (value !== undefined && (typeof value !== 'string' || !value || /[\0-\x1f"]/.test(value))) throw new Error('The ' + name + ' path cannot be used in a service file.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a fixed port between 1 and 65535 with --port.');
}
// What the background instance runs. --no-link keeps the private link out of the service's log.
export const serveArgs = ({ script, port, home }) => [script, 'serve', '--port', String(port), '--no-link', ...(home ? ['--home', home] : [])];

const xml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// systemd: words with anything unusual are double-quoted, and % and $ are doubled.
const unitWord = word => /^[\w@%+=:,./-]+$/.test(word) && !/%/.test(word) ? word : '"' + word.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$') + '"';

export function systemdUnit(options) {
  check(options);
  const { node, path: PATH } = options;
  return ['[Unit]', 'Description=AgentSutra, local app for running coding agents', 'After=network.target', '',
    '[Service]', 'Type=simple', 'ExecStart=' + [node, ...serveArgs(options)].map(unitWord).join(' '),
    'Restart=on-failure', 'RestartSec=10',
    ...(PATH ? ['Environment=' + unitWord('PATH=' + PATH)] : []), '',
    '[Install]', 'WantedBy=default.target', ''].join('\n');
}

export function launchdPlist(options) {
  check(options);
  const { node, path: PATH, logFile } = options;
  const strings = list => list.map(item => '    <string>' + xml(item) + '</string>').join('\n');
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', '<dict>',
    '  <key>Label</key>', '  <string>' + LABEL + '</string>',
    '  <key>ProgramArguments</key>', '  <array>', strings([node, ...serveArgs(options)]), '  </array>',
    '  <key>RunAtLoad</key>', '  <true/>',
    '  <key>KeepAlive</key>', '  <dict>', '    <key>SuccessfulExit</key>', '    <false/>', '  </dict>',
    '  <key>ThrottleInterval</key>', '  <integer>10</integer>',
    ...(PATH ? ['  <key>EnvironmentVariables</key>', '  <dict>', '    <key>PATH</key>', '    <string>' + xml(PATH) + '</string>', '  </dict>'] : []),
    ...(logFile ? ['  <key>StandardOutPath</key>', '  <string>' + xml(logFile) + '</string>', '  <key>StandardErrorPath</key>', '  <string>' + xml(logFile) + '</string>'] : []),
    '</dict>', '</plist>', ''].join('\n');
}

// Task Scheduler wants the whole command line as one string, so each part that needs it is quoted.
const winWord = word => /[\s]/.test(word) ? '"' + word + '"' : word;
export function windowsTaskXml(options) {
  check(options);
  const { node } = options;
  return ['<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo><Description>AgentSutra, local app for running coding agents</Description></RegistrationInfo>',
    '  <Triggers><LogonTrigger><Enabled>true</Enabled>' + (options.user ? '<UserId>' + xml(options.user) + '</UserId>' : '') + '</LogonTrigger></Triggers>',
    '  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author"><Exec>',
    '    <Command>' + xml(node) + '</Command>',
    '    <Arguments>' + xml(serveArgs(options).map(winWord).join(' ')) + '</Arguments>',
    '  </Exec></Actions>',
    '</Task>', ''].join('\n');
}

// Where the unit goes and the commands that turn it on, off and ask about it, for one system.
export function servicePlan({ platform = process.platform, home = homedir(), env = process.env, node = process.execPath, script, port = DEFAULT_PORT, dataDir, uid = process.getuid?.() ?? 0, user } = {}) {
  const customHome = env.AGENTSUTRA_HOME ? path.resolve(env.AGENTSUTRA_HOME) : undefined;
  const base = { node, script, port, home: customHome, path: env.PATH || env.Path };
  if (platform === 'linux') {
    const file = path.posix.join(env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : path.posix.join(home, '.config'), 'systemd/user', SERVICE_NAME + '.service');
    return { platform, label: 'systemd user unit', file, content: systemdUnit(base),
      enable: [['systemctl', '--user', 'enable', '--now', SERVICE_NAME + '.service']],
      disable: [['systemctl', '--user', 'disable', '--now', SERVICE_NAME + '.service']],
      status: [['systemctl', '--user', 'is-enabled', SERVICE_NAME + '.service'], ['systemctl', '--user', 'is-active', SERVICE_NAME + '.service']] };
  }
  if (platform === 'darwin') {
    const target = 'gui/' + uid;
    return { platform, label: 'launchd agent', file: path.posix.join(home, 'Library/LaunchAgents', LABEL + '.plist'),
      content: launchdPlist({ ...base, logFile: path.posix.join(home, 'Library/Logs/agentsutra.log') }),
      enable: [['launchctl', 'bootstrap', target, '{file}']], disable: [['launchctl', 'bootout', target + '/' + LABEL]],
      status: [['launchctl', 'print', target + '/' + LABEL]] };
  }
  if (platform === 'win32') {
    return { platform, label: 'Task Scheduler task', file: path.win32.join(dataDir || path.win32.join(home, '.agentsutra'), 'agentsutra-task.xml'),
      content: windowsTaskXml({ ...base, user: user || (env.USERDOMAIN && env.USERNAME ? env.USERDOMAIN + '\\' + env.USERNAME : env.USERNAME) }), utf16: true,
      enable: [['schtasks', '/Create', '/TN', TASK, '/XML', '{file}', '/F'], ['schtasks', '/Run', '/TN', TASK]], disable: [['schtasks', '/Delete', '/TN', TASK, '/F']],
      status: [['schtasks', '/Query', '/TN', TASK, '/FO', 'LIST']] };
  }
  throw new Error('Background service files are made for Linux (systemd), macOS (launchd) and Windows (Task Scheduler). This system is ' + platform + '. Run "node agentsutra.mjs serve" under your own supervisor instead.');
}

const shown = (command, file) => command.map(word => word === '{file}' ? file : /[\s"]/.test(word) ? '"' + word + '"' : word).join(' ');
const real = (command, file) => { const [name, ...args] = command.map(word => word === '{file}' ? file : word); return execFileSync(name, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }); };
const failure = error => (error.stderr || error.stdout || error.message || '').toString().trim().split('\n').slice(-3).join(' ');

// install, uninstall, status or print. Returns the lines to show. `run` and `fs` can be replaced in tests.
export function manageService(action, options = {}, { run = real, write = writeAtomic, remove = path => rmSync(path, { force: true }), exists = existsSync } = {}) {
  const plan = servicePlan(options);
  const file = plan.file;
  const lines = [];
  if (action === 'print') return [plan.content.trimEnd()];
  if (action === 'install') {
    if (options.script === undefined) throw new Error('Missing the path of agentsutra.mjs.');
    write(file, plan.utf16 ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(plan.content.replace(/\n/g, '\r\n'), 'utf16le')]) : plan.content, 0o644);
    lines.push('Wrote the ' + plan.label + ' to ' + file + '.', 'It runs ' + options.node + ' ' + options.script + ' serve on port ' + options.port + ' and starts again 10 seconds after a failure.');
    if (options.enable) {
      for (const command of plan.enable) {
        try { run(command, file); } catch (error) { lines.push('Could not run ' + shown(command, file) + ': ' + failure(error), 'Run it yourself once that is fixed.'); return lines; }
      }
      lines.push('Turned on. It starts at every login. Get its private link with: node ' + options.script + ' link');
    } else {
      lines.push('It is not turned on yet. To start it now and at every login, run:', ...plan.enable.map(command => '  ' + shown(command, file)), 'Or run this command again with --enable.');
    }
    return lines;
  }
  if (action === 'uninstall') {
    if (!exists(file)) lines.push('The ' + plan.label + ' is not installed (' + file + ' does not exist).');
    for (const command of plan.disable) {
      try { run(command, file); } catch (error) { if (exists(file)) lines.push('Could not run ' + shown(command, file) + ': ' + failure(error)); }
    }
    if (exists(file)) { remove(file); lines.push('Removed ' + file + '.'); }
    return lines;
  }
  if (action === 'status') {
    lines.push(plan.label + ': ' + (exists(file) ? 'file present at ' + file : 'not installed (no file at ' + file + ')'));
    if (exists(file)) {
      for (const command of plan.status) {
        try { lines.push('  ' + shown(command, file) + ' -> ' + run(command, file).trim().split('\n').slice(0, plan.platform === 'win32' ? 12 : 1).join('\n      ')); }
        catch (error) { lines.push('  ' + shown(command, file) + ' -> ' + (failure(error) || 'failed')); }
      }
    }
    return lines;
  }
  throw new Error('Use service install, uninstall, status or print.');
}
