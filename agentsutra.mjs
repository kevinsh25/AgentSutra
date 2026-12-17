#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, options, render, clients } from './cli/manifest.mjs';
import { probe } from './cli/probe.mjs';

const usage = `AgentSutra • run your coding agents side by side

  node agentsutra.mjs ui     [--port N] [--host H] [--no-open] [--demo]
  node agentsutra.mjs serve  [--port N] [--home DIR] [--no-link] [--allow-shared-home]   same server with no browser, for running in the background
                             (exit code 75: the port or the data folder is already in use)
  node agentsutra.mjs link   [--home DIR]                           print the private link of the running background instance
  node agentsutra.mjs service install|uninstall|status|print [--port N] [--enable] [--force]   start it at login, see docs/automations.md
  node agentsutra.mjs ui     --remote (--public-host NAME [--tunnel-port N] | --tls-cert FILE --tls-key FILE)   reach it from a phone, see docs/remote.md

The Studio task board (patch handoffs and review briefs):

  node agentsutra.mjs studio --demo
  node agentsutra.mjs studio <project> [--config profiles.local.json] [--manifest servers.local.json]
    [--parallel 2] [--timeout 900] [--port 0] [--ollama MODEL]

Local MCP servers, one manifest for every agent:

  node agentsutra.mjs check  <manifest>
  node agentsutra.mjs probe  <manifest> [--json]
  node agentsutra.mjs export <manifest> ${Object.keys(clients).join('|')}
  node agentsutra.mjs run    <manifest> <server>

Fold the original Go catalogue (~/.mcp_orchestrator) into a manifest, reversibly, see docs/catalogue.md:

  node agentsutra.mjs catalogue preview [--from DIR] [--manifest FILE] [--json]
  node agentsutra.mjs catalogue import  [--from DIR] [--manifest FILE] [--only NAME,...] [--replace]
  node agentsutra.mjs catalogue undo    [--manifest FILE] [--force]
  node agentsutra.mjs catalogue diff    TARGET --settings FILE [--manifest FILE] [--json]

The app starts agents that can edit files and run commands with your permissions.
Check and export only read the manifest. Probe and run execute trusted commands.
Catalogue preview and diff write nothing. Import writes only the manifest, after a backup, with new entries disabled.`;

