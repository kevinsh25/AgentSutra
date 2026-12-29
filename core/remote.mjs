import { X509Certificate, createHash, createPrivateKey, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPush, pushEndpoint } from './push.mjs';
import { HttpError, newId, record, writeAtomic } from './util.mjs';

// Reaching AgentSutra from a phone or tablet.
//
// Whoever gets in can run programs on this computer through the agents, so
// nothing here widens the default. Remote access exists only when started with
// --remote. A device is let in by a pairing code that someone typed at this
// computer, can be listed and removed, and may use only the routes in
// DEVICE_ROUTES. The connection is encrypted by something that already exists:
// a tunnel or proxy that terminates HTTPS in front of the loopback port
// (--public-host), or a certificate the person supplies (--tls-cert, --tls-key).
// There is no encryption of our own here and no plain HTTP to other machines.

export const DEVICE_COOKIE = 'agentsutra_device';
export const DEVICE_DAYS = 30;
const LIFETIME = DEVICE_DAYS * 86400000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no I, L, O, 0 or 1: they are read wrongly on a phone screen
const CODE_LENGTH = 8;
const CODE_SECONDS = 300;
const CODE_TRIES = 5;          // wrong guesses that destroy a code
const ADDRESS_TRIES = 5;       // wrong guesses from one address before it is refused for a while
const ADDRESS_BLOCK_MS = 15 * 60000;
const GLOBAL_PER_MINUTE = 20;  // attempts from everyone together
const MAX_CODES = 5;
const RENEW_MS = 60000;        // last seen and the lifetime are renewed at most this often
const LOG_LIMIT = 200 * 1024;

const mono = () => Number(process.hrtime.bigint() / 1000000n);   // unaffected by changes to the clock
const sha256 = text => createHash('sha256').update(text).digest('hex');
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

export function isLoopbackAddress(address = '') {
  const a = String(address).replace(/^::ffff:/i, '');
  return a === '::1' || /^127\./.test(a);
}

// What a paired device may call, by route key as the server builds it ("METHOD path" with every
// second path segment written :id). Anything not listed is refused: a new route is closed to
// devices until someone adds it here. A function also looks at the request body.
export const DEVICE_ROUTES = {
  'GET events': true,   // the event stream, which is not an api() route but is gated the same way
  'GET state': true,
  'GET sessions/:id': true,
  'GET sessions/:id/diff': true,
  // The session view marks a session as read. Changing the title, archiving, the permission mode or the model stays closed.
  'PATCH sessions/:id': body => Object.keys(body).length === 1 && body.unread === false,
  'POST sessions/:id/messages': true,
  'POST sessions/:id/interrupt': true,
  'POST sessions/:id/permissions/:id': true,   // "always" from a device is answered as a plain "allow": see deviceDecision
  'GET sessions/:id/attachments/:id': true,    // pictures and files already shown in a conversation the device can read
  // A device manages only its own notification subscription (core/routes/remote.mjs): the device is the one the cookie names, never one from the request.
  'GET push': true,
  'POST push': body => Object.keys(body).length === 0,   // makes the notification key if there is none, and returns its public half
  'PUT push': body => Object.keys(body).every(key => key === 'endpoint'),   // the route itself refuses a missing or wrong address
  'DELETE push': true
};

// "Always allow" can change an agent's permission mode or save rules into the project, and those
// outlive the device. A device answers this one request and nothing more.
export const deviceDecision = decision => decision === 'always' ? 'allow' : decision;

// What a device is told about agents and projects: enough to label a session, nothing about how
// this computer is set up. Agent commands and their arguments are where people put tokens.
const agentForDevice = p => ({ id: p.id, label: p.custom && p.command && String(p.label).startsWith(String(p.command).slice(0, 40)) ? 'Custom agent' : p.label,
  kind: p.kind, available: !!p.available, enabled: p.enabled !== false, models: Array.isArray(p.models) ? p.models : [] });
