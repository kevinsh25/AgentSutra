import { fileURLToPath } from 'node:url';
import { connectionStatus, providerDefinition } from '../models.mjs';
import { run } from '../proc.mjs';
import { createSecrets } from '../secrets.mjs';
import { HttpError, which } from '../util.mjs';
import { openAcp } from './acp.mjs';
import { openClaude } from './claude.mjs';
import { openCodex } from './codex.mjs';
import { openSutra, sutraStatus } from './sutra.mjs';

const demoAgent = fileURLToPath(new URL('../../examples/demo-agent.mjs', import.meta.url));

const BUILTIN = [
  { id: 'claude', label: 'Claude Code', kind: 'claude', command: 'claude', args: [], models: ['opus', 'sonnet', 'haiku'],
    install: 'npm install -g @anthropic-ai/claude-code', note: 'Asks before edits and commands. Resumes sessions by id.' },
  { id: 'codex', label: 'Codex', kind: 'codex', command: 'codex', args: [], models: [],
    install: 'npm install -g @openai/codex', note: 'Runs in Codex\'s own sandbox. It cannot ask for approval in this mode, so Ask and Auto-edit both mean "write inside the workspace only".' },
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
        enabled: override.enabled !== false, builtin: true };
    });
    // Each enabled model connection is its own agent: the built-in one, pointed at that service.
    for (const connection of settings.models || []) {
      if (!connection?.id || connection.enabled === false || list.some(entry => entry.id === connection.id)) continue;
      list.push({ ...providerDefinition(connection), enabled: settings.agents?.[connection.id]?.enabled !== false, builtin: true });
    }
    for (const custom of settings.customAgents || []) {
      if (!custom?.id || !custom.command) continue;
      list.push({ id: custom.id, label: custom.label || custom.id, kind: 'acp', command: custom.command, args: custom.args || [],
        models: [], enabled: custom.enabled !== false, custom: true, note: 'Custom agent connected over the Agent Client Protocol.' });
    }
    list.push({ id: 'demo', label: 'Demo agent', kind: 'acp', command: process.execPath, args: [demoAgent, 'acp'], models: [],
      enabled: true, builtin: true, demo: true, note: 'A scripted offline agent for trying the app. It edits a notes file and never calls a model.' });
    return list;
  }

  async function probe(definition) {
    if (definition.connectionId) {
      const connection = (store.state.settings.models || []).find(entry => entry.id === definition.connectionId);
      const { available, reason, keySource } = connectionStatus(connection, secrets);
      return available ? { available, version: connection.model } : { available, reason: reason + '. Set it up under Models.', keySource };
    }
    if (definition.kind === 'sutra') return { ...sutraStatus(store.state.settings) };
    if (definition.demo) return { available: true, version: 'offline' };
    const path = which(definition.command);
    if (!path) return { available: false, reason: 'Not found on PATH.' };
    const result = await run(path, ['--version'], { timeout: 8000 });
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
      next.set(definition.id, { ...definition, ...status });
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
      if (!definition) throw new HttpError(400, 'Unknown agent ' + id + '.');
      return OPEN[definition.kind](ctx, definition);
    }
  };
}
