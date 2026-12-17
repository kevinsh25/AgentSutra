// The command palette's list of actions and how typing narrows it. No browser needed, so tests run it in Node.
// An action is plain data: { id, label, section, words, run }. `run` says which existing piece of the app to call
// (see web/views/palette-run.mjs); nothing here calls anything.

export const MODES = [['ask', 'Ask first'], ['auto-edit', 'Auto-edit'], ['plan', 'Plan only'], ['full', 'Full access']];

// Pages, in the order the sidebar lists them, as { path, label, words }.
export const PAGES = [
  { path: 'new', label: 'New session', words: 'start create task' },
  { path: 'home', label: 'Dashboard', words: 'home overview approvals' },
  { path: 'models', label: 'Models', words: 'keys connections providers' },
  { path: 'agents', label: 'Agents', words: 'providers claude codex' },
  { path: 'mcp', label: 'MCP servers', words: 'tools model context protocol' },
  { path: 'automations', label: 'Automations', words: 'schedule cron' },
  { path: 'settings', label: 'Settings', words: 'preferences theme notifications keys dictation' }
];

// A paired phone or tablet may use only what core/remote.mjs lets it call: the approvals page, and stopping a
// running turn. Anything else would be refused by the server, so it is not offered.
const DEVICE_PAGES = new Set(['home']);

const working = session => session.status === 'running' || session.status === 'waiting';

// `session` is the session that is open, if any. `device` is true on a paired device.
export function buildActions({ session = null, device = false } = {}) {
  const list = [];
  for (const page of PAGES) {
    if (device && !DEVICE_PAGES.has(page.path)) continue;
    list.push({ id: 'go:' + page.path, section: 'Go to', label: page.path === 'new' ? 'New session' : 'Go to ' + page.label, words: page.words, run: { type: 'go', path: page.path } });
  }
  if (!session) return list;
  const open = !session.closed;
  const live = open && working(session);
  const own = [];
  if (session.groupId && !device) own.push(session.teamId ? { id: 'team', label: 'Open the team', words: 'lead workers group', run: { type: 'go', path: 't/' + session.teamId } }
    : { id: 'compare', label: 'Open the comparison', words: 'group agents side by side', run: { type: 'go', path: 'g/' + session.groupId } });
  if (live) own.push({ id: 'stop', label: 'Stop the agent', words: 'interrupt cancel halt', run: { type: 'stop', id: session.id }, changes: true });
  if (!device) {
    if (open) for (const [mode, name] of MODES) if (mode !== session.mode) own.push({ id: 'mode:' + mode, label: 'Change mode to ' + name, words: 'permission approval ' + mode, run: { type: 'mode', id: session.id, mode }, changes: true });
    if (open && !live) own.push({ id: 'commit', label: 'Commit changes', words: 'git save', run: { type: 'commit', id: session.id }, changes: true });
    own.push({ id: 'changes', label: 'Open changes', words: 'diff review files', run: { type: 'panel', panel: 'changes' } });
    own.push({ id: 'export', label: 'Export as Markdown', words: 'download save transcript', run: { type: 'export', id: session.id } });
    own.push({ id: 'commands', label: 'Open commands', words: 'terminal run shell', run: { type: 'panel', panel: 'commands' } });
  }
  return [...list, ...own.map(action => ({ ...action, section: 'This session', id: 'session:' + action.id }))];
}

// "> text" shows actions only. Otherwise every word typed must appear in an action's label or keywords, and actions
// that change something (`changes`: stop, commit, change the mode) are left out: a word typed to search must never be
// one keypress from running one of them. Returns the actions to show, and whether the person asked for actions alone.
export function filterActions(actions, query) {
  const raw = String(query || '');
  const only = raw.trimStart().startsWith('>');
  if (!only) actions = actions.filter(action => !action.changes);
  const words = (only ? raw.trimStart().slice(1) : raw).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { actions, only };
  const hits = actions.filter(action => {
    const text = (action.label + ' ' + (action.words || '')).toLowerCase();
    return words.every(word => text.includes(word));
  });
  // Labels that start with what was typed come first; otherwise the order of the list is kept.
  const first = words[0];
  const rank = action => action.label.toLowerCase().startsWith(first) || action.label.toLowerCase().includes(' ' + first) ? 0 : 1;
  return { actions: hits.map((action, index) => ({ action, index })).sort((a, b) => rank(a.action) - rank(b.action) || a.index - b.index).map(entry => entry.action), only };
}

// Whether the sessions search should run for what is typed: not when actions alone were asked for, not on a phone
// (the server closes search to devices), and not for one character.
export const wantsSearch = (query, device) => !device && !String(query || '').trimStart().startsWith('>') && String(query || '').trim().length >= 2;

// What the list holds, in order. After ">" only actions. Otherwise the search results come first, so Enter opens the
// first result as it did before the palette, and the actions that do not change anything follow below.
export const arrange = ({ actions, results, only }) => only
  ? actions.map(action => ({ kind: 'action', action }))
  : [...results.map(result => ({ kind: 'result', result })), ...actions.map(action => ({ kind: 'action', action }))];