async function ui(args, serving = false) {
  const options = { open: !serving };
  let printLink = true;
  const remoteFlags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--no-open') options.open = false;
    else if (arg === '--demo') options.demo = true;
    else if (arg === '--allow-shared-home') options.allowSharedHome = true;
    else if (serving && arg === '--no-link') printLink = false;
    else if (arg === '--home' && args[i + 1]) options.home = args[++i];
    else if (arg === '--port' && /^\d+$/.test(args[i + 1] || '')) options.port = Number(args[++i]);
    else if (arg === '--host' && args[i + 1]) options.host = args[++i];
    else if (arg === '--remote') remoteFlags.remote = true;
    else if (['--public-host', '--tls-cert', '--tls-key'].includes(arg) && args[i + 1]) remoteFlags[arg.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = args[++i];
    else if (arg === '--tunnel-port' && /^\d+$/.test(args[i + 1] || '')) options.tunnelPort = Number(args[++i]);
    else throw new Error(usage);
  }
  const { remoteFromFlags } = await import('./core/remote.mjs');
  const remote = remoteFromFlags({ ...remoteFlags, host: options.host });   // refuses before anything starts
  if (remote) options.remote = remote;
  if (options.tunnelPort !== undefined && !remote?.publicHost) throw new Error('--tunnel-port only works together with --remote --public-host.');
  const { startServer } = await import('./core/server.mjs');
  let app;
  try {
    app = await startServer(options);
  } catch (error) {
    if (error.code !== 'EADDRINUSE' || error.tunnel) throw error;
    // A tunnel is set up once against fixed ports, so with a public host the ports never move by themselves.
    if (options.port || options.remote?.publicHost) throw Object.assign(new Error('Port ' + (options.port ?? 4517) + ' is in use. Choose another with --port.'), { exitCode: 75 });
    app = await startServer({ ...options, port: 0 });
  }
  console.log('AgentSutra is running' + (serving ? ' in the background mode' : '') + '.\n\n' + (printLink ? '  ' + app.url + '\n\nThis link is private to this run. ' : 'Get its private link with: node agentsutra.mjs link\n\n') + 'Press Ctrl+C to stop.');
  if (app.remote) {
    const where = app.remote.publicHost ? 'https://' + app.remote.publicHost + '/pair' : 'the https address of this computer, path /pair';
    if (app.tunnelPort) console.log('\nPoint the tunnel or proxy for https://' + app.remote.publicHost + ' at http://127.0.0.1:' + app.tunnelPort + ' and have it pass the Host header through unchanged.\nThat port is only for the tunnel. Never point it at the port in the private link above.');
    console.log('\nRemote access is on. Pair a phone or tablet from Settings, Devices, then open ' + where + ' on it.' +
      (app.remote.tls && !options.host ? '\nIt is listening on this computer only; add --host 0.0.0.0 to accept other devices.' : ''));
  } else if (options.host && !['127.0.0.1', 'localhost', '::1'].includes(options.host)) {
    console.log('\nWarning: --host ' + options.host + ' lets other machines reach this app. Anyone with the link can run commands as you.');
  }
  if (options.open && !process.env.CI) {
    const [command, commandArgs] = process.platform === 'darwin' ? ['open', [app.url]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', app.url.replace(/&/g, '^&')]] : ['xdg-open', [app.url]];
    try { spawn(command, commandArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* no browser to open */ }
  }
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function link(args) {
  const { dataHome, readInstance } = await import('./core/service.mjs');
  if (args.length && !(args[0] === '--home' && args[1] && args.length === 2)) throw new Error(usage);
  // The link carries the private token: it goes to the screen only because you asked for it.
  console.log(readInstance(args[0] ? resolve(args[1]) : dataHome()));
}

async function service(args, action) {
  const { DEFAULT_PORT, dataHome, manageService } = await import('./core/service.mjs');
  const options = { node: process.execPath, script: fileURLToPath(import.meta.url), port: DEFAULT_PORT, dataDir: dataHome() };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && /^\d+$/.test(args[i + 1] || '')) options.port = Number(args[++i]);
    else if (args[i] === '--enable') options.enable = true;
    else if (args[i] === '--force') options.force = true;
    else throw new Error(usage);
  }
  if (!['install', 'uninstall', 'status', 'print'].includes(action) || (options.enable && action !== 'install') || (options.force && !['install', 'uninstall'].includes(action))) throw new Error(usage);
  console.log(manageService(action, options).join('\n'));
}

async function main([action, file, arg, ...extras]) {
  if (!action || action === '--help' || action === '-h') return console.log(usage);
  if (action === '--version' || action === '-v') return console.log((await import('./core/util.mjs')).VERSION);
  if (action === 'ui' || action === 'serve') return ui([file, arg, ...extras].filter(value => value !== undefined), action === 'serve');
  if (action === 'link') return link([file, arg, ...extras].filter(value => value !== undefined));
  if (action === 'service') return service([arg, ...extras].filter(value => value !== undefined), file);
  if (action === 'team-mcp' && !file) return (await import('./cli/team-mcp.mjs')).main();   // started by the app for a team's lead, see docs/team.md
  if (action === 'catalogue') return (await import('./cli/catalogue.mjs')).run(process.argv.slice(3));
  if (action === 'studio') {
    const { launch } = await import('./studio/server.mjs');
    return launch(process.argv.slice(3));
  }
  if (!file || extras.length || !['check', 'export', 'probe', 'run'].includes(action)) throw new Error(usage);
  const servers = load(file);
  if (action === 'export') return console.log(render(servers, arg));
  if (action === 'run') {
    const server = servers.get(arg);
    if (!server) throw new Error('Unknown or disabled server.');
    const child = spawn(server.command, server.args, { ...options(server), stdio: 'inherit' });
    const stop = () => child.kill();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    child.once('error', () => {
      console.error('AgentSutra could not start ' + server.name);
      process.exitCode = 1;
    });
    child.once('close', code => { process.exitCode = code ?? 1; });
    return;
  }
  if (action === 'check' && !arg) {
    for (const server of servers.values()) options(server);
    return console.log('Manifest OK • enabled servers: ' + [...servers.keys()].join(', '));
  }
  if (action !== 'probe' || (arg && arg !== '--json')) throw new Error(usage);
  const reports = [];
  for (const server of servers.values()) {
    try {
      reports.push(await probe(server));
    } catch (error) {
      reports.push({ server: server.name, error: error.message });
      process.exitCode = 1;
    }
  }
  if (arg === '--json') return console.log(JSON.stringify(reports, null, 2));
  console.log('AgentSutra   /   Local MCP discovery\n');
  for (const report of reports) {
    if (report.error) console.log('FAIL  ' + report.error);
    else console.log('OK    ' + report.server.padEnd(14) + '  ' + report.version + '    ' + (report.tools.join(', ') || '(no tools)'));
  }
  const count = reports.filter(r => !r.error).length;
  console.log('\n' + count + '/' + reports.length + ' servers ready • no tools called');
}
main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = error.exitCode ?? 1;
});
