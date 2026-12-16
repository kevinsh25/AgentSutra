// Folds the original Go catalogue (mcp_orchestrator/) into a shared manifest.
// It only reads files the Go service stored. It never runs, builds or downloads anything, never writes
// into the Go service's folder, and never keeps an environment value: .env files are read for names only.
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { clients, validate } from './manifest.mjs';
import { diffSettings, formatDiff } from './settings-diff.mjs';

// The layout below was read from mcp_orchestrator at git revision c4f52b6 (internal/servers/manager.go,
// cmd/stdio/paths.go) and confirmed against files written by that code, see docs/catalogue.md.
export const GO_REVISION = 'c4f52b6904a71b7dbb928d1c24ce6a66ebb94cd0';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(message); };
const quote = (value, max = 80) => { const s = String(value); return JSON.stringify(s.length > max ? s.slice(0, max) + '…' : s); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const VAR = /^[A-Za-z_][A-Za-z_0-9]*$/;
const LIVE = new Set(['installed', 'stopped', 'running']);   // the Go service treats any folder on disk as installed
const MAX_FILE = 5 * 1024 * 1024;

function lstatOrNull(path) {
  try { return lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading the Go service's data
// ---------------------------------------------------------------------------------------------

// Mirrors the Go loader (manager.go loadEnvFile): trimmed lines, # comments, KEY=VALUE split on the first "=".
// Only the names leave this function. The value is dropped on the same line it is split off.
export function envNames(text) {
  const names = [];
  let unusable = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 0) continue;   // the Go loader ignores these too
    const name = line.slice(0, at).trim();
    if (!VAR.test(name)) unusable++;
    else if (!names.includes(name)) names.push(name);
  }
  return { names, unusable };
}

function readEnvNames(install, notes) {
  const file = join(install, '.env');
  const info = lstatOrNull(file);
  if (!info) { notes.push('No .env file in the install folder, so no variable names are known. Set whatever the server needs yourself and add it to envVars.'); return []; }
  if (info.isSymbolicLink() || !info.isFile()) { notes.push('The .env entry is not a plain file, so it was not read. No variable names were taken.'); return []; }
  if (info.size > MAX_FILE) { notes.push('The .env file is larger than 5 MB, so it was not read.'); return []; }
  const { names, unusable } = envNames(readFileSync(file, 'utf8'));
  if (unusable) notes.push(unusable + ' line(s) in .env have a name that cannot be an environment variable name; they are not shown and not carried over.');
  return names;
}

const sameFolder = (a, b) => {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
};
const relativePath = value => typeof value === 'string' && value && !value.startsWith('-') && !value.startsWith('@') && !isAbsolute(value) && /[\\/]/.test(value);

// One state record to one manifest entry, the way the Go service itself would have started it.
function convert(id, rec, dir) {
  const skip = reason => ({ name: id, skipped: reason, notes: [] });
  if (!NAME.test(id)) return skip('the id is not a valid manifest server name (letters, digits, _ and -, starting with a letter)');
  if (!record(rec)) return skip('the record is not an object');
  const { command, args, install_path: install, server_type: type, status } = rec;
  if (typeof command !== 'string' || !command.trim()) return skip('the record has no command');
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) return skip('the record has no valid list of arguments');
  if (typeof install !== 'string' || !isAbsolute(install)) return skip('the record has no absolute install_path');
  if (!LIVE.has(status)) return skip('the recorded status is ' + quote(status) + ', not installed');
  if (!sameFolder(install, join(dir, id))) return skip('install_path (' + quote(install) + ') is not the folder named after the id inside the catalogue folder');
  let info;
  try { info = statSync(install); } catch { info = null; }
  if (!info?.isDirectory()) return skip('the install folder no longer exists (the Go service would skip it too)');
  const notes = [];
  let finalCommand = command;
  let finalArgs = [...args];
  if (type === 'python') {
    // The Go service never runs "python" itself: it replaces it with the venv interpreter of this install.
    const candidates = [join(install, 'venv', 'bin', 'python'), join(install, 'venv', 'Scripts', 'python.exe')];
    const found = candidates.find(c => { try { return statSync(c).isFile(); } catch { return false; } });
    if (!found) return skip('no venv interpreter found at venv/bin/python or venv/Scripts/python.exe');
    finalCommand = found;
    notes.push('Python server: the command is the venv interpreter of this install. It starts the module from the install folder in the Go service; a manifest entry starts in the manifest folder, so this only works if the module was installed into the venv (pip install -e).');
  } else if (command === 'node' && finalArgs.length && relativePath(finalArgs[0])) {
    finalArgs[0] = join(install, finalArgs[0]);
    notes.push('The script path was relative to the install folder; it is now absolute. The command "node" runs AgentSutra\'s own Node, not the one on PATH.');
  } else if (command !== 'node' && /[\\/]/.test(command) && !isAbsolute(command)) {
    finalCommand = join(install, command);
  }
  if (finalArgs.slice(command === 'node' ? 1 : 0).some(relativePath)) notes.push('Some arguments look like paths relative to the install folder. They are copied unchanged and will be looked up in the manifest folder.');
  notes.push('Working directory: the Go service ran this in ' + install + '. A manifest has no working-directory setting; the entry runs in the manifest folder.');
  const envVars = readEnvNames(install, notes);
  let entry;
  try { entry = validate(id, { command: finalCommand, args: finalArgs, envVars, enabled: false }); }
  catch (error) { return skip('it would not be a valid manifest entry (' + error.message + ')'); }
  return { name: id, entry, notes, install };
}

