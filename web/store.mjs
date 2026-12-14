import { useEffect, useState } from '/vendor/preact-htm.mjs';

// One mutable state object, replaced piece by piece; components re-render
// through useStore whenever the part they select changes.
const state = {
  ready: false, error: null, connection: 'connecting',
  version: '', platform: '', home: '', dataDir: '',
  projects: [], sessions: [], providers: [], settings: {}, automations: [],
  items: {},          // sessionId -> array of transcript items
  turns: {},          // sessionId -> counter bumped when a turn ends
  toasts: []
};
const listeners = new Set();
let scheduled = false;
function notify() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => { scheduled = false; for (const listener of listeners) listener(); });
}
export const getState = () => state;
export function set(patch) { Object.assign(state, patch); notify(); }

export function useStore(select) {
  const [value, setValue] = useState(() => select(state));
  useEffect(() => {
    const listener = () => setValue(() => select(state));
    listeners.add(listener);
    listener();
    return () => listeners.delete(listener);
  }, [select]);
  return value;
}

export function toast(text, kind = 'info') {
  const id = Math.random().toString(36).slice(2);
  set({ toasts: [...state.toasts, { id, text, kind }] });
  setTimeout(() => set({ toasts: state.toasts.filter(entry => entry.id !== id) }), kind === 'error' ? 7000 : 3500);
}

export async function api(method, path, body) {
  let response;
  try {
    response = await fetch('/api/' + path, {
      method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    throw new Error('AgentSutra is not responding. Is it still running in your terminal?');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
  return data;
}

// Run an action and show its failure as a toast instead of throwing.
export async function attempt(action, success) {
  try {
    const result = await action();
    if (success) toast(success, 'ok');
    return result ?? true;
  } catch (error) {
    toast(error.message, 'error');
    return null;
  }
}

export async function refresh() {
  const data = await api('GET', 'state');
  set({ ...data, ready: true, error: null });
}

export async function loadSession(id) {
  const data = await api('GET', 'sessions/' + id);
  state.items = { ...state.items, [id]: data.items };
  upsertSession(data.session);
  notify();
}

function upsertSession(meta) {
  const index = state.sessions.findIndex(session => session.id === meta.id);
  state.sessions = index < 0 ? [...state.sessions, meta] : state.sessions.map(session => session.id === meta.id ? meta : session);
}

function onEvent(event) {
  switch (event.type) {
    case 'hello':
      if (state.connection === 'lost') { refresh(); for (const id of Object.keys(state.items)) loadSession(id).catch(() => {}); }
      state.connection = 'ok';
      break;
    case 'session': upsertSession(event.session); break;
    case 'session.deleted': {
      state.sessions = state.sessions.filter(session => session.id !== event.sessionId);
      const { [event.sessionId]: gone, ...rest } = state.items;
      state.items = rest;
      break;
    }
    case 'projects': state.projects = event.projects; break;
    case 'automations': state.automations = event.automations; break;
    case 'state': refresh(); break;
    case 'item': {
      const list = state.items[event.sessionId];
      if (!list) break;
      const index = list.findIndex(item => item.id === event.item.id);
      state.items = { ...state.items, [event.sessionId]: index < 0 ? [...list, event.item] : list.map((item, i) => i === index ? event.item : item) };
      break;
    }
    case 'delta': {
      const list = state.items[event.sessionId];
      if (!list) break;
      state.items = { ...state.items, [event.sessionId]: list.map(item => item.id === event.id ? { ...item, text: (item.text || '') + event.text } : item) };
      break;
    }
    case 'turn': state.turns = { ...state.turns, [event.sessionId]: (state.turns[event.sessionId] || 0) + 1 }; break;
    default: return;
  }
  notify();
}

export function connect() {
  const source = new EventSource('/api/events');
  source.onmessage = message => { try { onEvent(JSON.parse(message.data)); } catch { /* ignore a malformed frame */ } };
  source.onerror = () => { if (state.connection !== 'lost') set({ connection: 'lost' }); };
}

// ---- routing: #/new, #/s/<id>, #/g/<group>, #/mcp, #/agents, #/automations, #/settings
// With no address, open the dashboard once there is something to look at.
export function parseRoute() {
  const [view, id] = location.hash.replace(/^#\/?/, '').split('/');
  if (view) return { view, id };
  if (!state.ready) landAfterLoad();
  return { view: state.sessions.length ? 'home' : 'new', id };
}
// The first route is read before the sessions have loaded, so read it again
// once they have (useRoute listens for hashchange).
let landing = false;
function landAfterLoad() {
  if (landing) return;
  landing = true;
  const check = () => {
    if (!state.ready) return;
    listeners.delete(check);
    // The route listener may attach just after this point, so say it a few times.
    for (const delay of [0, 200, 800]) setTimeout(() => dispatchEvent(new Event('hashchange')), delay);
  };
  listeners.add(check);
}
export const go = path => { location.hash = '#/' + path; };
export function useRoute() {
  const [route, setRoute] = useState(parseRoute);
  useEffect(() => {
    const change = () => setRoute(parseRoute());
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, []);
  return route;
}
