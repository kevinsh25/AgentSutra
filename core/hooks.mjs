import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hookKey } from './scheduler.mjs';
import { createSecrets } from './secrets.mjs';
import { HttpError, record, writeAtomic } from './util.mjs';

// POST /hooks/<automation id>: the one route that is not behind the launch token cookie and the Origin check, because
// its caller is a program (GitHub, a CI job, curl). What protects it instead:
//   - a secret that the app made, shown once and kept in secrets.json, which the caller proves it holds with an HMAC of
//     the raw body (X-Hub-Signature-256, GitHub's own format, or X-AgentSutra-Signature), compared in constant time;
//   - the Host check, which still runs before this code (core/server.mjs);
//   - a body of at most 256 KB, JSON or text, read for at most 10 seconds and never past the limit (a larger one is answered 413 and the
//     connection is closed), a limit on accepted calls per automation and one on failed attempts;
//   - no replays: a GitHub delivery id (X-GitHub-Delivery) seen before, or an X-AgentSutra-Signature call whose signed timestamp is more than
//     five minutes off or whose (timestamp, signature) was seen, is answered 202 and starts nothing. What was seen is kept in hook-replays.json;
//   - an answer that does not say whether the automation exists, and takes about as long either way.
// It answers on the loopback listener, and on the tunnel's listener only for an automation whose owner switched that on.

export const BODY_LIMIT = 256 * 1024;
export const ACCEPTED_PER_MINUTE = 30;   // per automation
export const FAILED_PER_MINUTE = 60;     // everyone together
export const READ_MS = 10000;            // the whole body must arrive within this time
export const LINGER_MS = 1000;           // after a refusal, how long the connection stays open to let the sender read the answer
export const LINGER_BYTES = 256 * 1024;  // and how much of the unwanted body is thrown away in that time before the socket is left unread
export const TIMESTAMP_WINDOW = 5 * 60;  // seconds either way
export const REMEMBERED = 300;           // delivery ids and signature pairs kept per automation
const MINUTE = 60000;
const TYPES = /^(application\/(json|[a-z0-9.+-]*\+json|x-www-form-urlencoded)|text\/)/i;
const NO_SECRET = Buffer.alloc(32, 7);   // what a missing automation is checked against, so that the check costs the same

const mac = (secret, body) => createHmac('sha256', secret).update(body).digest();
// "sha256=<64 hex digits>" as 32 bytes, or null for anything else.
const parseSignature = value => {
  const match = /^sha256=([0-9a-f]{64})$/i.exec(typeof value === 'string' ? value.trim() : '');
  return match ? Buffer.from(match[1], 'hex') : null;
};

