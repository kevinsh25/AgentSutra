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
  if (!entry) shared.set(root, entry = { cache: null, tail: Promise.resolve(), loadError: '', unreadable: new Map(), backend: null, switching: 0, availability: null });
  return entry;
}
const backendFor = root => memory(root).backend || systemBackend(root);
// Tests give a fake backend; nothing else calls this.
export function useKeychainBackend(root, backend) { const entry = memory(root); entry.backend = backend; entry.availability = null; }
// Run one step at a time: writes, switches and loads must not interleave.
const enqueue = (entry, task) => {
  const next = entry.tail.then(task);
  entry.tail = next.catch(() => {});
  return next;
};
const reason = error => String(error?.message || error);
const BUSY = 'Keys are being moved. Try again in a moment.';

// Load the keys from the system store into memory. Called once when the server starts; a no-op for the file.
// Each key is read on its own: one that cannot be read is remembered by id (see `unreadable`), the rest are kept.
export async function openKeys(root) {
  const entry = memory(root);
  if (where(root) !== 'keychain') { entry.cache = null; entry.unreadable.clear(); entry.loadError = ''; return; }
  return enqueue(entry, async () => {
    const backend = backendFor(root), cache = {};
    entry.loadError = '';
    entry.unreadable.clear();
    let ids = [];
    try { ids = await backend.list(); } catch (error) { entry.loadError = 'The list of keys could not be read: ' + reason(error); }
    for (const id of ids) {
      try { const value = await backend.get(id); if (value) cache[id] = value; } catch (error) { entry.unreadable.set(id, reason(error)); }
    }
    if (entry.unreadable.size) entry.loadError ||= entry.unreadable.size + ' saved key' + (entry.unreadable.size === 1 ? '' : 's') + ' could not be read: ' + [...entry.unreadable.values()][0];
    entry.cache = cache;
  });
}

export function createSecrets(root) {
  const entry = memory(root);
  const errors = [];   // failures of the writes made through this object only
  const keychain = () => where(root) === 'keychain';
  const current = () => keychain() ? (entry.cache ||= {}) : fileRead(root);
  const writable = () => { if (entry.switching) throw new HttpError(409, BUSY); };
  // A change to the system store, queued. If it fails the copy in memory goes back to what it was.
  const persist = (id, previous, apply, done) => enqueue(entry, async () => {
    try { await apply(backendFor(root)); done?.(); } catch (error) {
      entry.cache ||= {};
      if (previous) entry.cache[id] = previous; else delete entry.cache[id];
      errors.push(error);
    }
  });

  return {
    path: join(root, 'secrets.json'),
    set(id, key) {
      writable();
      key = String(key);
      if (!keychain()) { fileWrite(root, { ...fileRead(root), [id]: key }); return; }
      const cache = current(), previous = cache[id];
      cache[id] = key;
      persist(id, previous, backend => backend.set(id, key), () => entry.unreadable.delete(id));
    },
    get(id) {
      const key = current()[id];
      return typeof key === 'string' && key ? key : '';
    },
    has(id) { return !!this.get(id); },
    // True when a key was saved for this id but could not be read from the system keychain at start.
    unreadable(id) { return keychain() && entry.unreadable.has(id); },
    // Every saved key, for hiding them in text that is stored or shown. With the system keychain the keys exist only
    // after openKeys has read them; asking earlier would give an empty list and so hide nothing, so it is an error.
    all() {
      if (keychain() && !entry.cache) throw new Error('The saved keys are not loaded yet. Call openKeys(home) first.');
      return Object.values(current()).filter(value => typeof value === 'string' && value);
    },
    // Forget a key. Returns whether there was one. With the system keychain the removal is always sent to it, even
    // for a key that is not in memory (one that could not be read at start, or one left from an earlier run).
    remove(id) {
      writable();
      if (!keychain()) {
        const data = fileRead(root);
        if (!(id in data)) return false;
        delete data[id];
        fileWrite(root, data);
        return true;
      }
      const cache = current(), previous = cache[id], had = id in cache || entry.unreadable.has(id);
      delete cache[id];
      persist(id, previous, backend => backend.remove(id), () => entry.unreadable.delete(id));
      return had;
    },
    // Wait for queued writes to the system store. Throws the first failure of this object's own writes since the last call.
    async flush() {
      await entry.tail;
      const [error] = errors.splice(0);
      if (error) throw new HttpError(500, 'The key could not be saved in the system keychain: ' + reason(error));
    }
  };
}

// The place keys are not kept in: entries there are not used and not wanted.
const otherStore = (root, backend) => where(root) === 'keychain' ? fileStore(root) : backend;
const stale = async (root, backend) => { try { return await otherStore(root, backend).list(); } catch { return []; } };

// What Settings shows: where keys are kept now, whether the other place can be used, how many keys still sit in the
// place that is not in use, and any key that could not be read at start. The availability check starts a program
// (PowerShell, secret-tool), so it is made once per process and again only when asked (`recheck`).
export async function keyStorage(root, { recheck = false } = {}) {
  const entry = memory(root);
  await entry.tail;
  const backend = backendFor(root);
  if (recheck || !entry.availability) entry.availability = await backend.check();
  const check = entry.availability;
  const inKeychain = where(root) === 'keychain';
  return {
    where: where(root),
    file: { available: true },
    keychain: { available: !!check.ok, label: backend.label, reason: check.ok ? '' : check.reason },
    error: inKeychain ? entry.loadError : '',
    unreadable: inKeychain ? [...entry.unreadable.keys()] : [],
    unused: { count: (await stale(root, backend)).length, place: inKeychain ? 'file' : 'keychain' }
  };
}

