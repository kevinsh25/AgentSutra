import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeAtomic } from './util.mjs';

const defaults = () => ({
  version: 1,
  projects: [],
  automations: [],
  settings: {
    theme: 'system',
    defaultProvider: '',
    defaultMode: 'ask',
    isolateByDefault: true,
    shareMcp: true,
    dictation: false,   // a microphone button in the message box, see web/dictation.mjs
    limits: { dailyUsd: null, monthlyUsd: null },   // automations stop starting sessions at these reported costs, see core/usage.mjs
    agents: {},        // per provider overrides: { command, args, enabled, model }
    customAgents: [],  // extra ACP agents: { id, label, command, args }
    sutra: { api: 'anthropic', model: '', baseUrl: '', keyVar: '' },
    models: []         // extra model connections for the built-in agent, see core/sutra/catalog.mjs
  }
});

// Everything AgentSutra remembers lives in one directory of plain files.
export function createStore(home = process.env.AGENTSUTRA_HOME || join(homedir(), '.agentsutra')) {
  const root = resolve(home);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const statePath = join(root, 'state.json');

  let state = defaults();
  if (existsSync(statePath)) {
    try {
      const saved = JSON.parse(readFileSync(statePath, 'utf8'));
      const base = defaults();
      state = { ...base, ...saved, settings: { ...base.settings, ...saved.settings,
        sutra: { ...base.settings.sutra, ...saved.settings?.sutra } } };
    } catch {
      // Keep the unreadable file for the user to inspect instead of overwriting it.
      writeAtomic(statePath + '.corrupt-' + Date.now(), readFileSync(statePath));
    }
  }
  let saveTimer = null;
  const flush = () => { saveTimer = null; writeAtomic(statePath, JSON.stringify(state, null, 2)); };
  const save = () => { if (!saveTimer) saveTimer = setTimeout(flush, 50); };

  const dirOf = id => {
    if (!/^[a-z0-9_-]{4,64}$/i.test(id)) throw new Error('Invalid session id.');
    return join(sessionsDir, id);
  };
  const metaTimers = new Map();
  const removed = new Set();   // sessions deleted in this run: a turn that ends late must not write them back

  return {
    root,
    get state() { return state; },
    save,
    flush() {
      if (saveTimer) { clearTimeout(saveTimer); flush(); }
      for (const [id, timer] of metaTimers) { clearTimeout(timer.handle); timer.write(); metaTimers.delete(id); }
    },
    worktreesDir: join(root, 'worktrees'),
    manifestPath: join(root, 'mcp.json'),
    sessionDir: dirOf,

    listSessions() {
      const out = [];
      for (const id of readdirSync(sessionsDir)) {
        try { out.push(JSON.parse(readFileSync(join(sessionsDir, id, 'meta.json'), 'utf8'))); } catch { /* skip strays */ }
      }
      return out;
    },
    saveMeta(meta) {
      if (removed.has(meta.id)) return;
      const write = () => writeAtomic(join(dirOf(meta.id), 'meta.json'), JSON.stringify(meta, null, 2));
      const existing = metaTimers.get(meta.id);
      if (existing) { existing.write = write; return; }
      const timer = { write, handle: setTimeout(() => { metaTimers.delete(meta.id); timer.write(); }, 80) };
      metaTimers.set(meta.id, timer);
    },
    // The transcript is an append-only log of item snapshots. The last
    // snapshot of an id wins and items keep the order they first appeared in.
    appendItem(id, item) {
      if (removed.has(id)) return;
      mkdirSync(dirOf(id), { recursive: true });
      appendFileSync(join(dirOf(id), 'items.jsonl'), JSON.stringify(item) + '\n', { mode: 0o600 });
    },
    loadItems(id) {
      const path = join(dirOf(id), 'items.jsonl');
      if (!existsSync(path)) return [];
      const order = new Map();
      let lines = 0;
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line) continue;
        lines++;
        try { const item = JSON.parse(line); order.set(item.id, item); } catch { /* torn final line */ }
      }
      const items = [...order.values()];
      if (lines > items.length * 2 + 50) writeAtomic(path, items.map(i => JSON.stringify(i)).join('\n') + '\n');
      return items;
    },
    removeSession(id) {
      removed.add(id);
      const timer = metaTimers.get(id);
      if (timer) { clearTimeout(timer.handle); metaTimers.delete(id); }
      rmSync(dirOf(id), { recursive: true, force: true });
    }
  };
}
