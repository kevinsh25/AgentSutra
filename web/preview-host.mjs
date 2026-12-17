// Where a running action's server is shown. Pure functions, no page access, so they are tested without a browser.
//
// The app puts its launch cookie on 127.0.0.1 (or on localhost, if that is the name the person opened). A cookie belongs to a host
// name, not to a port, so any other server on the same name receives it. The page in the preview is written by an agent, so it is
// never served from the name the app itself is on: the app on 127.0.0.1 shows the server as localhost, and the reverse. Both names
// are this computer's loopback address; the browser keeps their cookies, storage and sites apart.
const MAX_PATH = 2000;

// The other loopback name, or null when the app was opened under any other name (a public host, a tunnel, a network address).
export function otherHost(hostname) {
  const name = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (name === '127.0.0.1' || name === '::1') return 'localhost';
  if (name === 'localhost') return '127.0.0.1';
  return null;
}

// The origin of a server on this computer, as the browser should reach it from a page served from `hostname`.
export function serverOrigin(hostname, port) {
  const host = otherHost(hostname), number = Number(port);
  if (!host || !Number.isInteger(number) || number < 1 || number > 65535) return null;
  return 'http://' + host + ':' + number;
}

// What the address bar accepts: a path on that server, written as `/path?query#hash`, or the full address of the same server.
// Anything else is refused: another scheme, another host or port, `//host`, a backslash form, a control character.
// Returns the normalised path, or { error } saying what to do.
export function previewPath(input, origin) {
  const text = String(input ?? '').trim();
  if (!text) return '/';
  if (text.length > MAX_PATH) return { error: 'That address is too long.' };
  if (/[\u0000-\u001f\u007f-\u009f\s\\]/u.test(text)) return { error: 'Type a path on this server, such as /about.' };
  let url;
  try { url = new URL(/^[?#]/.test(text) ? '/' + text : text, origin + '/'); } catch { return { error: 'Type a path on this server, such as /about.' }; }
  if (url.protocol !== 'http:' || url.origin !== origin) return { error: 'Only paths on this server can be shown. Use Open in browser for other addresses.' };
  return url.pathname + url.search + url.hash;
}

// The widths the preview offers: a phone, a tablet, and the whole panel.
export const WIDTHS = [{ id: 'phone', label: 'Phone', px: 390 }, { id: 'tablet', label: 'Tablet', px: 768 }, { id: 'full', label: 'Full', px: null }];

// The sandbox attribute of the frame. Scripts and forms work. There is no allow-top-navigation, no allow-popups (a popup would
// open without the sandbox), no allow-modals and no allow-downloads. allow-same-origin gives the page its own origin
// (http://localhost:<port>) so its storage and its requests to its own server work; it is safe only because that origin is never
// the app's, which otherHost() guarantees.
export const FRAME_SANDBOX = 'allow-scripts allow-forms allow-same-origin';

// A running server of the session, as its saved state says (the strip's data). Only an action that keeps running has a port.
export function runningServer(session) {
  for (const [id, state] of Object.entries(session?.actions || {})) {
    if (state?.status === 'running' && Number.isInteger(state.port)) return { id, port: state.port, reach: state.reach || 'local' };
  }
  return null;
}
