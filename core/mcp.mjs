import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { load, validate } from '../cli/manifest.mjs';
import { probe } from '../cli/probe.mjs';
import { HttpError, record, writeAtomic } from './util.mjs';

const entry = fileURLToPath(new URL('../agentsutra.mjs', import.meta.url));

// Read every entry, including disabled and invalid ones, so the app can show
// what is wrong instead of refusing the whole file.
export function readManifest(path) {
  if (!existsSync(path)) return { path, servers: [] };
  let doc;
  try { doc = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, '')); }
  catch { return { path, servers: [], error: 'The manifest is not valid JSON.' }; }
  if (!record(doc) || !record(doc.servers)) return { path, servers: [], error: 'Expected a servers object.' };
  const servers = [];
  for (const [name, spec] of Object.entries(doc.servers)) {
    try { servers.push({ name, ...validate(name, spec) }); }
    catch (error) {
      servers.push({ name, command: String(spec?.command ?? ''), args: [], envVars: [], enabled: false, error: error.message });
    }
  }
  return { path, servers };
}

export function writeManifest(path, list) {
  if (!Array.isArray(list)) throw new HttpError(400, 'Expected a list of servers.');
  const servers = {};
  for (const item of list) {
    if (!record(item)) throw new HttpError(400, 'Each server must be an object.');
    const { name, command, args = [], envVars = [], enabled = true, error: ignored, ...unknown } = item;
    if (Object.keys(unknown).length) {
      throw new HttpError(400, 'Unknown setting "' + Object.keys(unknown)[0] + '". Secret values are never stored: list the names of environment variables in envVars instead.');
    }
    if (Object.hasOwn(servers, name)) throw new HttpError(400, 'Two servers are named ' + name + '.');
    try { validate(name, { command, args, envVars, enabled }); }
    catch (error) { throw new HttpError(400, error.message); }
    servers[name] = { command, ...(args.length ? { args } : {}), ...(envVars.length ? { envVars } : {}), ...(enabled ? {} : { enabled: false }) };
  }
  writeAtomic(path, JSON.stringify({ servers }, null, 2) + '\n');
  return readManifest(path);
}

// Enabled, valid servers resolved for launching. Empty when there are none.
export function enabledServers(path) {
  if (!existsSync(path)) return new Map();
  try { return load(path); } catch { return new Map(); }
}

export async function probeAll(path, only) {
  const reports = [];
  for (const server of enabledServers(path).values()) {
    if (only && server.name !== only) continue;
    try { reports.push({ ...(await probe(server)), ok: true }); }
    catch (error) { reports.push({ server: server.name, ok: false, error: error.message }); }
  }
  return reports;
}

// Every agent starts the same launcher, so secrets stay in the environment and
// never enter a client's settings or command line.
// A server the app makes itself (the team tools, core/team.mjs) names its own command and carries `env`: values
// that must reach it without appearing on any command line. See serverEnv.
const launch = server => server.launch || { command: process.execPath, args: [entry, 'run', server.path, server.name] };

// The values the app's own servers need, for the agent's environment: Claude Code passes its environment on to
// the MCP servers it starts (checked with Claude Code 2.1.348), and Codex forwards the names listed in env_vars.
export function serverEnv(servers) {
  const env = {};
  for (const server of servers?.values?.() || []) Object.assign(env, server.env);
  return env;
}

// In the desktop app process.execPath is the Electron binary, so the launcher
// must be told to run as plain Node. Agents do not all pass their own
// environment on to MCP servers, so each configuration says it explicitly.
const RUN_AS_NODE = 'ELECTRON_RUN_AS_NODE';
const inElectron = () => Boolean(process.versions.electron);

export function forClaude(servers) {
  const mcpServers = {};
  for (const server of servers.values()) {
    mcpServers[server.name] = inElectron() ? { ...launch(server), env: { [RUN_AS_NODE]: '1' } } : launch(server);
  }
  return { mcpServers };
}

export function forCodex(servers) {
  const flags = [];
  for (const server of servers.values()) {
    const { command, args } = launch(server);
    const key = 'mcp_servers.' + server.name;
    flags.push('-c', key + '.command=' + JSON.stringify(command), '-c', key + '.args=' + JSON.stringify(args));
    // env_vars only forwards what Codex itself has, which no longer includes this flag, so set the value.
    const names = [...server.envVars, ...Object.keys(server.env || {})];
    if (names.length) flags.push('-c', key + '.env_vars=' + JSON.stringify(names));
    if (server.timeoutSec) flags.push('-c', key + '.tool_timeout_sec=' + server.timeoutSec);
    if (inElectron()) flags.push('-c', key + '.env={' + RUN_AS_NODE + '="1"}');
  }
  return flags;
}

export function forAcp(servers) {
  return [...servers.values()].map(server => ({
    name: server.name,
    ...launch(server),
    env: [
      ...server.envVars.filter(name => process.env[name]).map(name => ({ name, value: process.env[name] })),
      ...Object.entries(server.env || {}).map(([name, value]) => ({ name, value })),
      ...(inElectron() ? [{ name: RUN_AS_NODE, value: '1' }] : [])
    ]
  }));
}
