import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../agentsutra.mjs', import.meta.url));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value);
const only = (object, keys) => record(object) && Object.keys(object).every(k => keys.includes(k));

// One entry's rules, shared by the CLI and the app so both reject the same input.
export function validate(name, spec) {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error('Invalid server name.');
  if (!only(spec, ['command', 'args', 'envVars', 'enabled'])) throw new Error(name + ': unknown setting.');
  const { command, args = [], envVars = [], enabled = true } = spec;
  if (!text(command) || !command.trim() || command.trim() !== command ||
      !Array.isArray(args) || !args.every(text) || typeof enabled !== 'boolean' ||
      !Array.isArray(envVars) || !envVars.every(v => text(v) && /^[A-Za-z_][A-Za-z_0-9]*$/.test(v))) {
    throw new Error(name + ': invalid command, args, envVars or enabled flag.');
  }
  return { command, args, envVars, enabled };
}

export function load(file) {
  const path = resolve(file);
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Cannot read manifest. Check the path and JSON syntax.');
  }
  if (!only(doc, ['servers']) || !record(doc.servers) || !Object.keys(doc.servers).length) {
    throw new Error('Expected a non-empty servers object.');
  }
  const servers = new Map();
  for (const [name, spec] of Object.entries(doc.servers)) {
    const { command, args, envVars, enabled } = validate(name, spec);
    if (!enabled) continue;
    const cwd = dirname(path);
    const binary = command === 'node' ? process.execPath :
      (isAbsolute(command) || /[/\\]/.test(command) ? resolve(cwd, command) : command);
    servers.set(name, { name, path, cwd, command: binary, args, envVars: [...new Set(envVars)] });
  }
  if (servers.size === 0) throw new Error('No enabled servers.');
  return servers;
}

export function options(server) {
  const env = Object.create(null);
  const base = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'USERPROFILE', 'SystemRoot',
    'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'ComSpec'];
  for (const key of base) if (process.env[key] !== undefined) env[key] = process.env[key];
  for (const key of server.envVars) {
    if (!Object.hasOwn(process.env, key) || !process.env[key]) {
      throw new Error(server.name + ': missing environment variable ' + key);
    }
    env[key] = process.env[key];
  }
  // `node` maps to process.execPath, which inside Electron is the Electron binary.
  if (process.versions.electron && server.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  return { cwd: server.cwd, env, shell: false, windowsHide: true };
}

// The host runs the same entry point used by the probe. No configuration file
// or secret is copied into a client. Each server has an independent stream.
export function render(servers, client) {
  if (!['codex', 'claude', 'vscode'].includes(client)) throw new Error('Use codex, claude or vscode.');
  const hosts = Object.create(null);
  const sections = [];
  for (const server of servers.values()) {
    const args = [entry, 'run', server.path, server.name];
    const command = process.execPath;
    // The desktop app's executable is Electron, which must be told to run as Node.
    const env = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : null;
    if (client === 'codex') {
      // JSON string escaping is TOML-compatible for these validated paths and names.
      if ([command, ...args].some(v => !text(v))) throw new Error('Unsupported control character in path.');
      const lines = ['[mcp_servers.' + server.name + ']',
        'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(args)];
      if (server.envVars.length) lines.push('env_vars = ' + JSON.stringify(server.envVars));
      if (env) lines.push('env = { ELECTRON_RUN_AS_NODE = "1" }');
      sections.push(lines.join('\n'));
    } else {
      hosts[server.name] = { ...(client === 'vscode' ? { type: 'stdio' } : {}), command, args, ...(env ? { env } : {}) };
    }
  }
  if (client === 'codex') return sections.join('\n\n');
  return JSON.stringify(client === 'claude' ? { mcpServers: hosts } : { servers: hosts }, null, 2);
}
