#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { load, options, render, clients } from './cli/manifest.mjs';
import { probe } from './cli/probe.mjs';

const usage = `AgentSutra • coding agent studio and local MCP server manager

  node agentsutra.mjs studio --demo
  node agentsutra.mjs studio <project> [--config profiles.local.json] [--manifest servers.local.json]
    [--parallel 2] [--timeout 900] [--port 0] [--ollama MODEL]

  node agentsutra.mjs check  <manifest>
  node agentsutra.mjs probe  <manifest> [--json]
  node agentsutra.mjs export <manifest> ${Object.keys(clients).join('|')}
  node agentsutra.mjs run    <manifest> <server>

Check and export only read the manifest. Probe and run execute trusted commands.`;

async function main([action, file, arg, ...extras]) {
  if (!action || action === '--help') return console.log(usage);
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
  process.exitCode = 1;
});
