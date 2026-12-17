import { useEffect, useState } from '/vendor/preact-htm.mjs';
import { getState, parseRoute } from '/store.mjs';

// System notifications for sessions that need you. They use the web Notification API,
// so they work the same in a browser tab, the installed web app and the desktop app.
// Nothing here asks for permission: only turning the setting on does that.
const KEY = 'agentsutra.notifications';
const listeners = new Set();
const known = new Map();          // session id -> latest metadata, kept from the event stream
const asking = new Map();         // session id -> the permission request it is waiting on
let source = null;

const supported = () => typeof Notification === 'function';
const stored = () => { try { return localStorage.getItem(KEY) === 'on'; } catch { return false; } };

// 'on', 'off', 'blocked' (the browser refuses) or 'unsupported'.
export function notificationState() {
  if (!supported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return stored() && Notification.permission === 'granted' ? 'on' : 'off';
}

function changed() {
  if (notificationState() === 'on') listen(); else unlisten();
  for (const listener of listeners) listener();
}

// Turning on asks the browser for permission, which must come from a click.
export async function setNotificationsEnabled(on) {
  if (!supported()) return 'unsupported';
  let granted = false;
  if (on) {
    try { granted = (await Notification.requestPermission()) === 'granted'; } catch { granted = false; }
  }
  try { localStorage.setItem(KEY, on && granted ? 'on' : 'off'); } catch { /* private mode: the choice lasts for this page only */ }
  changed();
  return notificationState();
}

export function useNotificationState() {
  const [value, setValue] = useState(notificationState);
  useEffect(() => {
    const update = () => setValue(notificationState());
    listeners.add(update);
    // The browser's own site settings can change while this page is open.
    addEventListener('focus', update);
    addEventListener('storage', update);
    update();
    return () => { listeners.delete(update); removeEventListener('focus', update); removeEventListener('storage', update); };
  }, []);
  return value;
}

function show(title, body, id, tag) {
  if (notificationState() !== 'on') return null;
  try {
    const note = new Notification(title, { body, tag: 'agentsutra-' + tag, icon: '/icons/icon-192.png' });
    note.onclick = () => {
      window.focus();
      window.agentsutraDesktop?.showWindow?.();   // present in the desktop app, where the window may be in the tray
      if (id) location.hash = '#/s/' + id;
      note.close();
    };
    return note;
  } catch { return null; }   // some platforms only allow notifications from a service worker
}

export const sendTestNotification = () => show('AgentSutra', 'Notifications are on. You will see one when a session needs you.', null, 'test');

const visibleAndFocused = () => document.visibilityState === 'visible' && document.hasFocus();
function lookingAt(session) {
  if (!visibleAndFocused()) return false;
  const route = parseRoute();
  return (route.view === 's' && route.id === session.id) || (route.view === 'g' && !!session.groupId && route.id === session.groupId) || (route.view === 't' && !!session.teamId && route.id === session.teamId);
}

// Notification centres keep their text, so a command line (which may hold a secret) is never put in one.
export function describeRequest(item, session) {
  if (!item && session?.setup && session.setup.status !== 'passed' && !session.setup.continued) return 'Setup did not finish. Run it again or continue without it';
  if (!item) return 'Waiting for your approval';
  if (item.kind === 'question') return 'Has a question for you';
  if (item.kind === 'plan') return 'Plan ready for your review';
  if (item.kind === 'bash' || item.kind === 'execute') return 'Approval needed to run a command';
  if (item.kind === 'edit' && item.title) return 'Approval needed to change a file: ' + String(item.title).split('\n')[0].slice(0, 100);
  return 'Approval needed';
}
export const noteTitle = title => { const text = String(title || 'AgentSutra'); return text.length > 60 ? text.slice(0, 59) + '…' : text; };

function onEvent(event) {
  if (event.type === 'session.deleted') { known.delete(event.sessionId); asking.delete(event.sessionId); return; }
  if (event.type === 'item' && event.item?.type === 'permission') {
    if (event.item.status === 'pending') asking.set(event.sessionId, event.item); else if (asking.get(event.sessionId)?.id === event.item.id) asking.delete(event.sessionId);
    return;
  }
  if (event.type === 'session') {
    const meta = event.session, before = known.get(meta.id);
    known.set(meta.id, meta);
    const newlyWaiting = meta.status === 'waiting' && (before?.status !== 'waiting' || (meta.pending || 0) > (before.pending || 0));
    if (newlyWaiting && !lookingAt(meta)) show(noteTitle(meta.title), describeRequest(asking.get(meta.id), meta), meta.id, meta.id + '-approval');
    return;
  }
  if (event.type === 'turn') {
    const meta = known.get(event.sessionId);
    // Finished work is only news when you are not already watching the app.
    if (!meta || visibleAndFocused()) return;
    show(noteTitle(meta.title), event.ok ? 'Finished' : 'Failed' + (meta.lastError ? ': ' + meta.lastError.split('\n')[0].slice(0, 140) : ''), meta.id, meta.id + '-done');
  }
}

function listen() {
  if (source) return;
  known.clear();
  for (const session of getState().sessions) known.set(session.id, session);
  // The page's own stream is not reachable from here, so this follows the same events separately,
  // and only while notifications are on.
  source = new EventSource('/api/events');
  source.onmessage = message => { try { onEvent(JSON.parse(message.data)); } catch { /* ignore a malformed frame */ } };
}
function unlisten() {
  source?.close();
  source = null;
  asking.clear();
}

// Called once at startup. It never asks for permission.
export function initNotifications() {
  changed();
}
