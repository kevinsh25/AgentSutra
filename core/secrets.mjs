import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { systemBackend } from './keychain.mjs';
import { HttpError, record, writeAtomic } from './util.mjs';

// API keys saved from the app live in one small file, readable only by the
// current user, or, when the person chose that under Settings, in the system's
// own store (core/keychain.mjs). Nothing else in AgentSutra reads or writes keys:
// they never go into state.json, transcripts or any response sent to the browser.
//
// Callers use the same synchronous interface in both cases. With the file, it is
// read on every call so a key replaced in one place is seen at the next request
// everywhere else, and so tests and tools can edit it by hand. With the system
// store, the keys are loaded once when the server starts (`openKeys`) and kept in
// memory; `set` and `remove` change that copy at once and write to the system
// store in the background, in order. `await secrets.flush()` waits for those
// writes and throws if one failed (the copy in memory is then put back).
const LOCATION = 'keys-location.json';   // { "where": "keychain" }; absent means the file. Holds no secret.

function fileRead(root) {
  const path = join(root, 'secrets.json');
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return record(data) ? data : {};
  } catch {
    return {};   // an unreadable file reads as "no keys"; the next save replaces it
  }
}
function fileWrite(root, data) {
  const path = join(root, 'secrets.json');
  if (!Object.keys(data).length) { rmSync(path, { force: true }); return; }
  writeAtomic(path, JSON.stringify(data, null, 2), 0o600);
  // An older file may have been created with looser permissions; rename keeps the new mode, but be explicit.
  try { chmodSync(path, 0o600); } catch { /* not supported on this platform */ }
}
// The file as a store with the same shape as a system backend, for moving keys between them.
const fileStore = root => ({
  async list() { return Object.entries(fileRead(root)).filter(([, v]) => typeof v === 'string' && v).map(([id]) => id); },
  async get(id) { const v = fileRead(root)[id]; return typeof v === 'string' ? v : ''; },
  async set(id, value) { fileWrite(root, { ...fileRead(root), [id]: value }); },
  async remove(id) { const data = fileRead(root); if (id in data) { delete data[id]; fileWrite(root, data); } }
});

const where = root => {
  try { return JSON.parse(readFileSync(join(root, LOCATION), 'utf8'))?.where === 'keychain' ? 'keychain' : 'file'; } catch { return 'file'; }
};

// One copy in memory per data folder, shared by every createSecrets(root) in this process.
const shared = new Map();
function memory(root) {
  let entry = shared.get(root);
  if (!entry) shared.set(root, entry = { cache: null, tail: Promise.resolve(), errors: [], loadError: '', backend: null });
  return entry;
}
const backendFor = root => memory(root).backend || systemBackend(root);
// Tests give a fake backend; nothing else calls this.
export function useKeychainBackend(root, backend) { memory(root).backend = backend; }
// Run one step at a time: writes, switches and loads must not interleave.
const enqueue = (entry, task) => {
  const next = entry.tail.then(task);
  entry.tail = next.catch(() => {});
  return next;
};

// Load the keys from the system store into memory. Called once when the server starts; a no-op for the file.
export async function openKeys(root) {
  const entry = memory(root);
  if (where(root) !== 'keychain') { entry.cache = null; return; }
  return enqueue(entry, async () => {
    const backend = backendFor(root), cache = {};
    entry.loadError = '';
    try {
      for (const id of await backend.list()) { const value = await backend.get(id); if (value) cache[id] = value; }
    } catch (error) { entry.loadError = String(error.message || error); }
    entry.cache = cache;
  });
}

export function createSecrets(root) {
  const entry = memory(root);
  const keychain = () => where(root) === 'keychain';
  const current = () => keychain() ? (entry.cache ||= {}) : fileRead(root);
  // A change to the system store, queued. If it fails the copy in memory goes back to what it was.
  const persist = (id, previous, apply) => enqueue(entry, async () => {
    try { await apply(backendFor(root)); } catch (error) {
      if (previous) entry.cache[id] = previous; else delete entry.cache[id];
      entry.errors.push(error);
    }
  });

  return {
    path: join(root, 'secrets.json'),
    set(id, key) {
      key = String(key);
      if (!keychain()) { fileWrite(root, { ...fileRead(root), [id]: key }); return; }
      const cache = current(), previous = cache[id];
      cache[id] = key;
      persist(id, previous, backend => backend.set(id, key));
    },
    get(id) {
      const key = current()[id];
      return typeof key === 'string' && key ? key : '';
    },
    has(id) { return !!this.get(id); },
    // Every saved key, for hiding them in text that is stored or shown.
    all() { return Object.values(current()).filter(value => typeof value === 'string' && value); },
    remove(id) {
      const data = current();
      if (!(id in data)) return false;
      if (!keychain()) { delete data[id]; fileWrite(root, data); return true; }
      const previous = data[id];
      delete data[id];
      persist(id, previous, backend => backend.remove(id));
      return true;
    },
    // Wait for queued writes to the system store. Throws the first failure since the last call.
    async flush() {
      await entry.tail;
      const [error] = entry.errors.splice(0);
      if (error) throw new HttpError(500, 'The key could not be saved in the system keychain: ' + (error.message || error));
    }
  };
}

