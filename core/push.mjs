import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { record, writeAtomic } from './util.mjs';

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
const TIMEOUT_MS = 5000;
export const PUSH_PER_HOUR = 30;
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

export function createPush({ root, targets, drop, log = () => {} }) {
  let addSecret = () => {};   // set by watch: the private key is then redacted from transcripts, events and logs like every other live secret
  const path = join(root, KEY_FILE);
  let keys = null;   // { privateKey (KeyObject), publicKey (base64url, uncompressed point) }

  // Made once, on first use, so a computer that never turns notifications on never has the file.
  function load() {
    if (keys) return keys;
    let jwk;
    try { const saved = JSON.parse(readFileSync(path, 'utf8')); if (record(saved) && saved.kty === 'EC' && saved.crv === 'P-256' && saved.d && saved.x && saved.y) jwk = saved; } catch { /* none yet, or unreadable */ }
    if (!jwk) {
      jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
      writeAtomic(path, JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }), 0o600);
    }
    if (existsSync(path)) { try { chmodSync(path, 0o600); } catch { /* not supported on this platform */ } }
    addSecret(jwk.d);
    keys = { privateKey: createPrivateKey({ key: jwk, format: 'jwk' }), publicKey: b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])) };
    return keys;
  }

  // The token a push service checks: ES256, for this service's origin, valid for a short time.
  function token(audience, now = Date.now()) {
    const text = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64u(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + TOKEN_SECONDS, sub: CONTACT }));
    return text + '.' + b64u(sign('sha256', Buffer.from(text), { key: load().privateKey, dsaEncoding: 'ieee-p1363' }));
  }

  const sent = new Map();   // device id -> times of recent pushes
  function allowed(id, now = Date.now()) {
    const recent = (sent.get(id) || []).filter(time => now - time < 3600000);
    sent.set(id, recent);
    if (recent.length >= PUSH_PER_HOUR) return false;
    recent.push(now);
    return true;
  }

  // One request with no body. 404 and 410 mean the browser dropped the subscription.
  function deliver(endpoint, { urgency, topic, ttl }) {
    return new Promise(resolve => {
      let url;
      try { url = new URL(endpoint); } catch { return resolve({ status: 0 }); }
      const request = (url.protocol === 'http:' ? httpRequest : httpsRequest)(url, {
        method: 'POST', agent: false, timeout: TIMEOUT_MS,
        headers: { authorization: 'vapid t=' + token(url.origin) + ', k=' + load().publicKey, ttl: String(ttl), urgency, topic, 'content-length': '0' }
      }, response => { response.resume(); resolve({ status: response.statusCode || 0 }); });   // a redirect is an answer like any other: it is not followed
      request.on('timeout', () => request.destroy());
      request.on('error', () => resolve({ status: 0 }));
      request.end();
    });
  }

  // Tell every device that turned notifications on. Failures are never thrown: this runs beside the event stream.
  async function notify(kind) {
    const options = kind === 'approval' ? { urgency: 'high', topic: 'needs-you', ttl: 3600 } : { urgency: 'normal', topic: 'turn-done', ttl: 900 };
    await Promise.all(targets().map(async device => {
      const endpoint = pushEndpoint(device.push?.endpoint);
      if (!endpoint) { drop(device.id, 'push-refused'); return; }   // a file edited by hand, or an older rule: it is not sent to
      if (!allowed(device.id)) { log('push-limited', { name: device.name, id: device.id }); return; }
      const { status } = await deliver(endpoint, options);
      if (status === 404 || status === 410) drop(device.id, 'push-expired');
      else if (status < 200 || status >= 300) log('push-failed', { name: device.name, id: device.id, status });
    }));
  }

  // The events the computer's own notifications use: a session starts waiting for a person (an approval, a question, a plan,
  // a setup that did not finish, a team worker that needs one) or a turn ends.
  function watch(hub) {
    addSecret = value => hub.addSecret(value);
    if (existsSync(path)) load();
    const known = new Map();
    for (const session of hub.sessions()) known.set(session.id, { status: session.status, pending: session.pending || 0 });
    hub.subscribe(event => {
      if (!targets().length) { if (event.type === 'session' && event.session) known.set(event.session.id, { status: event.session.status, pending: event.session.pending || 0 }); else if (event.type === 'session.deleted') known.delete(event.sessionId); return; }
      if (event.type === 'session.deleted') known.delete(event.sessionId);
      else if (event.type === 'session' && event.session) {
        const before = known.get(event.session.id), pending = event.session.pending || 0;
        known.set(event.session.id, { status: event.session.status, pending });
        if (event.session.status === 'waiting' && (before?.status !== 'waiting' || pending > before.pending)) notify('approval').catch(() => {});
      } else if (event.type === 'turn') notify('turn').catch(() => {});
    });
  }

  return { publicKey: () => load().publicKey, token, pushEndpoint, notify, watch };
}
