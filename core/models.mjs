import { randomBytes } from 'node:crypto';
import { preset } from './sutra/catalog.mjs';
import { redact } from './secrets.mjs';
import { HttpError, record, slug, which } from './util.mjs';

// Model connections: the settings entries that let the built-in agent talk to
// other services, plus the checks around them. Keys are never part of a
// connection; they live in secrets.mjs and are looked up by connection id.

export const APIS = ['anthropic', 'openai'];
export const AUTHS = ['bearer', 'api-key', 'none'];
export const ID_PATTERN = /^m-[a-z0-9][a-z0-9-]{0,40}$/;
const FIRST_PARTY = 'https://api.anthropic.com';
const MAX_CONNECTIONS = 40;
const LIMITS = { label: 60, baseUrl: 300, model: 200, keyVar: 64, key: 2000 };

export const placeholdersOf = url => [...new Set(String(url || '').match(/\{[^{}]*\}/g) || [])];
const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
// Scheme, host and port, with any {placeholder} standing in for a name. A key is only
// meant for the service it was saved for, so a change here is a change of service.
export const originOf = url => { try { return new URL(String(url || '').replace(/\{[^{}]*\}/g, 'x')).origin; } catch { return ''; } };
const MAX_LIST = 2 * 1024 * 1024;
const cleanRoot = url => String(url || '').trim().replace(/\/+$/, '');

// Where a connection's key comes from: the key saved in the app first, then
// the environment variable it names. Read on every call so a replaced key
// applies to the next request.
export function resolveKey(connection, secrets, env = process.env) {
  if (connection.auth === 'none') return { key: '', source: 'none' };
  const saved = secrets.get(connection.id);
  if (saved) return { key: saved, source: 'saved' };
  // Own properties only: a name like "constructor" must not read as a key.
  const named = connection.keyVar && Object.hasOwn(env, connection.keyVar) && typeof env[connection.keyVar] === 'string' ? env[connection.keyVar] : '';
  if (named) return { key: named, source: 'env' };
  return { key: '', source: 'none' };
}

// Anthropic's own endpoint can also be used after `ant auth login`, without a key.
function ambientAnthropic(connection) {
  return connection.api === 'anthropic' && cleanRoot(connection.baseUrl) === FIRST_PARTY
    && !!(process.env.ANTHROPIC_AUTH_TOKEN || which('ant'));
}

// Whether a connection can run now, and if not, the first thing missing.
export function connectionStatus(connection, secrets) {
  const { source } = resolveKey(connection, secrets);
  const base = { keySource: source };
  const url = String(connection.baseUrl || '').trim();
  if (!url) return { ...base, available: false, reason: 'Add a base URL' };
  const open = placeholdersOf(url);
  if (open.length) return { ...base, available: false, reason: 'Replace ' + open.join(' and ') + ' in the base URL' };
  if (!connection.model) return { ...base, available: false, reason: 'Choose a model' };
  if (connection.auth !== 'none' && source === 'none') {
    if (ambientAnthropic(connection)) return { ...base, available: true, ambient: true };
    return { ...base, available: false, reason: 'Add a key' };
  }
  return { ...base, available: true };
}

// What the browser may see about a connection. There is no key in here, only where one would come from.
export function publicConnection(connection, secrets) {
  const { available, reason, keySource, ambient } = connectionStatus(connection, secrets);
  return { ...connection, keySource, available, ...(reason ? { reason } : {}), ...(ambient ? { ambient } : {}) };
}

export function providerDefinition(connection) {
  const service = connection.label || connection.preset;
  return {
    id: connection.id, kind: 'sutra', connectionId: connection.id, models: [],
    label: connection.model ? service + ' · ' + connection.model : service,
    note: 'Sutra, the built-in agent, running on ' + service + (hostOf(connection.baseUrl) && !placeholdersOf(connection.baseUrl).length ? ' (' + hostOf(connection.baseUrl) + ')' : '') + '. Set up under Models.'
  };
}

// Extra request headers a service asks for. OpenRouter lists apps by name;
// nothing here identifies the person using it.
export function extraHeaders(connection) {
  if (connection.preset === 'openrouter' || hostOf(connection.baseUrl) === 'openrouter.ai') return { 'X-Title': 'AgentSutra' };
  return {};
}

// ---- validation -----------------------------------------------------------

function text(body, field, { required = false } = {}) {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'The ' + field + ' must be text.');
  const clean = value.trim();
  if (clean.length > LIMITS[field]) throw new HttpError(400, 'The ' + field + ' is too long (the limit is ' + LIMITS[field] + ' characters).');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(clean)) throw new HttpError(400, 'The ' + field + ' cannot contain line breaks or control characters.');
  if (required && !clean) throw new HttpError(400, 'The ' + field + ' cannot be empty.');
  return clean;
}

