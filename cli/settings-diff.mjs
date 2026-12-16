// Reads a client's existing settings file and compares its MCP entries with what `export` would print.
// It never writes, and it never returns a value from an env entry: only names of entries, fields and variables.
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { clients, load, render } from './manifest.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX = 10 * 1024 * 1024;
const ENV_FIELDS = new Set(['env', 'environment']);

// Settings files such as VS Code's and Zed's allow comments and trailing commas.
export function parseJsonc(text) {
  let out = '';
  let i = 0;
  const s = text.replace(/^﻿/, '');
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 2;
    } else { out += c; i++; }
  }
  // Trailing commas: a comma followed only by whitespace and a closing bracket (outside strings).
  let fixed = '';
  for (let k = 0; k < out.length; k++) {
    const c = out[k];
    if (c === '"') {
      let j = k + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === '\\' ? 2 : 1;
      fixed += out.slice(k, j + 1);
      k = j;
    } else if (c === ',' && /^\s*[}\]]/.test(out.slice(k + 1))) { /* drop it */ } else fixed += c;
  }
  return JSON.parse(fixed);
}

// A small TOML reader: tables, dotted keys, strings, numbers, booleans, arrays and inline tables.
// Multi-line strings are refused rather than guessed at.
export function parseToml(text) {
  const s = text.replace(/^﻿/, '');
  let i = 0;
  const root = {};
  const bad = why => { throw new Error('unsupported TOML (' + why + ')'); };
  const skipSpace = (newlines = false) => {
    for (;;) {
      while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || (newlines && s[i] === '\n'))) i++;
      if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; if (!newlines) return; } else return;
    }
  };
  const str = () => {
    const q = s[i];
    if (s.startsWith(q.repeat(3), i)) bad('multi-line string');
    let j = i + 1;
    if (q === "'") {
      while (j < s.length && s[j] !== "'" && s[j] !== '\n') j++;
      if (s[j] !== "'") bad('unterminated string');
      const v = s.slice(i + 1, j);
      i = j + 1;
      return v;
    }
    while (j < s.length && s[j] !== '"' && s[j] !== '\n') j += s[j] === '\\' ? 2 : 1;
    if (s[j] !== '"') bad('unterminated string');
    const raw = s.slice(i, j + 1);
    i = j + 1;
    try { return JSON.parse(raw); } catch { return bad('string escape'); }
  };
  const key = () => {
    const parts = [];
    for (;;) {
      skipSpace();
      if (s[i] === '"' || s[i] === "'") parts.push(str());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i, i + 200));
        if (!m) bad('key');
        parts.push(m[0]);
        i += m[0].length;
      }
      skipSpace();
      if (s[i] === '.') { i++; continue; }
      return parts;
    }
  };
  const value = () => {
    skipSpace(true);
    const c = s[i];
    if (c === '"' || c === "'") return str();
    if (c === '[') {
      i++;
      const list = [];
      for (;;) {
        skipSpace(true);
        if (s[i] === ']') { i++; return list; }
        list.push(value());
        skipSpace(true);
        if (s[i] === ',') i++;
        else if (s[i] !== ']') bad('array');
      }
    }
    if (c === '{') {
      i++;
      const table = {};
      for (;;) {
        skipSpace();
        if (s[i] === '}') { i++; return table; }
        const path = key();
        skipSpace();
        if (s[i] !== '=') bad('inline table');
        i++;
        assign(table, path, value());
        skipSpace();
        if (s[i] === ',') i++;
        else if (s[i] !== '}') bad('inline table');
      }
    }
    const m = /^[^\s,\]}#]+/.exec(s.slice(i, i + 200));
    if (!m) bad('value');
    i += m[0].length;
    if (m[0] === 'true') return true;
    if (m[0] === 'false') return false;
    return /^[+-]?\d[\d_]*(\.\d+)?$/.test(m[0]) ? Number(m[0].replace(/_/g, '')) : m[0];
  };
  const descend = (table, path) => {
    let at = table;
    for (const part of path) {
      if (part === '__proto__') bad('key');
      if (!Object.hasOwn(at, part)) at[part] = {};
      if (Array.isArray(at[part])) at = at[part][at[part].length - 1];
      else at = at[part];
      if (!record(at)) bad('table clash');
    }
    return at;
  };
  const assign = (table, path, v) => { descend(table, path.slice(0, -1))[path.at(-1)] = v; };
  let table = root;
  while (i < s.length) {
    skipSpace(true);
    if (i >= s.length) break;
    if (s[i] === '[') {
      const array = s[i + 1] === '[';
      i += array ? 2 : 1;
      const path = key();
      skipSpace();
      if (s[i] !== ']' || (array && s[i + 1] !== ']')) bad('table header');
      i += array ? 2 : 1;
      if (array) {
        const parent = descend(root, path.slice(0, -1));
        const last = path.at(-1);
        if (!Array.isArray(parent[last])) parent[last] = [];
        const fresh = {};
        parent[last].push(fresh);
        table = fresh;
      } else table = descend(root, path);
    } else {
      const path = key();
      skipSpace();
      if (s[i] !== '=') bad('expected =');
      i++;
      assign(table, path, value());
    }
    skipSpace();
    if (i < s.length && s[i] !== '\n') bad('text after a value');
  }
  return root;
}