// Remove every entry from the place that is not in use. Returns how many are left (a failure leaves some).
export function clearUnused(root) {
  const entry = memory(root);
  entry.switching++;
  return enqueue(entry, async () => {
    const backend = backendFor(root), store = otherStore(root, backend);
    const failed = [];
    let ids = [];
    try { ids = await store.list(); } catch (error) { throw new HttpError(500, 'The unused keys could not be listed: ' + reason(error)); }
    for (const id of ids) { try { await store.remove(id); } catch { failed.push(id); } }
    return { removed: ids.length - failed.length, remaining: failed.length };
  }).finally(() => { entry.switching--; });
}

// Move every key to `target` ('file' or 'keychain'). Each key is written to the new place and read back; only when
// all of them match is the choice saved and the keys removed from the old place. A failure half-way removes what was
// copied and leaves every key where it was. Before anything is copied, whatever the new place holds that is not being
// moved in is removed, so that afterwards it holds exactly the current keys. While this runs, saving or removing a key
// is refused (409), so no change can be lost or undone.
export function switchKeys(root, target) {
  const entry = memory(root);
  entry.switching++;
  return enqueue(entry, async () => {
    if (target !== 'file' && target !== 'keychain') throw new HttpError(400, 'Choose "file" or "keychain".');
    const from = where(root);
    if (from === target) return { where: from, moved: 0, leftover: [] };
    const backend = backendFor(root);
    if (target === 'keychain') {
      const check = await backend.check();
      entry.availability = check;
      if (!check.ok) throw new HttpError(409, 'The system keychain cannot be used: ' + check.reason + ' Keys stay in the file in the data folder.');
    }
    const source = from === 'keychain' ? backend : fileStore(root);
    const dest = target === 'keychain' ? backend : fileStore(root);
    const values = {};
    try {
      for (const id of await source.list()) { const value = await source.get(id); if (value) values[id] = value; }
    } catch (error) { throw new HttpError(500, 'The saved keys could not be read, so nothing was moved: ' + reason(error)); }
    // The new place must hold exactly the keys being moved in. Entries there that are not in the current set are
    // from an earlier switch that could not clean up, and must not come back under their old ids.
    try {
      for (const id of await dest.list()) if (!(id in values)) await dest.remove(id);
    } catch (error) { throw new HttpError(500, 'Old keys in the new place could not be removed, so nothing was moved: ' + reason(error)); }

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
      throw new HttpError(500, 'The keys could not be moved: ' + reason(error) + ' Every key is still kept where it was.');
    }

    writeAtomic(join(root, LOCATION), JSON.stringify({ where: target }), 0o600);
    entry.cache = target === 'keychain' ? { ...values } : null;
    entry.loadError = '';
    entry.unreadable.clear();
    const leftover = [];
    for (const id of Object.keys(values)) {
      try { await source.remove(id); } catch { leftover.push(id); }
    }
    if (target === 'file') rmSync(join(root, LOCATION), { force: true });
    return { where: target, moved: Object.keys(values).length, leftover };
  }).finally(() => { entry.switching--; });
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

// Secrets that exist only while something runs and are never saved: today, the capability of each running
// team (core/team.mjs). They are gathered with the saved keys below, so every place that removes saved keys
// from a text (exports, search, command output, check logs) removes them too, and the hub removes them from
// transcript items as they are written and broadcast (core/hub.mjs). The terminal is exempt: its output is a
// live screen the app does not read, so only its environment is cleaned of them (terminalEnv).
const live = new Set();
export function addLiveSecret(value) {
  if (typeof value !== 'string' || value.length < MIN_REDACT) return () => {};
  live.add(value);
  return () => { live.delete(value); };
}
export const liveSecrets = () => [...live];
// A copy of `value` with every string inside it cleaned of `keys`; the same object when nothing is to be removed.
export function redactDeep(value, keys = liveSecrets()) {
  if (!keys.length) return value;
  if (typeof value === 'string') return redact(value, ...keys);
  if (Array.isArray(value)) return value.map(entry => redactDeep(entry, keys));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, redactDeep(entry, keys)]));
  return value;
}

// Variables the app reads a credential from when none is named: the built-in agent's fallbacks for its two API
// formats (core/sutra/anthropic.mjs, core/sutra/openai.mjs) and the Anthropic sign-in token.
const DEFAULT_KEY_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

// Every value that must not appear in anything stored or shown: the saved keys, and the values of the
// environment variables the app can use as credentials (the defaults and those named in the model settings).
export function credentialValues(settings, secrets, env = process.env) {
  const values = [...secrets.all(), ...live];
  const names = [...DEFAULT_KEY_VARS, settings?.sutra?.keyVar, ...(settings?.models || []).map(model => model?.keyVar)];
  for (const name of new Set(names)) {
    if (typeof name === 'string' && name && Object.hasOwn(env, name) && typeof env[name] === 'string' && env[name]) values.push(env[name]);
  }
  return values;
}