export function createHooks({ scheduler, root, clock = Date.now, readMs = READ_MS }) {
  const secrets = createSecrets(root);
  const accepted = new Map();   // automation id -> times of accepted calls
  let failed = [];

  // What was seen, per automation: { d: [delivery ids], p: ["timestamp.signature", ...] }, newest last.
  const replayFile = root ? join(root, 'hook-replays.json') : null;
  let seen = {};
  try { const data = replayFile && JSON.parse(readFileSync(replayFile, 'utf8')); if (record(data)) seen = data; } catch { /* none yet */ }
  const remember = (id, kind, key) => {
    const entry = record(seen[id]) ? seen[id] : (seen[id] = { d: [], p: [] });
    if (!Array.isArray(entry[kind])) entry[kind] = [];
    entry[kind].push(key);
    if (entry[kind].length > REMEMBERED) entry[kind] = entry[kind].slice(-REMEMBERED);
    for (const other of Object.keys(seen)) if (!scheduler.hookTarget(other)) delete seen[other];   // an automation that is gone
    if (replayFile) try { writeAtomic(replayFile, JSON.stringify(seen)); } catch { /* the memory still works until restart */ }
  };
  const was = (id, kind, key) => !!seen[id] && Array.isArray(seen[id][kind]) && seen[id][kind].includes(key);

  const reply = (response, status, body, close = false) => {
    const text = JSON.stringify(body);
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-length': Buffer.byteLength(text), ...(close ? { connection: 'close' } : {}) });
    response.end(text);
  };
  // Answers and stops reading: the rest of a body that is not wanted is never taken in, and the connection is closed once the answer is out.
  const refuse = (request, response, status, body) => {
    const socket = request.socket;
    request.pause();
    // Node closes the socket by itself as soon as an answer with "Connection: close" is out. Closing a socket that still holds unread data
    // sends a reset, and on macOS and BSD a reset throws away what the sender has not read yet, so the sender never sees the answer.
    // So this socket is only half-closed at that point (a FIN). What still arrives is thrown away, never kept, up to LINGER_BYTES, then
    // the socket is not read at all, so the sender's own buffers fill and it has to wait. After LINGER_MS the socket is destroyed.
    let discarded = 0;
    const onData = chunk => { discarded += chunk.length; if (discarded > LINGER_BYTES) socket.pause(); };
    socket.destroySoon = () => { if (!socket.destroyed) socket.end(); };
    socket.on('data', onData);
    socket.once('close', () => socket.off('data', onData));
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
    reply(response, status, body, true);
    // The parser has its own reader on the socket: let the unwanted body run through it (nothing is collected) so the socket keeps draining.
    response.once('finish', () => request.resume());
  };
  const tooBig = () => new HttpError(413, 'The body is larger than ' + BODY_LIMIT / 1024 + ' KB.');

  function readRaw(request) {
    return new Promise((resolve, reject) => {
      const declared = Number(request.headers['content-length']);
      if (declared > BODY_LIMIT) return reject(tooBig());
      const chunks = [];
      let size = 0;
      const timer = setTimeout(() => { cleanup(); reject(new HttpError(408, 'The body did not arrive within ' + readMs / 1000 + ' seconds.')); }, readMs);
      const cleanup = () => { clearTimeout(timer); request.off('data', onData); request.off('end', onEnd); request.off('error', onError); };
      const onData = chunk => { size += chunk.length; if (size > BODY_LIMIT) { cleanup(); reject(tooBig()); } else chunks.push(chunk); };
      const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
      const onError = error => { cleanup(); reject(error); };
      request.on('data', onData); request.on('end', onEnd); request.on('error', onError);
    });
  }

  // `remote` is true for a request that came through the tunnel's listener (or, with an own certificate, by a name that is not this computer's).
  async function handle(request, response, id, { remote }) {
    if (request.method !== 'POST') return refuse(request, response, 405, { error: 'Send a POST.' });
    if (!TYPES.test(request.headers['content-type'] || '')) return refuse(request, response, 415, { error: 'Send JSON or text.' });
    const failedReply = () => {
      const t = clock();
      failed = failed.filter(time => t - time < MINUTE);
      const crowded = failed.length >= FAILED_PER_MINUTE;
      if (!crowded) failed.push(t);
      return crowded ? ['429', { error: 'Too many failed attempts. Try again in a minute.' }] : ['401', { error: 'Not authorized.' }];
    };
    // Through the tunnel, an automation that does not take calls from there (or no automation at all) is refused before a byte of body is read,
    // and the answer is the same for both.
    if (remote) {
      const early = scheduler.hookTarget(id);
      if (!scheduler.hookTunnelOpen() || !early || !early.tunnel) { const [status, body] = failedReply(); return refuse(request, response, Number(status), body); }
    }
    let raw;
    try { raw = await readRaw(request); } catch (error) {
      if (error instanceof HttpError) return refuse(request, response, error.status, { error: error.message });
      return refuse(request, response, 400, { error: 'The body could not be read.' });
    }
    const t = clock();
    const target = scheduler.hookTarget(id);
    const open = !!target && (!remote || target.tunnel);
    // A secret is read for every call, found or not, and the signature is computed and compared the same way.
    const stored = secrets.get(hookKey(id));
    const secret = open && stored ? stored : null;
    const key = secret || NO_SECRET;
    const hub = parseSignature(request.headers['x-hub-signature-256']);
    const own = parseSignature(request.headers['x-agentsutra-signature']);
    // The AgentSutra form signs "<unix seconds>.<body>" and must come within five minutes of now.
    const stamp = typeof request.headers['x-agentsutra-timestamp'] === 'string' ? request.headers['x-agentsutra-timestamp'].trim() : '';
    const stampOk = /^\d{9,12}$/.test(stamp) && Math.abs(t / 1000 - Number(stamp)) <= TIMESTAMP_WINDOW;
    const hubGood = !!hub && timingSafeEqual(hub, mac(key, raw));
    const ownGood = !!own && stampOk && timingSafeEqual(own, mac(key, Buffer.concat([Buffer.from(stamp + '.'), raw])));
    const good = (hubGood || ownGood) && !!secret;

    if (!good) {
      const [status, body] = failedReply();
      return reply(response, Number(status), body);
    }
    // A call that was made before is acknowledged and ignored.
    const delivery = typeof request.headers['x-github-delivery'] === 'string' ? request.headers['x-github-delivery'].trim().slice(0, 100) : '';
    const memo = ownGood ? ['p', stamp + '.' + own.toString('hex')] : delivery ? ['d', delivery] : null;
    if (memo && was(id, memo[0], memo[1])) return reply(response, 202, { ok: true });
    const recent = (accepted.get(id) || []).filter(time => t - time < MINUTE);
    if (recent.length >= ACCEPTED_PER_MINUTE) { accepted.set(id, recent); return reply(response, 429, { error: 'Too many calls. At most ' + ACCEPTED_PER_MINUTE + ' a minute are accepted.' }); }
    recent.push(t);
    accepted.set(id, recent);
    if (memo) remember(id, memo[0], memo[1]);   // only a call that is taken counts as seen, so one that was told to slow down can be sent again
    if (accepted.size > 200) for (const [key, times] of accepted) if (!times.some(time => t - time < MINUTE)) accepted.delete(key);
    // The call is answered now; the run starts on its own. What the guards decide shows in the automation's history.
    scheduler.receive(id, raw.toString('utf8')).catch(() => {});
    return reply(response, 202, { ok: true });
  }

  return { handle };
}
