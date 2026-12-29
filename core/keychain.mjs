import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { run, systemTool } from './proc.mjs';
import { record, which, writeAtomic } from './util.mjs';

// Optional second place for saved API keys: the operating system's own store, so that a copy of the data folder
// does not carry them. Each backend has the same async interface:
//   check()            -> { ok, reason }   whether it can be used on this machine right now
//   list()             -> ids of the keys it holds
//   get(id)            -> the key, or '' when there is none; throws when the tool fails
//   set(id, value)     -> stores it; throws when it could not be stored
//   remove(id)         -> forgets it
// A key is never an argument of a program (other users can read process arguments). It goes to the program's
// standard input. Programs are started without a shell, by full path, with a time limit.

export const SERVICE = 'AgentSutra';
const TIMEOUT = 15000;
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const safeId = id => { if (!SAFE_ID.test(id || '')) throw new Error('That key name cannot be kept in the system keychain.'); return id; };
const safeValue = value => {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('A key with line breaks or control characters cannot be kept in the system keychain.');
  return value;
};

// The ids the system store holds are listed in a small file in the data folder (the names are not secret). The
// operating system's tools cannot list only AgentSutra's entries in a way that works the same everywhere.
function idIndex(root) {
  const path = join(root, 'keys-index.json');
  const read = () => {
    try { const data = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(data) ? data.filter(id => typeof id === 'string') : []; } catch { return []; }
  };
  return {
    list: read,
    add(id) { const ids = read(); if (!ids.includes(id)) writeAtomic(path, JSON.stringify([...ids, id])); },
    drop(id) { const ids = read().filter(entry => entry !== id); if (ids.length) writeAtomic(path, JSON.stringify(ids)); else rmSync(path, { force: true }); }
  };
}

const message = result => (result.timedOut ? 'the program did not answer in time' : (result.stderr || result.error?.message || 'exit code ' + result.code)).trim().split('\n')[0].slice(0, 200);

