import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { record, writeAtomic } from './util.mjs';

// API keys saved from the app live in one small file, readable only by the
// current user. Nothing else in AgentSutra reads or writes keys: they never go
// into state.json, transcripts or any response sent to the browser.
//
// The file is read on every call so a key replaced in one place is seen at the
// next request everywhere else, and so tests and tools can edit it by hand.
export function createSecrets(root) {
  const path = join(root, 'secrets.json');

  function read() {
    if (!existsSync(path)) return {};
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'));
      return record(data) ? data : {};
    } catch {
      return {};   // an unreadable file reads as "no keys"; the next save replaces it
    }
  }
  function write(data) {
    if (!Object.keys(data).length) { rmSync(path, { force: true }); return; }
    writeAtomic(path, JSON.stringify(data, null, 2), 0o600);
    // An older file may have been created with looser permissions; rename keeps the new mode, but be explicit.
    try { chmodSync(path, 0o600); } catch { /* not supported on this platform */ }
  }

  return {
    path,
    set(id, key) {
      const data = read();
      data[id] = String(key);
      write(data);
    },
    get(id) {
      const key = read()[id];
      return typeof key === 'string' && key ? key : '';
    },
    has(id) { return !!this.get(id); },
    // Every saved key, for hiding them in text that is stored or shown.
    all() { return Object.values(read()).filter(value => typeof value === 'string' && value); },
    remove(id) {
      const data = read();
      if (!(id in data)) return false;
      delete data[id];
      write(data);
      return true;
    }
  };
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