// Block-style YAML for the part Hermes uses: nested maps, lists, plain and quoted scalars, flow lists and maps.
// Anything fancier (anchors, multi-line scalars, tabs) is refused.
export function parseYaml(text) {
  const bad = why => { throw new Error('unsupported YAML (' + why + ')'); };
  const lines = [];
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (/\t/.test(raw.match(/^\s*/)[0])) bad('tab indentation');
    const body = raw.replace(/^\s*#.*$/, '');
    if (!body.trim() || body.trim() === '---') continue;
    lines.push({ indent: body.match(/^ */)[0].length, text: body.trim() });
  }
  const scalar = raw => {
    let v = raw.trim();
    if (/^[|>&*!]/.test(v)) bad('multi-line scalar, anchor or tag');
    if (/^["[{]/.test(v)) { try { return JSON.parse(v); } catch { return bad('flow value'); } }
    if (/^'/.test(v)) return v.replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
    v = v.replace(/\s+#.*$/, '');
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (v === 'null' || v === '~' || v === '') return null;
    return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  };
  let pos = 0;
  const unquote = k => (/^["']/.test(k) ? scalar(k) : k);
  const block = indent => {
    if (pos >= lines.length || lines[pos].indent < indent) return null;
    const at = lines[pos].indent;
    if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
      const list = [];
      while (pos < lines.length && lines[pos].indent === at && (lines[pos].text.startsWith('- ') || lines[pos].text === '-')) {
        const rest = lines[pos].text.slice(1).trim();
        pos++;
        if (!rest) list.push(block(at + 1));
        else if (/^[^"'[{][^:]*:(\s|$)/.test(rest)) bad('map inside a list');
        else list.push(scalar(rest));
      }
      return list;
    }
    const map = {};
    while (pos < lines.length && lines[pos].indent === at) {
      const m = /^("[^"]*"|'[^']*'|[^:\s][^:]*?)\s*:(?:\s+(.*))?$/.exec(lines[pos].text);
      if (!m) bad('line');
      const name = unquote(m[1]);
      if (name === '__proto__') bad('key');
      pos++;
      if (m[2] !== undefined && m[2] !== '') map[name] = scalar(m[2]);
      else if (pos < lines.length && (lines[pos].indent > at || (lines[pos].indent === at && lines[pos].text.startsWith('- ')))) map[name] = block(lines[pos].indent);
      else map[name] = null;
    }
    if (pos < lines.length && lines[pos].indent > at) bad('indentation');
    return map;
  };
  const doc = block(0) ?? {};
  if (pos < lines.length) bad('indentation');
  return doc;
}

const KEYS = { codex: 'mcp_servers', vscode: 'servers', opencode: 'mcp', hermes: 'mcp_servers', zed: 'context_servers' };
export const settingsKey = target => KEYS[target] || 'mcpServers';

export function readSettings(target, file) {
  const path = resolve(file);
  let info;
  try { info = statSync(path); } catch { throw new Error('Settings file not found: ' + JSON.stringify(path) + '. Check the path given to --settings.'); }
  if (!info.isFile()) throw new Error('Settings path is not a file: ' + JSON.stringify(path));
  if (info.size > MAX) throw new Error('Settings file is larger than 10 MB, not reading it.');
  const text = readFileSync(path, 'utf8');
  let doc;
  try {
    if (target === 'codex') doc = parseToml(text);
    else if (target === 'hermes') { try { doc = parseJsonc(text); } catch { doc = parseYaml(text); } }
    else doc = parseJsonc(text);
  } catch (error) {
    throw new Error('Cannot read ' + clients[target] + ' settings as ' + (target === 'codex' ? 'TOML' : target === 'hermes' ? 'YAML or JSON' : 'JSON') + ': ' + error.message);
  }
  if (!record(doc)) throw new Error('The settings file does not hold an object at the top level.');
  const key = settingsKey(target);
  const servers = doc[key] ?? {};
  if (!record(servers)) throw new Error('"' + key + '" in the settings file is not a table of servers.');
  return { path, key, servers };
}

function exportedEntries(target, servers) {
  const text = render(servers, target);
  if (target === 'codex') return parseToml(text).mcp_servers;
  return Object.values(JSON.parse(text))[0];
}

const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (record(v)) return Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]));
  return v;
}

// Names only: which fields differ, and for env tables which variable names are on which side.
function envDetail(want, have) {
  const w = record(want) ? Object.keys(want) : [];
  const h = record(have) ? Object.keys(have) : [];
  const parts = [];
  const onlyHave = h.filter(k => !w.includes(k));
  const onlyWant = w.filter(k => !h.includes(k));
  const value = w.filter(k => h.includes(k) && !same(want[k], have[k]));
  if (onlyHave.length) parts.push('only in your file: ' + onlyHave.join(', '));
  if (onlyWant.length) parts.push('only in the export: ' + onlyWant.join(', '));
  if (value.length) parts.push('value differs: ' + value.join(', '));
  return parts.length ? ' (' + parts.join('; ') + ')' : '';
}

function fieldDiff(want, have) {
  if (!record(have)) return ['(the whole entry is not a table)'];
  const out = [];
  for (const field of [...new Set([...Object.keys(want), ...Object.keys(have)])].sort()) {
    const detail = ENV_FIELDS.has(field) ? envDetail(want[field], have[field]) : '';
    if (!Object.hasOwn(have, field)) out.push(field + ' (missing in your file)' + detail);
    else if (!Object.hasOwn(want, field)) out.push(field + (detail || ' (only in your file, would be dropped if you replace the entry)'));
    else if (!same(want[field], have[field])) out.push(field + detail);
  }
  return out;
}

export function diffSettings({ target, manifest, settings }) {
  if (!target || !Object.hasOwn(clients, target)) throw new Error('Choose a target: ' + Object.keys(clients).join(', '));
  if (!settings) throw new Error('Pass --settings FILE: the path of your ' + clients[target] + ' settings file. No default location is assumed.');
  const enabled = load(manifest);
  const wanted = exportedEntries(target, enabled);
  const current = readSettings(target, settings);
  const result = [];
  for (const [name, want] of Object.entries(wanted)) {
    if (!Object.hasOwn(current.servers, name)) result.push({ name, action: 'add' });
    else {
      const fields = fieldDiff(want, current.servers[name]);
      result.push(fields.length ? { name, action: 'change', fields } : { name, action: 'leave' });
    }
  }
  const mine = new Set(Object.keys(wanted));
  return {
    target, client: clients[target], manifest: resolve(manifest), settings: current.path, key: current.key,
    wrote: false, entries: result,
    untouched: Object.keys(current.servers).filter(name => !mine.has(name))
  };
}

export function formatDiff(report) {
  const pad = Math.max(0, ...report.entries.map(e => e.name.length));
  const lines = [
    'AgentSutra   /   Client settings preview   ' + report.client + ' (' + report.target + ')',
    'Manifest:  ' + report.manifest,
    'Settings:  ' + report.settings + '   (entries under "' + report.key + '")', ''
  ];
  const label = { add: 'ADD    ', change: 'CHANGE ', leave: 'SAME   ' };
  for (const e of report.entries) {
    lines.push(label[e.action] + e.name.padEnd(pad) + '  ' + (e.action === 'add' ? 'not in your settings yet'
      : e.action === 'leave' ? 'already matches, left alone' : 'differs in: ' + e.fields.join('; ')));
  }
  if (report.untouched.length) lines.push('', 'Other entries in your settings, not touched by the export: ' + report.untouched.join(', '));
  const n = a => report.entries.filter(e => e.action === a).length;
  lines.push('', n('add') + ' to add, ' + n('change') + ' to change, ' + n('leave') + ' to leave alone.',
    'Nothing was written. No values are shown here; run `export` to see the entries, then merge them yourself.');
  return lines.join('\n');
}