export function checkBaseUrl(value) {
  if (!value) return;
  if (/\s/.test(value)) throw new HttpError(400, 'The base URL cannot contain spaces.');
  if (!/^https?:\/\//i.test(value)) throw new HttpError(400, 'The base URL must start with http:// or https://.');
  if (value.includes('@')) throw new HttpError(400, 'Do not put a key or password in the base URL. Save the key separately.');
  if (/[?#]/.test(value)) throw new HttpError(400, 'The base URL cannot have a query string or fragment.');
  let parsed;
  try { parsed = new URL(value.replace(/\{[^{}]*\}/g, 'x')); } catch { throw new HttpError(400, 'The base URL is not a valid address.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HttpError(400, 'The base URL must start with http:// or https://.');
  if (parsed.username || parsed.password) throw new HttpError(400, 'Do not put a key or password in the base URL. Save the key separately.');
  if (parsed.search || parsed.hash) throw new HttpError(400, 'The base URL cannot have a query string or fragment.');
}

function fields(body) {
  if (!record(body)) throw new HttpError(400, 'Expected a JSON object.');
  const out = {};
  const label = text(body, 'label'); if (label !== undefined) out.label = label;
  const baseUrl = text(body, 'baseUrl'); if (baseUrl !== undefined) { checkBaseUrl(baseUrl); out.baseUrl = baseUrl.replace(/\/+$/, ''); }
  const model = text(body, 'model'); if (model !== undefined) out.model = model;
  const keyVar = text(body, 'keyVar');
  if (keyVar !== undefined) {
    if (!/^([A-Za-z_][A-Za-z0-9_]*)?$/.test(keyVar)) throw new HttpError(400, 'The environment variable name can use letters, digits and _, and cannot start with a digit.');
    out.keyVar = keyVar;
  }
  if (body.api !== undefined) {
    if (!APIS.includes(body.api)) throw new HttpError(400, 'The api must be one of ' + APIS.join(', ') + '.');
    out.api = body.api;
  }
  if (body.auth !== undefined) {
    if (!AUTHS.includes(body.auth)) throw new HttpError(400, 'The auth must be one of ' + AUTHS.join(', ') + '.');
    out.auth = body.auth;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'The enabled flag must be true or false.');
    out.enabled = body.enabled;
  }
  if (body.agentTool !== undefined) {
    if (typeof body.agentTool !== 'boolean') throw new HttpError(400, 'The agentTool flag must be true or false.');
    out.agentTool = body.agentTool;
  }
  return out;
}

export function createConnection(body, existing) {
  if (!record(body)) throw new HttpError(400, 'Expected a JSON object.');
  if (typeof body.preset !== 'string' || !preset(body.preset)) throw new HttpError(400, 'Unknown service "' + String(body.preset).slice(0, 40) + '". Choose one from the list.');
  if (existing.length >= MAX_CONNECTIONS) throw new HttpError(400, 'You can keep up to ' + MAX_CONNECTIONS + ' model connections. Remove one first.');
  const base = preset(body.preset);
  const given = fields(body);
  const label = given.label || base.label;
  const taken = new Set(existing.map(entry => entry.id));
  // The id ends in random characters so a removed connection's id is never handed out again:
  // a session that still points at the old id must not pick up a different service and its key.
  const stem = slug(/[a-z0-9]/i.test(label) ? label : base.id, 30);
  let id;
  do id = 'm-' + stem + '-' + randomBytes(4).toString('hex'); while (taken.has(id));
  return {
    id, preset: base.id, label, api: given.api || base.api, baseUrl: given.baseUrl ?? base.baseUrl,
    model: given.model ?? '', keyVar: given.keyVar ?? base.keyVar ?? '', auth: given.auth || base.auth || 'bearer', enabled: given.enabled !== false, agentTool: given.agentTool === true
  };
}

export function updateConnection(connection, body) {
  const given = fields(body);
  if ('label' in given && !given.label) throw new HttpError(400, 'The name cannot be empty.');
  return { ...connection, ...given };
}

export function checkKey(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'The key must be text.');
  const key = value.trim();
  if (!key) throw new HttpError(400, 'Paste a key first.');
  if (key.length > LIMITS.key) throw new HttpError(400, 'That key is too long to be an API key.');
  if (/[\s\u0000-\u001f\u007f]/.test(key)) throw new HttpError(400, 'A key cannot contain spaces or line breaks. Check that you copied only the key.');
  return key;
}

// ---- testing a connection -------------------------------------------------

export function authHeaders(connection, key) {
  if (connection.auth === 'none' || !key) return {};
  if (connection.api === 'anthropic') return { 'x-api-key': key };
  return connection.auth === 'api-key' ? { 'api-key': key } : { authorization: 'Bearer ' + key };
}

const CAUSES = {
  ENOTFOUND: host => 'Could not find ' + host + '. Check the base URL for typos, and that you are online.',
  EAI_AGAIN: host => 'Could not look up ' + host + '. Check that you are online.',
  ECONNREFUSED: host => 'Nothing is listening at ' + host + '. If this is a local server, check that it is running.',
  ECONNRESET: host => 'The connection to ' + host + ' was closed unexpectedly.',
  CERT_HAS_EXPIRED: host => 'The certificate for ' + host + ' has expired.',
  DEPTH_ZERO_SELF_SIGNED_CERT: host => host + ' uses a certificate that is not trusted.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: host => host + ' uses a certificate that is not trusted.'
};

// The body of a reply, read only up to a limit so a misbehaving service cannot fill memory.
async function readCapped(response, max = MAX_LIST) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > max) { response.body?.cancel().catch(() => {}); return { text: '', tooBig: true }; }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > max) { await response.body.cancel().catch(() => {}); return { text: '', tooBig: true }; }
      chunks.push(chunk);
    }
  } catch { /* a reply cut short reads as what arrived */ }
  return { text: Buffer.concat(chunks).toString('utf8'), tooBig: false };
}