const projectForDevice = p => ({ id: p.id, name: p.name, git: p.git });
// A session names its folders. A device keeps the working folder, which every transcript and diff shows anyway,
// and loses the project's own folder and the data folder that a worktree's full path would give away.
// A setup result keeps the program that ran, and a project's actions keep their ports: a device is told how setup ended, not what
// was run, and does not see actions at all (it cannot run them either).
const sessionForDevice = s => {
  if (!s) return s;
  const { actions, ...rest } = s;
  const shown = rest.setup ? { ...rest, setup: { ...rest.setup, command: undefined, args: undefined } } : rest;
  return !shown.worktree ? shown : { ...shown, worktree: { ...shown.worktree, repo: undefined, path: undefined } };
};
// A reply to a device, whichever route made it: whatever is, or holds, a session's meta goes through sessionForDevice. It is decided by
// the shape (an object with an id and a projectId), not by the route, so a new route or a session without a worktree cannot leak
// what a worktree-only check would have missed. Lists, and the wrappers { session } and { sessions }, are followed.
export function replyForDevice(reply) {
  if (Array.isArray(reply)) return reply.map(replyForDevice);
  if (!record(reply)) return reply;
  if (typeof reply.id === 'string' && typeof reply.projectId === 'string') return sessionForDevice(reply);
  const out = { ...reply };
  for (const key of ['session', 'sessions']) if (key in out) out[key] = replyForDevice(out[key]);
  return out;
}
// Events a device stream may carry. Anything not listed is dropped, so a new kind of event is closed to devices too.
const DEVICE_EVENTS = {
  hello: e => e, session: e => ({ ...e, session: sessionForDevice(e.session) }), 'session.deleted': e => e, item: e => e, delta: e => e, turn: e => e, state: e => e,
  projects: e => ({ ...e, projects: (e.projects || []).map(projectForDevice) })
};
export const eventForDevice = event => DEVICE_EVENTS[event?.type]?.(event) ?? null;

// Headers a tunnel or proxy adds. The computer's own browser never sends them.
const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server', 'x-original-host',
  'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'tailscale-user-login', 'via'];

const wildcardHosts = new Set(['0.0.0.0', '::']);
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);

// Check the command line and return the settings for startServer, or undefined when
// remote access was not asked for. Throws an Error whose message says what to do.
export function remoteFromFlags({ remote, publicHost, tlsCert, tlsKey, host }) {
  const named = [publicHost, tlsCert, tlsKey].some(value => value !== undefined);
  if (!remote) {
    if (named) throw new Error('--public-host, --tls-cert and --tls-key only work together with --remote.');
    return undefined;
  }
  const tls = tlsCert !== undefined || tlsKey !== undefined;
  if (publicHost !== undefined && tls) throw new Error('Choose one of --public-host or --tls-cert with --tls-key, not both.');
  if (publicHost === undefined && !tls) throw new Error(REFUSAL);
  if (tls) {
    if (!tlsCert || !tlsKey) throw new Error('--tls-cert and --tls-key go together: give the certificate file and its private key file.');
    if (host !== undefined && !wildcardHosts.has(host) && !loopbackHosts.has(host)) {
      throw new Error('With --tls-cert, --host must be 0.0.0.0, :: or a loopback address, so the private link also works on this computer. Use a firewall to limit who can connect.');
    }
    return { tlsCert, tlsKey };
  }
  if (host !== undefined && !loopbackHosts.has(host)) throw new Error('With --public-host the app listens on this computer only, because the tunnel or proxy connects to it. Remove --host ' + host + '.');
  return { publicHost: normalizePublicHost(publicHost) };
}

const REFUSAL = `Remote access needs an encrypted connection, and AgentSutra cannot make one by itself. Pick one:

  --remote --public-host NAME
      A tunnel or proxy you run (Tailscale Serve, Cloudflare Tunnel, a reverse proxy) serves
      https://NAME and forwards to this app on this computer. The app still listens on
      127.0.0.1 only.

  --remote --tls-cert FILE --tls-key FILE [--host ADDRESS]
      You supply a certificate and its private key, and the app serves HTTPS itself.

See docs/remote.md.`;

function normalizePublicHost(value) {
  const name = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(name) || /\.\./.test(name)) {
    throw new Error('--public-host takes only the name people will open, such as pc.example.ts.net, without https:// or a path.');
  }
  return name;
}

