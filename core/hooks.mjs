import { createHmac, timingSafeEqual } from 'node:crypto';
import { hookKey } from './scheduler.mjs';
import { createSecrets } from './secrets.mjs';
import { HttpError } from './util.mjs';

// POST /hooks/<automation id>: the one route that is not behind the launch token cookie and the Origin check, because
// its caller is a program (GitHub, a CI job, curl). What protects it instead:
//   - a secret that the app made, shown once and kept in secrets.json, which the caller proves it holds with an HMAC of
//     the raw body (X-Hub-Signature-256, GitHub's own format, or X-AgentSutra-Signature), compared in constant time;
//   - the Host check, which still runs before this code (core/server.mjs);
//   - a body of at most 256 KB, JSON or text, a limit on accepted calls per automation and one on failed attempts;
//   - an answer that does not say whether the automation exists, and takes about as long either way.
// It answers on the loopback listener, and on the tunnel's listener only for an automation whose owner switched that on.

export const BODY_LIMIT = 256 * 1024;
export const ACCEPTED_PER_MINUTE = 30;   // per automation
export const FAILED_PER_MINUTE = 60;     // everyone together
const MINUTE = 60000;
const TYPES = /^(application\/(json|[a-z0-9.+-]*\+json|x-www-form-urlencoded)|text\/)/i;
const NO_SECRET = Buffer.alloc(32, 7);   // what a missing automation is checked against, so that the check costs the same

const mac = (secret, body) => createHmac('sha256', secret).update(body).digest();
// "sha256=<64 hex digits>" as 32 bytes, or null for anything else.
const parseSignature = value => {
  const match = /^sha256=([0-9a-f]{64})$/i.exec(typeof value === 'string' ? value.trim() : '');
  return match ? Buffer.from(match[1], 'hex') : null;
};

export function createHooks({ scheduler, root, clock = Date.now }) {
  const secrets = createSecrets(root);
  const accepted = new Map();   // automation id -> times of accepted calls
  let failed = [];

  const reply = (response, status, body) => {
    const text = JSON.stringify(body);
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    response.end(text);
  };

  function readRaw(request) {
    return new Promise((resolve, reject) => {
      const declared = Number(request.headers['content-length']);
      if (declared > BODY_LIMIT) { request.resume(); return reject(new HttpError(413, 'The body is larger than ' + BODY_LIMIT / 1024 + ' KB.')); }
      const chunks = [];
      let size = 0, over = false;
      request.on('data', chunk => { size += chunk.length; if (size > BODY_LIMIT) over = true; else if (!over) chunks.push(chunk); });
      request.on('end', () => over ? reject(new HttpError(413, 'The body is larger than ' + BODY_LIMIT / 1024 + ' KB.')) : resolve(Buffer.concat(chunks)));
      request.on('error', reject);
    });
  }

  // `remote` is true for a request that came through the tunnel's listener (or, with an own certificate, by a name that is not this computer's).
  async function handle(request, response, id, { remote }) {
    if (request.method !== 'POST') { request.resume(); return reply(response, 405, { error: 'Send a POST.' }); }
    if (!TYPES.test(request.headers['content-type'] || '')) { request.resume(); return reply(response, 415, { error: 'Send JSON or text.' }); }
    let raw;
    try { raw = await readRaw(request); } catch (error) {
      if (error instanceof HttpError) return reply(response, error.status, { error: error.message });
      throw error;
    }
    const t = clock();
    const target = scheduler.hookTarget(id);
    const open = !!target && (!remote || target.tunnel);
    // A secret is read for every call, found or not, and the signature is computed and compared the same way.
    const stored = secrets.get(hookKey(id));
    const secret = open && stored ? stored : null;
    const expected = mac(secret || NO_SECRET, raw);
    let good = false;
    for (const name of ['x-hub-signature-256', 'x-agentsutra-signature']) {
      const given = parseSignature(request.headers[name]) || Buffer.alloc(32);
      if (timingSafeEqual(given, expected) && parseSignature(request.headers[name])) good = true;
    }
    good = good && !!secret;

    if (!good) {
      failed = failed.filter(time => t - time < MINUTE);
      const crowded = failed.length >= FAILED_PER_MINUTE;
      if (!crowded) failed.push(t);
      return crowded ? reply(response, 429, { error: 'Too many failed attempts. Try again in a minute.' }) : reply(response, 401, { error: 'Not authorized.' });
    }
    const recent = (accepted.get(id) || []).filter(time => t - time < MINUTE);
    if (recent.length >= ACCEPTED_PER_MINUTE) { accepted.set(id, recent); return reply(response, 429, { error: 'Too many calls. At most ' + ACCEPTED_PER_MINUTE + ' a minute are accepted.' }); }
    recent.push(t);
    accepted.set(id, recent);
    if (accepted.size > 200) for (const [key, times] of accepted) if (!times.some(time => t - time < MINUTE)) accepted.delete(key);
    // The call is answered now; the run starts on its own. What the guards decide shows in the automation's history.
    scheduler.receive(id, raw.toString('utf8')).catch(() => {});
    return reply(response, 202, { ok: true });
  }

  return { handle };
}
