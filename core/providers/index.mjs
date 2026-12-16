import { fileURLToPath } from 'node:url';
import { connectionStatus, providerDefinition } from '../models.mjs';
import { agentEnv, spawnProgram } from '../proc.mjs';
import { createSecrets } from '../secrets.mjs';
import { HttpError, which } from '../util.mjs';
import { openAcp } from './acp.mjs';
import { openClaude } from './claude.mjs';
import { openCodex } from './codex.mjs';
import { derivedDefinition, guarded, splitDerivedId } from './derived.mjs';
import { openSutra, sutraStatus } from './sutra.mjs';

const demoAgent = fileURLToPath(new URL('../../examples/demo-agent.mjs', import.meta.url));

const BUILTIN = [
  { id: 'claude', label: 'Claude Code', kind: 'claude', command: 'claude', args: [], models: ['opus', 'sonnet', 'haiku'],
    install: 'npm install -g @anthropic-ai/claude-code', note: 'Asks before edits and commands. Resumes sessions by id.' },
  { id: 'codex', label: 'Codex', kind: 'codex', command: 'codex', args: [], models: [],
    install: 'npm install -g @openai/codex', note: 'This Codex has no app-server, so it cannot ask before edits and commands. Ask first and Auto-edit are refused with an explanation; Plan only and Full access run with `codex exec`.' },
  { id: 'gemini', label: 'Gemini CLI', kind: 'acp', command: 'gemini', args: ['--acp'], models: [],
    install: 'npm install -g @google/gemini-cli', note: 'Connected over the Agent Client Protocol.' },
  { id: 'opencode', label: 'opencode', kind: 'acp', command: 'opencode', args: ['acp'], models: [],
    install: 'npm install -g opencode-ai', note: 'Connected over the Agent Client Protocol.' },
  { id: 'goose', label: 'Goose', kind: 'acp', command: 'goose', args: ['acp'], models: [],
    guide: 'https://block.github.io/goose/', note: 'Connected over the Agent Client Protocol.' },
  { id: 'hermes', label: 'Hermes', kind: 'acp', command: 'hermes', args: ['acp'], models: [],
    guide: 'https://github.com/NousResearch/hermes-agent', note: 'Connected over the Agent Client Protocol.' },
  { id: 'sutra', label: 'Sutra', kind: 'sutra', models: [],
    note: 'AgentSutra\'s built-in agent. It calls a model API directly and needs no other CLI.' }
];

// Run a short command through spawnProgram, so a Windows .cmd file starts as it does for a session.
function capture(command, args, timeout = 8000) {
  return new Promise(resolve => {
    let child, stdout = '', settled = false;
    const done = code => { if (!settled) { settled = true; clearTimeout(timer); resolve({ code, stdout }); } };
    const timer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* gone */ } done(null); }, timeout);
    try { child = spawnProgram(command, args, { env: agentEnv(), stdin: 'ignore' }); } catch { return done(null); }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (stdout.length < 100000) stdout += chunk; });
    child.stderr.resume();
    child.once('error', () => done(null));
    child.once('close', code => done(code));
  });
}

// `codex app-server --help` succeeds and describes the subcommand only where there is an app-server.
export async function probeAppServer(path, args = []) {
  const result = await capture(path, [...args, 'app-server', '--help']);
  return result.code === 0 && /usage:[^\n]*app-server/i.test(result.stdout || '');
}

// How a message reaches an agent that is already working ("Send now"). Decided here, from the kind of driver, and never from
// anything the agent says: 'inject' means the driver can hand the message to the running turn (Sutra reads it at its next step);
// 'restart' means the turn is stopped and the message is sent as the next one. Claude Code is 'restart': a second message on its
// streaming input mid-turn has not been checked against the real program, and how many results it would answer with is unknown.
// Codex's app-server has a steering request in newer versions, but nothing in the protocol this driver speaks (or its stand-in) shows it.
export const steerOf = definition => definition.kind === 'sutra' ? 'inject' : 'restart';

const OPEN = { claude: openClaude, codex: openCodex, acp: openAcp, sutra: openSutra };