// ---- macOS: the `security` tool, one generic password per key ---------------------------------------------------
export function macBackend(root, { tool = '/usr/bin/security', keychain, timeout = TIMEOUT } = {}) {
  const index = idIndex(root);
  if (keychain !== undefined && /["\\\r\n]/.test(keychain)) throw new Error('Unsupported keychain path.');
  const tail = keychain ? ' "' + keychain + '"' : '';
  const tailArgs = keychain ? [keychain] : [];
  // `security -i` reads its commands from standard input, so the key is not in the program's arguments. The key
  // is sent as hexadecimal (-X) so no quote or backslash in it can change the command.
  const interactive = command => run(tool, ['-i'], { input: command + '\n', timeout });
  return {
    name: 'macos',
    label: 'the macOS keychain',
    async check() {
      if (!existsSync(tool)) return { ok: false, reason: 'The macOS security tool was not found.' };
      if (keychain) return { ok: true };
      const result = await run(tool, ['default-keychain'], { timeout });
      return result.code === 0 ? { ok: true } : { ok: false, reason: 'No default keychain answered: ' + message(result) };
    },
    async list() { return index.list(); },
    async get(id) {
      const result = await run(tool, ['find-generic-password', '-w', '-s', SERVICE, '-a', safeId(id), ...tailArgs], { timeout });
      if (result.code === 44) return '';   // errSecItemNotFound
      if (result.code !== 0) throw new Error('The keychain could not be read: ' + message(result));
      return result.stdout.replace(/\r?\n$/, '');
    },
    async set(id, value) {
      safeId(id); safeValue(value);
      const hex = Buffer.from(value, 'utf8').toString('hex');
      const result = await interactive('add-generic-password -U -s ' + SERVICE + ' -a ' + id + ' -l ' + SERVICE + ' -X ' + hex + tail);
      // `security -i` can end with success after a command failed, so what was written is read back.
      let back = '';
      try { back = await this.get(id); } catch (error) { throw new Error('The key could not be stored in the keychain: ' + error.message); }
      if (back !== value) throw new Error('The key could not be stored in the keychain: ' + message(result));
      index.add(id);
    },
    async remove(id) {
      const result = await run(tool, ['delete-generic-password', '-s', SERVICE, '-a', safeId(id), ...tailArgs], { timeout });
      if (result.code !== 0 && result.code !== 44) throw new Error('The key could not be removed from the keychain: ' + message(result));
      index.drop(id);
    }
  };
}

// ---- Linux: secret-tool (libsecret), which takes the value on standard input -------------------------------------
export function linuxBackend(root, { tool = which('secret-tool'), timeout = TIMEOUT } = {}) {
  const index = idIndex(root);
  const attrs = id => ['service', SERVICE, 'account', safeId(id)];
  return {
    name: 'libsecret',
    label: 'the system keychain (libsecret)',
    async check() {
      if (!tool) return { ok: false, reason: 'secret-tool is not installed. On Debian and Ubuntu it is in the libsecret-tools package.' };
      // Looking up a key that does not exist ends with code 1 and no message when a keyring answers. With no keyring
      // service (a machine without a desktop session) the tool prints why on standard error.
      const result = await run(tool, ['lookup', ...attrs('probe')], { timeout });
      if (result.code === 0 || (result.code === 1 && !result.stderr.trim())) return { ok: true };
      return { ok: false, reason: 'No keyring service answered: ' + message(result) };
    },
    async list() { return index.list(); },
    async get(id) {
      const result = await run(tool, ['lookup', ...attrs(id)], { timeout });
      if (result.code === 1 && !result.stderr.trim()) return '';
      if (result.code !== 0) throw new Error('The keyring could not be read: ' + message(result));
      return result.stdout;
    },
    async set(id, value) {
      safeValue(value);
      const result = await run(tool, ['store', '--label=' + SERVICE + ' key', ...attrs(id)], { input: value, timeout });
      if (result.code !== 0) throw new Error('The key could not be stored in the keyring: ' + message(result));
      index.add(id);
    },
    async remove(id) {
      const result = await run(tool, ['clear', ...attrs(id)], { timeout });
      if (result.code !== 0 && result.stderr.trim()) throw new Error('The key could not be removed from the keyring: ' + message(result));
      index.drop(id);
    }
  };
}

// ---- Windows: DPAPI through PowerShell, scope CurrentUser; the protected blobs are kept in a file ---------------
// The value goes to PowerShell on standard input as base64 of its UTF-8 bytes (plain ASCII, whatever the console
// code page is). Only the person's Windows account can unprotect what comes out.
const POWERSHELL = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::In.ReadToEnd().Trim()',
  '$bytes = [Convert]::FromBase64String($in)',
  "$entropy = [Text.Encoding]::UTF8.GetBytes('AgentSutra')",
  '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
  "if ($args[0] -eq 'protect') { $out = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope) } " +
  'else { $out = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope) }',
  '[Console]::Out.Write([Convert]::ToBase64String($out))'
].join('; ');

export function windowsBackend(root, { tool, timeout = TIMEOUT } = {}) {
  const exe = tool || systemTool('WindowsPowerShell\\v1.0\\powershell.exe');
  const path = join(root, 'keys-windows.json');
  const read = () => { try { const data = JSON.parse(readFileSync(path, 'utf8')); return record(data) ? data : {}; } catch { return {}; } };
  const write = data => { if (Object.keys(data).length) writeAtomic(path, JSON.stringify(data, null, 2), 0o600); else rmSync(path, { force: true }); };
  const shell = (mode, input) => run(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '& { ' + POWERSHELL + ' }', mode], { input, timeout });
  const b64 = value => Buffer.from(value, 'utf8').toString('base64');
  return {
    name: 'dpapi',
    label: 'encrypted for your Windows account',
    async check() {
      if (!existsSync(exe)) return { ok: false, reason: 'Windows PowerShell was not found.' };
      const protectedBlob = await shell('protect', b64('probe'));
      if (protectedBlob.code !== 0 || !protectedBlob.stdout) return { ok: false, reason: 'Windows data protection did not answer: ' + message(protectedBlob) };
      const back = await shell('unprotect', protectedBlob.stdout);
      return back.code === 0 && Buffer.from(back.stdout, 'base64').toString('utf8') === 'probe' ? { ok: true } : { ok: false, reason: 'Windows data protection did not give the value back: ' + message(back) };
    },
    async list() { return Object.keys(read()); },
    async get(id) {
      const blob = read()[id];
      if (typeof blob !== 'string' || !blob) return '';
      const result = await shell('unprotect', blob);
      if (result.code !== 0) throw new Error('The key could not be unprotected: ' + message(result));
      return Buffer.from(result.stdout, 'base64').toString('utf8');
    },
    async set(id, value) {
      safeId(id); safeValue(value);
      const result = await shell('protect', b64(value));
      if (result.code !== 0 || !/^[A-Za-z0-9+/=]+$/.test(result.stdout)) throw new Error('The key could not be protected: ' + message(result));
      write({ ...read(), [id]: result.stdout });
    },
    async remove(id) { const data = read(); if (id in data) { delete data[id]; write(data); } }
  };
}

// The backend for this machine, or one that reports why there is none.
export function systemBackend(root, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'darwin') return macBackend(root, options.mac);
  if (platform === 'linux') return linuxBackend(root, options.linux);
  if (platform === 'win32') return windowsBackend(root, options.windows);
  return { name: 'none', label: 'the system keychain', async check() { return { ok: false, reason: 'This system has no supported keychain.' }; }, list: async () => [], get: async () => '', set: async () => { throw new Error('No keychain here.'); }, remove: async () => {} };
}