export function readCatalogue(from) {
  const dir = resolve(from);
  let info;
  try { info = statSync(dir); } catch { fail('Catalogue folder not found: ' + quote(dir) + '. Pass --from DIR; the Go service keeps its data in ~/.mcp_orchestrator.'); }
  if (!info.isDirectory()) fail('Not a folder: ' + quote(dir) + '. Pass --from DIR with the catalogue folder.');
  const file = join(dir, 'server_state.json');
  const stat = lstatOrNull(file);
  if (!stat) fail('No server_state.json in ' + quote(dir) + '. The Go service writes it once it has installed or detected a server; nothing to import.');
  if (stat.isSymbolicLink() || !stat.isFile()) fail('server_state.json in ' + quote(dir) + ' is not a plain file, not reading it.');
  if (stat.size > MAX_FILE) fail('server_state.json is larger than 5 MB, not reading it.');
  let state;
  try { state = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { fail('server_state.json in ' + quote(dir) + ' is not valid JSON.'); }
  if (!record(state)) fail('server_state.json does not hold an object of servers.');
  const items = Object.keys(state).sort().map(id => convert(id, state[id], dir));
  return { dir, items };
}

// ---------------------------------------------------------------------------------------------
// Manifest reading and comparison
// ---------------------------------------------------------------------------------------------

const defaultFrom = () => join(homedir(), '.mcp_orchestrator');
async function defaultManifest() {
  const { dataHome } = await import('../core/service.mjs');
  return join(dataHome(), 'mcp.json');
}

// The same checks `load` makes, minus the rule that one server must be enabled (see checkDoc).
function checkDoc(doc) {
  if (!record(doc) || Object.keys(doc).some(k => k !== 'servers') || !record(doc.servers)) fail('Expected an object with only a servers object.');
  for (const [name, spec] of Object.entries(doc.servers)) validate(name, spec);
  return Object.values(doc.servers).filter(spec => spec.enabled !== false).length;
}

function readManifestDoc(path) {
  const info = lstatOrNull(path);
  if (!info) return { exists: false, doc: { servers: {} }, bytes: null };
  if (info.isDirectory()) fail('The manifest path is a folder: ' + quote(path));
  if (info.size > MAX_FILE) fail('The manifest is larger than 5 MB, not reading it.');
  const bytes = readFileSync(path);
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8').replace(/^﻿/, '')); } catch { fail('The manifest ' + quote(path) + ' is not valid JSON. Fix or move it first.'); }
  try { checkDoc(doc); } catch (error) { fail('The existing manifest ' + quote(path) + ' is not valid: ' + error.message); }
  return { exists: true, doc, bytes, mode: info.mode & 0o777 };
}

const view = spec => ({ command: spec.command, args: spec.args ?? [], envVars: spec.envVars ?? [], enabled: spec.enabled ?? true });
const identical = (a, b) => a.command === b.command && JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []) &&
  JSON.stringify([...(a.envVars ?? [])].sort()) === JSON.stringify([...(b.envVars ?? [])].sort());

