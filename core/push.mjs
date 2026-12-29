import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { HttpError, record, writeAtomic } from './util.mjs';

// Notifications on a paired phone while its page is closed, with Web Push.
//
// There is no relay of ours. A paired device that turned notifications on gave the app the address of its
// browser's push service; when a session needs a person the app sends that address an empty, VAPID-signed
// request. Nothing about the session leaves the computer: not its name, its project or any text. The
// service worker (web/sw.js) shows a fixed line, and the page then loads the real state over the paired
// connection. Nothing is sent anywhere unless a device subscribed.
//
// The endpoint comes from a device, so it is untrusted: only https addresses on a short list of known push
// services are accepted (see pushEndpoint), nothing is followed on a redirect, and a request that is slow
// is dropped.

const KEY_FILE = 'push-vapid.json';
const TOKEN_SECONDS = 30 * 60;   // push services accept up to 24 hours; a short one limits what a copy of the token is worth
const TIMEOUT_MS = 5000;   // for the whole request, not for silence: a service that trickles bytes is cut off too
// Two budgets per device and hour. Turn ends can be frequent and are least important, so they cannot use up what an approval needs.
export const PUSH_PER_HOUR = 30;   // a session needs the person
export const TURN_PUSH_PER_HOUR = 10;   // a turn ended
const CONTACT = 'https://github.com/kevinsh25/AgentSutra';   // push services want a contact address in the token; this names the project, not the person

const b64u = buffer => Buffer.from(buffer).toString('base64url');

// Push services we accept. Each entry is an exact name or, with a leading dot, any name below it.
const SERVICES = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// For tests only: one more address that counts as a push service, given as an origin such as http://127.0.0.1:4000, so a stand-in
// can be used. It is read only when NODE_ENV is "test", the way AGENTSUTRA_LINEAR_URL is, so no variable in a real
// environment can make the app send to another address.
const testOrigin = () => process.env.NODE_ENV === 'test' && process.env.AGENTSUTRA_PUSH_TEST_ORIGIN ? process.env.AGENTSUTRA_PUSH_TEST_ORIGIN : '';

// The address to send to, or '' when it is not an acceptable push endpoint. The result is rebuilt from what the URL parser
// understood (not from the text it was given), so a trick such as "https://fcm.googleapis.com\@evil.example/" cannot
// mean one host to this check and another to the request.
export function pushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f-\uffff]/.test(value)) return '';
  let url;
  try { url = new URL(value); } catch { return ''; }
  const extra = testOrigin();
  if (extra && url.origin === extra && !url.username && !url.password) return url.href;
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return '';
  const host = url.hostname;
  if (host.length > 253 || host.endsWith('.') || !host.split('.').every(part => LABEL.test(part))) return '';
  const listed = SERVICES.some(name => name.startsWith('.') ? host.length > name.length && host.endsWith(name) : host === name);
  return listed ? url.href : '';
}