// What Settings shows: where keys are kept now, and whether the other place can be used.
export async function keyStorage(root) {
  const entry = memory(root);
  await entry.tail;
  const backend = backendFor(root);
  const check = await backend.check();
  return {
    where: where(root),
    file: { available: true },
    keychain: { available: !!check.ok, label: backend.label, reason: check.ok ? '' : check.reason },
    error: where(root) === 'keychain' ? entry.loadError : ''
  };
}

// Move every key to `target` ('file' or 'keychain'). Each key is written to the new place and read back; only when
// all of them match is the choice saved and the keys removed from the old place. A failure half-way removes what was
// copied and leaves every key where it was.
export function switchKeys(root, target) {
  const entry = memory(root);
  return enqueue(entry, async () => {
    if (target !== 'file' && target !== 'keychain') throw new HttpError(400, 'Choose "file" or "keychain".');
    const from = where(root);
    if (from === target) return { where: from, moved: 0, leftover: [] };
    const backend = backendFor(root);
    if (target === 'keychain') {
      const check = await backend.check();
      if (!check.ok) throw new HttpError(409, 'The system keychain cannot be used: ' + check.reason + ' Keys stay in the file in the data folder.');
    }
    const source = from === 'keychain' ? backend : fileStore(root);
    const dest = target === 'keychain' ? backend : fileStore(root);
    const values = {};
    try {
      for (const id of await source.list()) { const value = await source.get(id); if (value) values[id] = value; }
    } catch (error) { throw new HttpError(500, 'The saved keys could not be read, so nothing was moved: ' + (error.message || error)); }

    const written = [];
    try {
      for (const [id, value] of Object.entries(values)) {
        const before = await dest.get(id);
        written.push({ id, before });
        await dest.set(id, value);
        if ((await dest.get(id)) !== value) throw new Error('"' + id + '" did not read back the same.');
      }
    } catch (error) {
      for (const { id, before } of written) {
        try { if (before) await dest.set(id, before); else await dest.remove(id); } catch { /* best effort; the old place still has every key */ }
      }
      throw new HttpError(500, 'The keys could not be moved: ' + (error.message || error) + ' Every key is still kept where it was.');
    }

    writeAtomic(join(root, LOCATION), JSON.stringify({ where: target }), 0o600);
    entry.cache = target === 'keychain' ? { ...values } : null;
    entry.loadError = '';
    const leftover = [];
    for (const id of Object.keys(values)) {
      try { await source.remove(id); } catch { leftover.push(id); }
    }
    if (target === 'file') rmSync(join(root, LOCATION), { force: true });
    return { where: target, moved: Object.keys(values).length, leftover };
  });
}

// Keys shorter than this are not replaced, so a test value like "x" cannot
// blank out half of an error message.
const MIN_REDACT = 4;

// Upstream error messages sometimes echo the credential they rejected, as
// typed, JSON-escaped or percent-encoded (when it was in a URL or a form).
export function redact(text, ...keys) {
  let out = String(text ?? '');
  for (const key of keys) {
    if (typeof key !== 'string' || key.length < MIN_REDACT) continue;
    const forms = new Set([key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)]);
    for (const form of forms) out = out.split(form).join('[key hidden]');
  }
  return out;
}

// Variables the app reads a credential from when none is named: the built-in agent's fallbacks for its two API
// formats (core/sutra/anthropic.mjs, core/sutra/openai.mjs) and the Anthropic sign-in token.
const DEFAULT_KEY_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

// Every value that must not appear in anything stored or shown: the saved keys, and the values of the
// environment variables the app can use as credentials (the defaults and those named in the model settings).
export function credentialValues(settings, secrets, env = process.env) {
  const values = secrets.all();
  const names = [...DEFAULT_KEY_VARS, settings?.sutra?.keyVar, ...(settings?.models || []).map(model => model?.keyVar)];
  for (const name of new Set(names)) {
    if (typeof name === 'string' && name && Object.hasOwn(env, name) && typeof env[name] === 'string' && env[name]) values.push(env[name]);
  }
  return values;
}