// Which agents exist on this machine, and how to start each one.
export function createProviders({ store, demo = false }) {
  const secrets = createSecrets(store.root);
  let cache = new Map();
  let detecting = null, queued = null;

  function definitions() {
    const settings = store.state.settings;
    const list = BUILTIN.map(base => {
      const override = settings.agents?.[base.id] || {};
      return { ...base, command: override.command || base.command, args: Array.isArray(override.args) ? override.args : base.args,
        ...(typeof override.appServer === 'boolean' ? { appServerSetting: override.appServer } : {}),
        enabled: override.enabled !== false, builtin: true };
    });
    // Each enabled model connection is its own agent: the built-in one, pointed at that service.
    for (const connection of settings.models || []) {
      if (!connection?.id || connection.enabled === false || list.some(entry => entry.id === connection.id)) continue;
      list.push({ ...providerDefinition(connection), enabled: settings.agents?.[connection.id]?.enabled !== false, builtin: true });
      // Opt-in per connection: the real Claude Code or Codex program, pointed at the same service.
      const base = connection.api === 'anthropic' ? list.find(entry => entry.id === 'claude') : list.find(entry => entry.id === 'codex');
      const derived = base && derivedDefinition(connection, base);
      if (derived && !list.some(entry => entry.id === derived.id)) list.push({ ...derived, enabled: base.enabled, builtin: true });
    }
    for (const custom of settings.customAgents || []) {
      if (!custom?.id || !custom.command) continue;
      // An agent made from a connection (m-...-claude, -codex) keeps its id: a custom one cannot take its place.
      if (splitDerivedId(custom.id) && list.some(entry => entry.id === custom.id)) continue;
      list.push({ id: custom.id, label: custom.label || custom.id, kind: 'acp', command: custom.command, args: custom.args || [],
        models: [], enabled: custom.enabled !== false, custom: true, note: 'Custom agent connected over the Agent Client Protocol.' });
    }
    list.push({ id: 'demo', label: 'Demo agent', kind: 'acp', command: process.execPath, args: [demoAgent, 'acp'], models: [],
      enabled: true, builtin: true, demo: true, note: 'A scripted offline agent for trying the app. It edits a notes file and never calls a model.' });
    return list;
  }

  async function probe(definition) {
    if (definition.derived) {
      const connection = (store.state.settings.models || []).find(entry => entry.id === definition.connectionId);
      const { available, reason, keySource } = connectionStatus(connection, secrets);
      // The Anthropic sign-in does not count: a derived agent needs a key of its own.
      if (!available || (connection.auth !== 'none' && keySource === 'none')) return { available: false, reason: (reason || 'Add a key') + '. Set it up under Models.', keySource };
      const program = await probeProgram(definition);
      if (program.available && definition.kind === 'codex') program.appServer = await codexHasAppServer(program.path, definition);
      return program.available ? { ...program, keySource } : program;
    }
    if (definition.connectionId) {
      const connection = (store.state.settings.models || []).find(entry => entry.id === definition.connectionId);
      const { available, reason, keySource } = connectionStatus(connection, secrets);
      return available ? { available, version: connection.model } : { available, reason: reason + '. Set it up under Models.', keySource };
    }
    if (definition.kind === 'sutra') return { ...sutraStatus(store.state.settings) };
    if (definition.demo) return { available: true, version: 'offline' };
    const status = await probeProgram(definition);
    // Codex can ask before edits and commands through its app-server. Ask the installed program, not a version table.
    if (status.available && definition.kind === 'codex') {
      status.appServer = await codexHasAppServer(status.path, definition);
      if (status.appServer) status.note = 'Asks before edits and commands, through Codex\'s app-server. Resumes threads by id.';
    }
    return status;
  }

  // A launcher the person set up with its own arguments is not assumed to be Codex, unless they say so.
  async function codexHasAppServer(path, definition) {
    if (typeof definition.appServerSetting === 'boolean') return definition.appServerSetting;
    if (definition.args?.length) return false;
    return probeAppServer(path, definition.args);
  }

  async function probeProgram(definition) {
    const path = which(definition.command);
    if (!path) return { available: false, reason: 'Not found on PATH.' };
    const result = await capture(path, ['--version']);
    const version = (result.stdout || '').trim().split('\n').pop()?.replace(/^[^\d]*/, '').split(/\s/)[0] || '';
    return { available: true, path, version };
  }

  // Settings can change while a scan is running, so a request that arrives
  // mid-scan gets one more scan afterwards instead of the stale result.
  function detect() {
    if (!detecting) return (detecting = scan().finally(() => { detecting = null; }));
    return (queued ??= detecting.catch(() => {}).then(() => { queued = null; return detect(); }));
  }

  async function scan() {
    const defs = definitions();
    const next = new Map();
    await Promise.all(defs.map(async definition => {
      const status = definition.enabled ? await probe(definition) : { available: false, reason: 'Turned off in Settings.' };
      next.set(definition.id, { ...definition, ...status, steer: steerOf(definition) });
    }));
    const real = [...next.values()].some(p => p.available && !p.demo);
    const demoEntry = next.get('demo');
    // The demo agent appears when asked for, or when nothing else can run.
    demoEntry.hidden = !demo && real;
    cache = new Map(defs.map(d => [d.id, next.get(d.id)]));
    return list();
  }

  const list = () => [...cache.values()].filter(p => !p.hidden).map(({ hidden, ...rest }) => rest);

  return {
    detect, list,
    get: id => cache.get(id),
    async open(id, ctx) {
      const definition = cache.get(id);
      if (!definition) {
        const split = splitDerivedId(id);
        if (split) throw new HttpError(409, 'This agent is no longer offered. Turn it on under Models (the connection may also have been removed), or start a new session with another agent.');
        throw new HttpError(400, 'Unknown agent ' + id + '.');
      }
      return OPEN[definition.kind](definition.derived ? guarded(ctx) : ctx, definition);
    }
  };
}
