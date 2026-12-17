// Where a running action's server is shown. Pure functions, no page access, so they are tested without a browser.
//
// The app puts its launch cookie on the name it is opened under (127.0.0.1), and a cookie belongs to a host name, not to a port, so
// any other server on that name receives it. The page in the preview is written by an agent, so it is never served from a name that
// holds a cookie of any AgentSutra: it is shown as http://preview.localhost:<port>. Browsers resolve *.localhost to this computer, and
// a host-only cookie of "localhost" or "127.0.0.1" is not sent to a subdomain, whichever instance set it. The app itself never answers
// under that name. When the app is open under any name but 127.0.0.1 or [::1] (localhost, a public host, a tunnel) there is no preview.
const MAX_PATH = 2000;
export const PREVIEW_HOST = 'preview.localhost';

// The name the server is shown under, or null when the app was opened under a name this cannot be done for.
export function otherHost(hostname) {
  const name = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return name === '127.0.0.1' || name === '::1' ? PREVIEW_HOST : null;
}

// The origin of a server on this computer, as the browser should reach it from a page served from `hostname`.
export function serverOrigin(hostname, port) {
  const host = otherHost(hostname), number = Number(port);
  if (!host || !Number.isInteger(number) || number < 1 || number > 65535) return null;
  return 'http://' + host + ':' + number;
}

// Whether a host name (as URL parsing writes it) is this computer: localhost, 127.0.0.0/8, 0.0.0.0, ::1, ::, or an IPv4-mapped one.
export function isLoopback(hostname) {
  let name = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  if (name === 'localhost' || name === '::1' || name === '::') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return name.startsWith('127.') || name === '0.0.0.0';
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(name);
  return !!mapped && (parseInt(mapped[1], 16) >> 8 === 127 || (parseInt(mapped[1], 16) === 0 && parseInt(mapped[2], 16) === 0));
}

// A link made from text that someone else wrote. Returns the address to put in the link, or null to show the text without a link.
// Anything that is not http or https is refused. An address on this computer would send the app's cookie to that program when the
// link is followed from the app's own name, so it is rewritten to the preview name (any spelling of the loopback address, any
// port), and shown as text when that is not possible: an https address, the app's own port, or an app opened under another name.
export function linkTarget(value, here = globalThis.location) {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!isLoopback(url.hostname)) return url.href;
  if (!here || url.protocol !== 'http:') return here ? null : url.href;
  const port = url.port || '80';
  if (port === (here.port || '80')) return null;
  const origin = serverOrigin(here.hostname, port);
  return origin ? origin + url.pathname + url.search + url.hash : null;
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