const splitHost = header => {
  const text = String(header || '').toLowerCase();
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(text) || [];
  return { name: (match[1] || '').replace(/^\[|\]$/g, ''), port: match[2] || '' };
};

export function createRemote({ root, publicHost, tlsCert, tlsKey, recheckMs = 5000, codeSeconds = CODE_SECONDS }) {
  let tls = null, certificate = null;
  if (tlsCert) {
    let cert, key;
    try { cert = readFileSync(resolve(tlsCert)); } catch (error) { throw new Error('Could not read the certificate file ' + tlsCert + ': ' + error.message); }
    try { key = readFileSync(resolve(tlsKey)); } catch (error) { throw new Error('Could not read the private key file ' + tlsKey + ': ' + error.message); }
    try {
      certificate = new X509Certificate(cert);
      if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error('the key does not belong to the certificate');
    } catch (error) { throw new Error('The certificate and key cannot be used: ' + error.message); }
    if (new Date(certificate.validTo) < new Date()) throw new Error('The certificate expired on ' + certificate.validTo + '.');
    tls = { cert, key };
  } else if (!publicHost) throw new Error(REFUSAL);

  const devicesPath = join(root, 'devices.json');
  const logPath = join(root, 'remote-log.jsonl');
  const publicDir = fileURLToPath(new URL('./pair/', import.meta.url));
  let port = 0, tunnelPort = 0;

  // ---- devices: only the SHA-256 of each token is kept ---------------------
  let devices = [];
  try {
    const saved = JSON.parse(readFileSync(devicesPath, 'utf8'));
    if (Array.isArray(saved.devices)) devices = saved.devices.filter(d => record(d) && typeof d.hash === 'string' && typeof d.id === 'string');
  } catch { /* none yet, or unreadable: nobody is paired */ }
  const byHash = () => new Map(devices.map(device => [device.hash, device]));
  const persist = () => writeAtomic(devicesPath, JSON.stringify({ version: 1, devices }, null, 2), 0o600);
  const visible = d => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeen: d.lastSeen, lastAddr: d.lastAddr, expiresAt: d.expiresAt, notifications: !!d.push && !d.push.broken && valid(d), notificationsBroken: !!d.push?.broken && valid(d) });

  // A device is valid until it has gone unused for DEVICE_DAYS. A clock moved far into the past
  // would otherwise stretch that, so an expiry further away than the lifetime is refused too.
  const valid = (device, now = Date.now()) => now < device.expiresAt && device.expiresAt - now <= LIFETIME + 86400000;

  // ---- notifications (core/push.mjs): the subscription's address is kept with the device and is never shown ----
  function setPush(id, endpoint, keyId = '') {
    const device = devices.find(d => d.id === id);
    if (!device) return false;
    if (endpoint) device.push = { endpoint, keyId, since: Date.now() }; else delete device.push;
    persist();
    log(endpoint ? 'push-on' : 'push-off', { name: device.name, id });
    return true;
  }
  // A push service answered 401 or 403: it does not accept our key for this subscription. It is kept, marked, so the page can say so.
  function markBroken(id) {
    const device = devices.find(d => d.id === id);
    if (!device?.push || device.push.broken) return;
    device.push.broken = true;
    persist();
    log('push-broken', { name: device.name, id });
  }
  // Only devices that are still signed in are sent to: a phone nobody uses any more must not stay a target until it next shows its cookie.
  const push = createPush({ root, targets: () => devices.filter(d => d.push && !d.push.broken && valid(d)), markBroken,
    drop: (id, why) => { if (setPush(id, '')) log(why, { id }); }, log });

  // ---- the log the Devices page shows --------------------------------------
  function log(event, fields = {}) {
    try {
      if (existsSync(logPath) && statSync(logPath).size > LOG_LIMIT) {
        writeAtomic(logPath, readFileSync(logPath, 'utf8').split('\n').filter(Boolean).slice(-300).join('\n') + '\n');
      }
      appendFileSync(logPath, JSON.stringify({ t: Date.now(), event, ...fields }) + '\n', { mode: 0o600 });
    } catch { /* a full disk must not stop sign-in checks */ }
  }
  function readLog(limit = 100) {
    try {
      return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).slice(-limit).reverse().flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    } catch { return []; }
  }

  // ---- addresses -------------------------------------------------------------
  // Behind a tunnel every connection comes from the proxy on loopback, so the address the proxy
  // appended to X-Forwarded-For is the best there is. It is shown to the person and used to slow
  // guessing, never to decide who may do what: the code limits below do not depend on it.
  function addressOf(request) {
    const socket = String(request.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    if (!publicHost || !isLoopbackAddress(socket)) return socket;
    const forwarded = String(request.headers['x-forwarded-for'] || '').split(',').map(part => part.trim()).filter(Boolean).pop();
    return (forwarded || socket).slice(0, 64).replace(/[^0-9a-fA-F:.]/g, '');
  }

  // ---- which Host is this? ---------------------------------------------------
  // With a public host there are two ports. The tunnel is pointed at its own, and whatever arrives
  // there is somebody else's device, whatever Host it claims: the tunnel connects from this computer,
  // so neither the socket nor the Host header could tell a visitor from the owner on a shared port.
  function hostKind(request, viaTunnel) {
    const header = String(request.headers.host || '').toLowerCase();
    const { name, port: hostPort } = splitHost(header);
    if (publicHost) {
      if (viaTunnel) return header === publicHost || header === publicHost + ':443' ? 'public' : null;
      return LOOPBACK_NAMES.has(name) && (!hostPort || hostPort === String(port)) && !FORWARDED.some(h => request.headers[h] !== undefined) ? 'owner' : null;
    }
    if (LOOPBACK_NAMES.has(name) && (!hostPort || hostPort === String(port))) return 'owner';
    try {   // the Host header is whatever the client sent, so a name the certificate API rejects is simply not ours
      if (certificate && name && (isIP(name) ? certificate.checkIP(name) : certificate.checkHost(name))) return 'public';
    } catch { /* fall through */ }
    return null;
  }
  const publicOrigin = request => 'https://' + (publicHost || String(request.headers.host || '').toLowerCase());

  // ---- pairing codes ---------------------------------------------------------
  const codes = new Map();          // code -> { expires (monotonic ms), fails }
  const addressFails = new Map();   // address -> { fails, until }
  let recent = [];                  // monotonic times of recent attempts, everyone together
  const normalizeCode = text => String(text || '').toUpperCase().replace(/[\s-]/g, '');
  const grouped = code => code.slice(0, 4) + '-' + code.slice(4);
  const pruneCodes = () => { const t = mono(); for (const [code, entry] of codes) if (entry.expires <= t) codes.delete(code); };

  function pairUrl() {
    if (publicHost) return 'https://' + publicHost + '/pair';
    const names = String(certificate?.subjectAltName || '').split(/,\s*/).map(entry => entry.split(/:(.*)/s)).filter(([kind, value]) => value && /^(DNS|IP Address)$/.test(kind) && !value.includes('*'));
    const name = names[0]?.[1];
    return name ? 'https://' + (name.includes(':') ? '[' + name + ']' : name) + (port && port !== 443 ? ':' + port : '') + '/pair' : null;
  }

  function createCode() {
    pruneCodes();
    while (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value);   // the oldest dialog gives way
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    codes.set(code, { expires: mono() + codeSeconds * 1000, fails: 0 });
    log('code-created');
    return { code: grouped(code), seconds: codeSeconds, url: pairUrl() };
  }

  function claim(codeText, nameText, address) {
    const t = mono();
    recent = recent.filter(time => t - time < 60000);
    if (recent.length >= GLOBAL_PER_MINUTE) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
    const known = addressFails.get(address);
    if (known && known.until > t) throw new HttpError(429, 'Too many wrong codes from this address. Try again later.');
    recent.push(t);
    pruneCodes();

    // Compare digests (always the same length) against every live code with no early exit, so timing says nothing about how close a guess was.
    const given = createHash('sha256').update(normalizeCode(codeText)).digest();
    let hit = null;
    for (const code of codes.keys()) if (timingSafeEqual(createHash('sha256').update(code).digest(), given)) hit = code;
    if (!hit) {
      for (const [code, entry] of codes) if (++entry.fails >= CODE_TRIES) codes.delete(code);
      const entry = addressFails.get(address) || { fails: 0, until: 0 };
      if (++entry.fails >= ADDRESS_TRIES) { entry.fails = 0; entry.until = t + ADDRESS_BLOCK_MS; }
      addressFails.set(address, entry);
      if (addressFails.size > 500) for (const [key, value] of addressFails) if (value.until <= t) addressFails.delete(key);
      log('pair-failed', { addr: address });
      throw new HttpError(400, 'That code is not valid or has expired. Ask for a new one on the computer.');
    }
    codes.delete(hit);
    addressFails.delete(address);

    // No control, invisible or direction-changing characters: the name is shown in the Devices list and the log.
    const name = String(nameText || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/gu, '').trim().slice(0, 40) || 'Unnamed device';
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const device = { id: newId('d_'), name, hash: sha256(token), createdAt: now, lastSeen: now, lastAddr: address, expiresAt: now + LIFETIME };
    devices.push(device);
    persist();
    log('paired', { name, addr: address, id: device.id });
    return { token, device: visible(device) };
  }

  const cookieFor = token => DEVICE_COOKIE + '=' + token + '; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=' + LIFETIME / 1000;
  const cookieOf = request => {
    for (const part of (request.headers.cookie || '').split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === DEVICE_COOKIE) return rest.join('=');
    }
    return '';
  };

  // The device a request belongs to, or null. Renews last seen and the lifetime, and the cookie with them.
  function authenticate(request, response) {
    const token = cookieOf(request);
    if (!token) return null;
    const device = byHash().get(sha256(token));
    if (!device) return null;
    const now = Date.now();
    if (!valid(device, now)) {
      devices = devices.filter(d => d !== device);
      persist();
      log('expired', { name: device.name, id: device.id });
      return null;
    }
    device.lastAddr = addressOf(request);
    if (now - device.lastSeen >= RENEW_MS || now < device.lastSeen) {
      device.lastSeen = now;
      device.expiresAt = now + LIFETIME;
      persist();
      response?.setHeader('set-cookie', cookieFor(token));
    }
    return visible(device);
  }

  // ---- devices that are connected for events ----------------------------------
  const watching = new Map();   // response -> { id, streams }
  let timer = null;
  const dropStream = (response, entry) => { watching.delete(response); entry.streams.delete(response); try { response.end(); response.destroy(); } catch { /* already closed */ } };
  function recheck() {
    // A device that expired is removed here, with its subscription address, not only when it next presents its cookie.
    const expired = devices.filter(d => !valid(d));
    if (expired.length) {
      devices = devices.filter(d => valid(d));
      persist();
      for (const d of expired) log('expired', { name: d.name, id: d.id });
    }
    for (const [response, entry] of watching) {
      const device = devices.find(d => d.id === entry.id);
      if (!device || !valid(device)) dropStream(response, entry);
    }
  }
  function endStreams(id) { for (const [response, entry] of watching) if (!id || entry.id === id) dropStream(response, entry); }

  function revoke(id) {
    const device = devices.find(d => d.id === id);
    if (!device) return false;
    devices = devices.filter(d => d !== device);
    persist();
    log('removed', { name: device.name, id });
    endStreams(id);
    return true;
  }
  function revokeAll() {
    const count = devices.length;
    devices = [];
    persist();
    log('removed-all', { count });
    endStreams();
    return count;
  }

  // ---- the pairing page (the only thing served without a session) --------------
  const page = name => readFileSync(join(publicDir, name));
  const headers = type => ({
    'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  });
  const jsonReply = (response, status, body, extra = {}) => {
    const text = JSON.stringify(body);
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-length': Buffer.byteLength(text), ...extra });
    response.end(text);
  };

  // Runs first for every request. Returns { handled } when the request was answered here, else the kind of Host it came with.
  async function preflight(request, response, url, { readBody, viaTunnel = false }) {
    const kind = hostKind(request, viaTunnel);
    if (!kind) {
      throw new HttpError(403, !publicHost ? 'Open AgentSutra with the address it printed at startup.'
        : viaTunnel ? 'This port answers only as https://' + publicHost + '. Set the tunnel or proxy to pass the Host header through unchanged.'
        : 'Open AgentSutra with the address it printed at startup. A tunnel or proxy must point at port ' + tunnelPort + ', not this one.');
    }
    // Only for the public name: sent to https://localhost it would force HTTPS on every other local app in that browser.
    if (kind === 'public') response.setHeader('strict-transport-security', 'max-age=15552000');
    if (kind === 'owner') {
      // The launch link and the administrator session belong to this computer. A request that claims a
      // local Host but arrives over the network is somebody else.
      if (!isLoopbackAddress(request.socket.remoteAddress)) throw new HttpError(403, 'Open AgentSutra with the address it printed at startup.');
      return { kind };
    }
    if (url.pathname === '/' && url.searchParams.has('token')) throw new HttpError(403, 'The private link only works on the computer running AgentSutra. Pair this device instead.');
    const path = url.pathname;
    if (path === '/pair' || path === '/pair/' || path === '/pair/app.mjs') {
      if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      response.writeHead(200, headers(path === '/pair/app.mjs' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8'));
      response.end(page(path === '/pair/app.mjs' ? 'app.mjs' : 'pair.html'));
      return { handled: true };
    }
    if (path === '/pair/claim') {
      if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      if (request.headers.origin !== publicOrigin(request)) throw new HttpError(403, 'Cross-site requests are not allowed.');
      if (!(request.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
      const body = await readBody(request, 4096);
      const { token, device } = claim(body.code, body.name, addressOf(request));
      jsonReply(response, 200, { ok: true, name: device.name, days: DEVICE_DAYS }, { 'set-cookie': cookieFor(token) });
      return { handled: true };
    }
    return { kind };
  }

  return {
    tls, publicHost, certificate,
    listening(actualPort, actualTunnelPort = 0) { port = actualPort; tunnelPort = actualTunnelPort; timer ??= setInterval(recheck, recheckMs).unref(); },
    push, setPush, pushEndpoint, preflight, authenticate, createCode, claim, revoke, revokeAll, readLog,
    list: () => devices.map(visible),
    publicAsset: path => path === '/manifest.webmanifest' || path === '/icon.svg' || path.startsWith('/icons/'),
    // The owner's cookie is Secure when the connection is HTTPS. On plain loopback it is not, because
    // Safari refuses Secure cookies there and nobody can read loopback traffic from outside.
    ownerCookieFlags: request => request.socket.encrypted ? '; Secure' : '',
    publicOrigin,
    // Devices must send the configured origin on every change, and on reads when they send one at all.
    checkOrigin(request) {
      const origin = request.headers.origin;
      const safe = request.method === 'GET' || request.method === 'HEAD';
      if (origin ? origin !== publicOrigin(request) : !safe) throw new HttpError(403, 'Cross-site requests are not allowed.');
    },
    gate(route, body) {
      const rule = DEVICE_ROUTES[route];
      if (!rule || (typeof rule === 'function' && body !== undefined && !rule(body))) throw new HttpError(403, 'This device is not allowed to do that. Use the computer.');
    },
    attachStream(response, id, streams) {
      watching.set(response, { id, streams });
      response.on('close', () => watching.delete(response));
    },
    // What a device is told about the computer: no folders, no connection or agent settings.
    decorate(state, device) {
      if (!device) return { ...state, remote: { enabled: true, device: null } };
      const sandboxed = new Set(state.projects.filter(project => project.sandbox).map(project => project.id));   // a session may say that it is sandboxed, nothing about how
      return { ...state, home: '', dataDir: '', automations: [], settings: { theme: state.settings.theme },
        providers: state.providers.map(agentForDevice), projects: state.projects.map(projectForDevice), sessions: state.sessions.map(session => sandboxed.has(session.projectId) ? { ...sessionForDevice(session), sandboxed: true } : sessionForDevice(session)),
        remote: { enabled: true, device: device.name } };
    },
    sessionForDevice, replyForDevice,
    close() { clearInterval(timer); push.close(); endStreams(); }
  };
}