export function buildPlan(from, manifestPath) {
  const manifest = resolve(manifestPath);
  const catalogue = readCatalogue(from);
  const current = readManifestDoc(manifest);
  const servers = catalogue.items.map(item => {
    if (item.skipped) return { name: item.name, status: 'skipped', reason: item.skipped };
    const out = { name: item.name, entry: item.entry, notes: item.notes };
    if (!Object.hasOwn(current.doc.servers, item.name)) return { ...out, status: 'new' };
    const existing = view(current.doc.servers[item.name]);
    return { ...out, status: identical(item.entry, existing) ? 'same' : 'conflict', existing };
  });
  const environment = {};
  for (const s of servers) if ((s.status === 'new' || s.status === 'conflict') && s.entry.envVars.length) environment[s.name] = s.entry.envVars;
  return { from: catalogue.dir, manifest, manifestExists: current.exists, wrote: false, servers, environment, current };
}

const publicPlan = ({ current, ...plan }) => plan;   // the raw manifest document stays internal
const line = (label, value) => '    ' + label.padEnd(9) + value;
function describe(s) {
  const out = [];
  const e = s.entry;
  const tag = { new: 'NEW      ', same: 'SAME     ', conflict: 'CONFLICT ', skipped: 'SKIPPED  ' }[s.status];
  if (s.status === 'skipped') return [tag + s.name + ': ' + s.reason];
  out.push(tag + s.name + (s.status === 'same' ? '   already in the manifest with the same command, arguments and variables' : ''));
  if (s.status === 'conflict') {
    out.push('  in your manifest now:');
    out.push(line('command', JSON.stringify(s.existing.command)), line('args', JSON.stringify(s.existing.args)),
      line('envVars', s.existing.envVars.join(', ') || '(none)'), line('enabled', String(s.existing.enabled)));
    out.push('  from the catalogue:');
  }
  out.push(line('command', JSON.stringify(e.command)), line('args', JSON.stringify(e.args)),
    line('envVars', e.envVars.join(', ') || '(none)'), line('enabled', 'false   (added disabled; nothing starts until you enable it)'));
  for (const note of s.notes) out.push('    note: ' + note);
  return out;
}

function environmentLines(environment) {
  const names = Object.entries(environment);
  if (!names.length) return [];
  const out = ['', 'Environment variables to set. Values are never read into the manifest or shown here; the Go service keeps them in .env files in its install folders. Set these in the environment that starts your agents:'];
  for (const [name, vars] of names) out.push('  ' + name + ': ' + vars.join(', '));
  return out;
}