// Ask the service which models it offers. A person reads the answer, so every
// failure says what to do next. A missing list is not a wrong key: many
// services simply do not offer one.
export async function testConnection(connection, secrets, { timeout = 10000 } = {}) {
  const url = String(connection.baseUrl || '').trim();
  const open = placeholdersOf(url);
  if (!url) return { ok: false, error: 'Add a base URL first.' };
  if (open.length) return { ok: false, error: 'Replace ' + open.join(' and ') + ' in the base URL first.' };
  const { key } = resolveKey(connection, secrets);
  if (connection.auth !== 'none' && !key) {
    return { ok: false, error: 'Add a key first.' + (ambientAnthropic(connection) ? ' Signing in with the Anthropic CLI works for sessions but cannot be tested here.' : '') };
  }
  try { checkBaseUrl(url); } catch (error) { return { ok: false, error: error.message }; }
  const target = cleanRoot(url) + (connection.api === 'anthropic' ? '/v1/models' : '/models');
  const host = hostOf(target);
  const headers = { accept: 'application/json', ...extraHeaders(connection), ...authHeaders(connection, key) };
  if (connection.api === 'anthropic') headers['anthropic-version'] = '2026-10-21';
  const fail = (error, kind) => ({ ok: false, error: redact(error, key), ...(kind ? { kind } : {}) });
  let response;
  try {
    // Redirects are not followed: a service that sends the request elsewhere would also receive the key.
    response = await fetch(target, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return fail('Gave up waiting for ' + host + ' after ' + Math.round(timeout / 1000) + ' seconds.', 'unreachable');
    const code = error.cause?.code;
    return fail((CAUSES[code] ? CAUSES[code](host) : 'Could not reach ' + host + (error.cause?.message ? ': ' + error.cause.message : '.')), 'unreachable');
  }
  const { text: raw, tooBig } = await readCapped(response);
  if (response.status >= 300 && response.status < 400) return fail(host + ' redirected the request, so it was not followed. Use the address the service documents as its base URL.', 'redirect');
  let data = null;
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  // Hide the key in the whole message first: cutting first could leave half of it showing.
  const said = redact((data?.error?.message || data?.message || (typeof data?.error === 'string' ? data.error : '') || '').toString(), key).slice(0, 200);
  const suffix = said ? ' It said: ' + said : '';
  if (response.status === 401 || response.status === 403) {
    return fail(host + ' rejected the key (' + response.status + '). Check that you pasted the whole key, that it has not expired, and that it belongs to this service.' + suffix, 'auth');
  }
  if (response.status === 429) return fail(host + ' is rate limiting this key (429). Wait a moment and test again.', 'rate');
  if (response.status >= 500) return fail(host + ' had a problem (' + response.status + '). Try again later.' + suffix, 'server');
  if (!response.ok) {
    return fail('Could not list models: ' + host + ' answered ' + response.status + ' at ' + target.replace(/^https?:\/\/[^/]+/, '') + '. Many services have no model list. You can still enter a model name yourself and start a session to check that it works.', 'no-list');
  }
  if (tooBig) return fail('Could not list models: ' + host + ' sent a model list larger than 2 MB. You can still enter a model name yourself.', 'no-list');
  const entries = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : null;
  if (!entries) return fail('Could not list models: ' + host + ' answered, but not with a model list. You can still enter a model name yourself.', 'no-list');
  const models = [...new Set(entries.map(entry => typeof entry === 'string' ? entry : entry?.id ?? entry?.name)
    .filter(id => typeof id === 'string' && id && id.length <= 200))].slice(0, 500);
  return { ok: true, models };
}