export function createPush({ root, targets, drop, markBroken = () => {}, log = () => {} }) {
  let addSecret = () => {};   // set by watch: the private key is then redacted from transcripts, events and logs like every other live secret
  const path = join(root, KEY_FILE);
  let keys = null;   // { privateKey (KeyObject), publicKey (base64url, uncompressed point), id }
  let closed = false;
  const inflight = new Set();

  const fromJwk = jwk => {
    const publicKey = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
    return { privateKey: createPrivateKey({ key: jwk, format: 'jwk' }), publicKey, id: createHash('sha256').update(publicKey).digest('base64url').slice(0, 8) };
  };

  // The key as it is on disk: { keys } when usable, { missing: true } when there is no file, { broken: true } when there is one that
  // cannot be read or understood. A broken file is never replaced: it may be the only copy of the key every subscription was made with.
  function read() {
    if (keys) return { keys };
    let text;
    try { text = readFileSync(path, 'utf8'); } catch (error) { return error?.code === 'ENOENT' ? { missing: true } : { broken: true }; }
    try {
      const saved = JSON.parse(text);
      if (!record(saved) || saved.kty !== 'EC' || saved.crv !== 'P-256' || !saved.d || !saved.x || !saved.y) return { broken: true };
      keys = fromJwk(saved);
      try { chmodSync(path, 0o600); } catch { /* not supported on this platform */ }
      addSecret(saved.d);
      return { keys };
    } catch { return { broken: true }; }
  }
  // Made only when a device is actually turning notifications on, so a computer that never does has no file.
  function ensureKey() {
    const found = read();
    if (found.keys) return found.keys;
    if (found.broken) throw new HttpError(409, 'The notification key file ' + KEY_FILE + ' in the data folder cannot be read. Fix its permissions or remove it, then turn notifications on again on each device.');
    const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
    writeAtomic(path, JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }), 0o600);
    keys = fromJwk(jwk);
    addSecret(jwk.d);
    return keys;
  }
  const status = () => { const found = read(); return found.keys ? 'ready' : found.broken ? 'unreadable' : 'none'; };

  // The token a push service checks: ES256, for this service's origin, valid for a short time.
  function token(audience, now = Date.now()) {
    const text = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64u(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + TOKEN_SECONDS, sub: CONTACT }));
    return text + '.' + b64u(sign('sha256', Buffer.from(text), { key: ensureKey().privateKey, dsaEncoding: 'ieee-p1363' }));
  }

  const sent = { needs: new Map(), turn: new Map() };   // budget -> device id -> times of recent pushes
  function allowed(budget, id, limit, now = Date.now()) {
    const recent = (sent[budget].get(id) || []).filter(time => now - time < 3600000);
    sent[budget].set(id, recent);
    if (recent.length >= limit) return false;
    recent.push(now);
    return true;
  }

  // One request with no body. 404 and 410 mean the browser dropped the subscription; 401 and 403 that it does not accept our key.
  function deliver(endpoint, { urgency, topic, ttl }) {
    return new Promise(resolve => {
      if (closed) return resolve({ status: 0 });
      let url, timer;
      try { url = new URL(endpoint); } catch { return resolve({ status: 0 }); }
      let request;
      const finish = status => { clearTimeout(timer); inflight.delete(request); resolve({ status }); };
      request = (url.protocol === 'http:' ? httpRequest : httpsRequest)(url, {
        method: 'POST', agent: false,
        headers: { authorization: 'vapid t=' + token(url.origin) + ', k=' + ensureKey().publicKey, ttl: String(ttl), urgency, topic, 'content-length': '0' }
      }, response => { response.resume(); finish(response.statusCode || 0); });   // a redirect is an answer like any other: it is not followed
      inflight.add(request);
      timer = setTimeout(() => request.destroy(), TIMEOUT_MS);
      request.on('error', () => finish(0));
      request.end();
    });
  }

  // Tell every device that turned notifications on. Failures are never thrown: this runs beside the event stream.
  // kind is 'approval' (a session needs the person) or 'turn' (a turn ended).
  async function notify(kind) {
    if (closed) return;
    const needs = kind === 'approval';
    const options = needs ? { urgency: 'high', topic: 'needs-you', ttl: 3600 } : { urgency: 'normal', topic: 'turn-done', ttl: 900 };
    const list = targets();
    if (!list.length) return;
    const found = read();
    if (!found.keys) {
      // With the key unreadable nothing is sent and nothing is deleted. With no key at all every address was made under a key that is gone.
      if (found.broken) log('push-key-unreadable');
      else for (const device of list) drop(device.id, 'push-key-changed');
      return;
    }
    await Promise.all(list.map(async device => {
      if (device.push?.keyId !== found.keys.id) { drop(device.id, 'push-key-changed'); return; }   // made under another key: the push service would refuse it
      const endpoint = pushEndpoint(device.push?.endpoint);
      if (!endpoint) { drop(device.id, 'push-refused'); return; }   // a file edited by hand, or an older rule: it is not sent to
      if (!(needs ? allowed('needs', device.id, PUSH_PER_HOUR) : allowed('turn', device.id, TURN_PUSH_PER_HOUR))) { log('push-limited', { name: device.name, id: device.id }); return; }
      const { status } = await deliver(endpoint, options);
      if (closed) return;   // the app is shutting down: its files are no longer ours to write
      if (status === 404 || status === 410) drop(device.id, 'push-expired');
      else if (status === 401 || status === 403) markBroken(device.id);
      else if (status < 200 || status >= 300) log('push-failed', { name: device.name, id: device.id, status });
    }));
  }

  // The events the computer's own notifications use: a session starts waiting for a person (an approval, a question, a plan,
  // a setup that did not finish, a team worker that needs one) or a turn ends. A turn end is news only for a session the person is
  // waiting on: a team's worker or a session an automation started speaks up only when it needs the person.
  function watch(hub) {
    addSecret = value => hub.addSecret(value);
    read();
    const known = new Map();
    const remember = session => known.set(session.id, { status: session.status, pending: session.pending || 0, quiet: !!(session.teamId || session.automationId) });
    for (const session of hub.sessions()) remember(session);
    hub.subscribe(event => {
      if (closed) return;
      if (event.type === 'session.deleted') { known.delete(event.sessionId); return; }
      if (event.type === 'session' && event.session) {
        const before = known.get(event.session.id);
        remember(event.session);
        if (event.session.status === 'waiting' && (before?.status !== 'waiting' || (event.session.pending || 0) > before.pending)) notify('approval').catch(() => {});
      } else if (event.type === 'turn' && known.get(event.sessionId) && !known.get(event.sessionId).quiet) notify('turn').catch(() => {});
    });
  }

  // Stop everything in flight; a late answer is ignored.
  function close() { closed = true; for (const request of inflight) request.destroy(); inflight.clear(); }

  return { publicKey: () => read().keys?.publicKey ?? null, keyId: () => read().keys?.id ?? '', ensureKey, status, token, pushEndpoint, notify, watch, close };
}