export function formatPlan(plan) {
  const count = status => plan.servers.filter(s => s.status === status).length;
  const lines = ['AgentSutra   /   Catalogue import preview', 'Catalogue folder:  ' + plan.from + '   (server_state.json written by the Go service)',
    'Manifest:          ' + plan.manifest + (plan.manifestExists ? '' : '   (does not exist yet)'), ''];
  if (!plan.servers.length) lines.push('The state file lists no servers.');
  for (const s of plan.servers) lines.push(...describe(s), '');
  lines.push(...environmentLines(plan.environment));
  lines.push('', count('new') + ' new, ' + count('same') + ' identical, ' + count('conflict') + ' conflicting, ' + count('skipped') + ' skipped.',
    'Nothing was written. `import` adds the new ones, disabled; conflicts need --replace.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Writing: backups, journal, atomic replace. Never through a symlink, never over an earlier file.
// ---------------------------------------------------------------------------------------------

const isWin = process.platform === 'win32';
function setMode(fd, mode) { if (!isWin) fchmodSync(fd, mode); }

function writeNew(path, bytes, mode) {
  const fd = openSync(path, 'wx', mode);   // O_EXCL: fails on anything already there, a symlink included
  try { setMode(fd, mode); writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

function replaceFile(path, bytes, mode) {
  const temp = join(dirname(path), '.' + basename(path) + '.' + randomBytes(4).toString('hex') + '.tmp');
  try { writeNew(temp, bytes, mode); renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch { /* nothing to clean */ } throw error; }
}

// The manifest as it is now: what undo and import compare against.
function stateOf(path) {
  const info = lstatOrNull(path);
  if (!info) return { exists: false, sha256: null, mode: null, bytes: null };
  if (info.isSymbolicLink()) fail('Refusing to work on ' + quote(path) + ': it is a symbolic link. Pass the real file with --manifest.');
  if (!info.isFile()) fail(quote(path) + ' is not a regular file.');
  const bytes = readFileSync(path);
  return { exists: true, sha256: sha(bytes), mode: info.mode & 0o777, bytes };
}

const stamp = () => new Date().toISOString().replace(/[-:.]/g, '');
const JOURNAL = /\.catalogue-(\d{8}T\d{9}Z)(?:-(\d+))?\.json$/;

// Reserves a fresh journal name (and a backup name when the file existed). Earlier ones are never reused.
function reserve(path, mode, needBackup, backupBytes) {
  const ts = stamp();
  for (let n = 1; n < 1000; n++) {
    const token = ts + (n > 1 ? '-' + n : '');
    const journal = path + '.catalogue-' + token + '.json';
    const backup = path + '.catalogue-' + token + '.bak';
    let fd;
    try { fd = openSync(journal, 'wx', mode); } catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    try { setMode(fd, mode); } finally { closeSync(fd); }
    if (needBackup) {
      try { writeNew(backup, backupBytes, mode); }
      catch (error) { unlinkSync(journal); if (error.code === 'EEXIST') continue; throw error; }
    }
    return { journal, backup: needBackup ? backup : null, token };
  }
  return fail('Could not find an unused backup name next to the manifest.');
}

function finishJournal(file, data) {
  const fd = openSync(file, 'r+');   // created by reserve() a moment ago
  try { writeSync(fd, JSON.stringify(data, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

function latestJournal(path) {
  const folder = dirname(path);
  let names;
  try { names = readdirSync(folder); } catch { fail('Manifest folder not found: ' + quote(folder)); }
  const prefix = basename(path);
  const found = names.filter(n => n.startsWith(prefix + '.catalogue-') && JOURNAL.test(n))
    .map(n => { const m = JOURNAL.exec(n); return { file: join(folder, n), ts: m[1], n: Number(m[2] || 1) }; })
    .sort((a, b) => (a.ts === b.ts ? a.n - b.n : a.ts < b.ts ? -1 : 1));
  if (!found.length) fail('Nothing to undo: no import record next to ' + quote(path) + '.');
  const last = found.at(-1);
  let data;
  try { data = JSON.parse(readFileSync(last.file, 'utf8')); } catch { fail('The record ' + quote(basename(last.file)) + ' is empty or damaged, so it cannot be undone automatically. Its backup file sits next to it.'); }
  if (!record(data) || data.format !== 'agentsutra-catalogue-journal' || data.version !== 1 || !record(data.before) || !record(data.after)) fail('The record ' + quote(basename(last.file)) + ' is not understood.');
  return { ...last, data };
}

function compareDocs(before, after) {
  const out = [];
  const a = before?.servers ?? {};
  const b = after?.servers ?? {};
  for (const name of Object.keys(a)) if (!Object.hasOwn(b, name)) out.push('  - removes ' + name);
  for (const name of Object.keys(b)) {
    if (!Object.hasOwn(a, name)) out.push('  + adds ' + name + (b[name].enabled === false ? ' (disabled)' : ''));
    else if (JSON.stringify(a[name]) !== JSON.stringify(b[name])) {
      const fields = [...new Set([...Object.keys(a[name]), ...Object.keys(b[name])])].filter(f => JSON.stringify(a[name][f]) !== JSON.stringify(b[name][f]));
      out.push('  ~ changes ' + name + ' (' + fields.join(', ') + ')');
    }
  }
  return out;
}
const parseOrNull = bytes => { try { return bytes ? JSON.parse(bytes.toString('utf8').replace(/^﻿/, '')) : { servers: {} }; } catch { return null; } };

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

function parseArgs(args, spec) {
  const out = { positional: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (spec.flags.includes(arg)) out[arg.slice(2)] = true;
    else if (spec.values.includes(arg)) {
      if (args[i + 1] === undefined || args[i + 1].startsWith('--')) fail(arg + ' needs a value.');
      out[arg.slice(2)] = args[++i];
    } else if (arg.startsWith('--')) fail('Unknown option ' + arg + ' for this command. Run: node agentsutra.mjs --help');
    else out.positional.push(arg);
  }
  return out;
}

async function preview(args) {
  const o = parseArgs(args, { flags: ['--json'], values: ['--from', '--manifest'] });
  if (o.positional.length) fail('Unexpected argument ' + quote(o.positional[0]) + '.');
  const plan = buildPlan(o.from ?? defaultFrom(), o.manifest ?? await defaultManifest());
  console.log(o.json ? JSON.stringify(publicPlan(plan), null, 2) : formatPlan(plan));
}

async function importCommand(args) {
  const o = parseArgs(args, { flags: ['--replace', '--json'], values: ['--from', '--manifest', '--only'] });
  if (o.positional.length) fail('Unexpected argument ' + quote(o.positional[0]) + '.');
  const plan = buildPlan(o.from ?? defaultFrom(), o.manifest ?? await defaultManifest());
  const only = o.only === undefined ? null : o.only.split(',').map(s => s.trim()).filter(Boolean);
  if (only && !only.length) fail('--only needs at least one server name.');
  if (only) {
    for (const name of only) {
      const hit = plan.servers.find(s => s.name === name);
      if (!hit) fail('--only: no server named ' + quote(name) + ' in the catalogue. Found: ' + (plan.servers.map(s => s.name).join(', ') || 'none') + '.');
      if (hit.status === 'skipped') fail('--only: ' + quote(name) + ' cannot be imported: ' + hit.reason + '.');
    }
  }
  const chosen = plan.servers.filter(s => !only || only.includes(s.name));
  const apply = chosen.filter(s => s.status === 'new' || (s.status === 'conflict' && o.replace));
  const leftConflicts = chosen.filter(s => s.status === 'conflict' && !o.replace);
  const result = { from: plan.from, manifest: plan.manifest, wrote: false, added: [], replaced: [], skippedConflicts: leftConflicts.map(s => s.name), identical: chosen.filter(s => s.status === 'same').map(s => s.name), backup: null, journal: null, environment: {} };
  if (apply.length) {
    const target = plan.manifest;
    const before = stateOf(target);   // refuses a symlink
    if (!before.exists) {
      const parent = dirname(target);
      const info = lstatOrNull(parent);
      if (!info) {
        if (!lstatOrNull(dirname(parent))) fail('Folder for the manifest does not exist: ' + quote(parent) + '.');
        mkdirSync(parent, { mode: 0o700 });
      } else if (!statSync(parent).isDirectory()) fail(quote(parent) + ' is not a folder.');
    }
    const servers = { ...plan.current.doc.servers };
    for (const s of apply) {
      servers[s.name] = { command: s.entry.command, ...(s.entry.args.length ? { args: s.entry.args } : {}), ...(s.entry.envVars.length ? { envVars: s.entry.envVars } : {}), enabled: false };
      (s.status === 'conflict' ? result.replaced : result.added).push(s.name);
      if (s.entry.envVars.length) result.environment[s.name] = s.entry.envVars;
    }
    const text = JSON.stringify({ servers }, null, 2) + '\n';
    const bytes = Buffer.from(text);
    let enabled;
    try { enabled = checkDoc(JSON.parse(text)); } catch (error) { fail('Refusing to write: the result is not a valid manifest (' + error.message + ').'); }
    const mode = before.exists ? before.mode : 0o600;
    const slot = reserve(target, mode, before.exists, before.bytes);
    finishJournal(slot.journal, {
      format: 'agentsutra-catalogue-journal', version: 1, kind: 'import', createdAt: new Date().toISOString(),
      catalogueFolder: plan.from, goRevision: GO_REVISION,
      before: { exists: before.exists, sha256: before.sha256, mode: before.exists ? before.mode.toString(8) : null, backup: slot.backup ? basename(slot.backup) : null },
      after: { exists: true, sha256: sha(bytes), mode: mode.toString(8) },
      added: result.added, replaced: result.replaced
    });
    try { replaceFile(target, bytes, mode); }
    catch (error) { for (const f of [slot.journal, slot.backup]) { try { if (f) unlinkSync(f); } catch { /* already gone */ } } throw error; }
    result.wrote = true;
    result.backup = slot.backup ?? 'did not exist';
    result.journal = slot.journal;
    result.enabledServers = enabled;
  }
  if (o.json) return console.log(JSON.stringify(result, null, 2));
  const out = [];
  for (const s of apply) out.push(...describe({ ...s, status: s.status === 'conflict' ? 'conflict' : 'new' }), '');
  if (!apply.length) out.push('Nothing to import: ' + (chosen.length ? 'every selected server is already in the manifest with the same settings, was skipped or conflicts (use --replace).' : 'the catalogue has no servers.'), '');
  else {
    out.push('Wrote ' + plan.manifest + ': ' + result.added.length + ' added, ' + result.replaced.length + ' replaced. All of them are disabled; nothing starts until you set "enabled": true (or switch them on in the app).');
    out.push(result.backup === 'did not exist' ? 'Backup: the manifest did not exist before, so undo will remove it.' : 'Backup of the previous manifest: ' + result.backup);
    if (!result.enabledServers) out.push('Note: no server in this manifest is enabled yet, so `check`, `export` and `run` say "No enabled servers" until you enable one.');
    out.push('Undo with: node agentsutra.mjs catalogue undo --manifest ' + JSON.stringify(plan.manifest));
  }
  if (leftConflicts.length) out.push('Skipped, different entry of the same name already in the manifest (use --replace): ' + leftConflicts.map(s => s.name).join(', '));
  if (result.identical.length) out.push('Already identical, left alone: ' + result.identical.join(', '));
  out.push(...environmentLines(result.environment), '', 'The Go service\'s files were only read.');
  console.log(out.join('\n'));
}

async function undo(args) {
  const o = parseArgs(args, { flags: ['--force', '--json'], values: ['--manifest'] });
  if (o.positional.length) fail('Unexpected argument ' + quote(o.positional[0]) + '.');
  const target = resolve(o.manifest ?? await defaultManifest());
  const latest = latestJournal(target);
  const { before, after } = latest.data;
  const now = stateOf(target);
  const matches = after.exists ? now.exists && now.sha256 === after.sha256 : !now.exists;
  if (!matches && !o.force) {
    fail('Refusing to undo: ' + quote(target) + ' was changed after the ' + latest.data.kind + ' of ' + latest.data.createdAt + ' (it no longer is the file that ' + latest.data.kind + ' wrote). Nothing was changed. Use --force to restore the backup anyway; the current file is kept as a backup first.');
  }
  let restore = null;
  if (before.exists) {
    const name = String(before.backup ?? '');
    if (!name || /[\\/]/.test(name) || !name.startsWith(basename(target) + '.catalogue-')) fail('The record names a backup that is not next to the manifest, so it cannot be used.');
    const file = join(dirname(target), name);
    let bytes;
    try { bytes = readFileSync(file); } catch { fail('The backup ' + quote(name) + ' is missing, so this cannot be undone. Nothing was changed.'); }
    if (sha(bytes) !== before.sha256) fail('The backup ' + quote(name) + ' was changed since it was made, so it will not be restored. Nothing was changed.');
    restore = { bytes, mode: parseInt(before.mode, 8) & 0o777 };
  }
  const lines = [];
  if (!matches) lines.push('Warning: --force given; the current file is not the one the ' + latest.data.kind + ' wrote.');
  const was = parseOrNull(now.bytes);
  const will = restore ? parseOrNull(restore.bytes) : { servers: {} };
  lines.push(restore ? 'Undo will restore ' + target + ' from ' + before.backup : 'Undo will remove ' + target + ' (it did not exist before the ' + latest.data.kind + ').');
  if (was && will) lines.push(...(compareDocs(was, will).length ? compareDocs(was, will) : ['  (no server entries differ)']));
  else lines.push('  (cannot list the differences: one of the files is not valid JSON)');
  const mode = now.exists ? now.mode : (restore ? restore.mode : 0o600);
  const slot = reserve(target, mode, now.exists, now.bytes);
  finishJournal(slot.journal, {
    format: 'agentsutra-catalogue-journal', version: 1, kind: 'undo', createdAt: new Date().toISOString(), undoes: basename(latest.file),
    before: { exists: now.exists, sha256: now.sha256, mode: now.exists ? now.mode.toString(8) : null, backup: slot.backup ? basename(slot.backup) : null },
    after: restore ? { exists: true, sha256: before.sha256, mode: restore.mode.toString(8) } : { exists: false, sha256: null, mode: null }
  });
  try { if (restore) replaceFile(target, restore.bytes, restore.mode); else if (now.exists) unlinkSync(target); }
  catch (error) { for (const f of [slot.journal, slot.backup]) { try { if (f) unlinkSync(f); } catch { /* already gone */ } } throw error; }
  lines.push('Done.' + (slot.backup ? ' The file that was replaced is kept as ' + slot.backup + '.' : ''),
    'Run undo again to put it back the way it was before this undo.');
  if (o.json) console.log(JSON.stringify({ manifest: target, restored: Boolean(restore), keptAs: slot.backup, journal: slot.journal, forced: !matches }, null, 2));
  else console.log(lines.join('\n'));
}

async function diff(args) {
  const o = parseArgs(args, { flags: ['--json'], values: ['--manifest', '--settings'] });
  if (o.positional.length !== 1) fail('Usage: node agentsutra.mjs catalogue diff TARGET --settings FILE [--manifest FILE]. Targets: ' + Object.keys(clients).join(', '));
  const manifest = resolve(o.manifest ?? await defaultManifest());
  if (!lstatOrNull(manifest)) fail('Manifest not found: ' + quote(manifest) + '. Pass --manifest FILE.');
  const report = diffSettings({ target: o.positional[0], manifest, settings: o.settings });
  console.log(o.json ? JSON.stringify(report, null, 2) : formatDiff(report));
}

export async function run(args) {
  const [command, ...rest] = args;
  if (command === 'preview') return preview(rest);
  if (command === 'import') return importCommand(rest);
  if (command === 'undo') return undo(rest);
  if (command === 'diff') return diff(rest);
  return fail('Use: node agentsutra.mjs catalogue preview|import|undo|diff. Run --help for the options.');
}
