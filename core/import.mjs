import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { describeTool } from './providers/claude.mjs';
import { redact } from './secrets.mjs';
import { HttpError, clip, titleFrom } from './util.mjs';

// Bringing a conversation that already exists in Claude Code or Codex into AgentSutra.
//
// What is read: only inside the agent's own data folder (CLAUDE_CONFIG_DIR or ~/.claude, then projects/<folder>/<id>.jsonl;
// CODEX_HOME or ~/.codex, then sessions/YYYY/MM/DD/rollout-*.jsonl). The folder is resolved with realpath, every file
// is checked to be inside it after its own links are resolved, links are never followed (a link is skipped), and a file
// is opened without blocking and must be a regular file, so a named pipe or a device is refused instead of waited for.
// The `id` from a request is only compared with the ids found on disk; it is never part of a path.
//
// What is made of it: AgentSutra's own transcript items. Text from the file is outside text: it is shown as text and
// nothing in it sets a mode, a command, a check or a setting. Saved keys are removed from every string.
//
// Verified against real files: the Claude Code format (see claudeItems), by reading the shape of files on a machine with
// Claude Code 2.1.x. Not verified against a real file: the Codex format (see codexItems); it follows what Codex writes to
// a rollout as far as the existing Codex driver and its stand-in show, and skips what it does not know.

export const LIMITS = {
  fileBytes: 32 * 1024 * 1024,   // read at most this much of one file, from its start
  lineBytes: 4 * 1024 * 1024,    // a longer line is skipped
  items: 4000,                   // items made from one file
  text: 20000,                   // characters of one message
  output: 8000,                  // characters of one tool's output
  head: 1024 * 1024,             // read of each file when listing
  listFiles: 300,                // files looked at when listing
  listBytes: 48 * 1024 * 1024    // all reads of one listing
};

const AGENTS = { claude: 'Claude Code', codex: 'Codex' };
export const importAgents = () => Object.keys(AGENTS);
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)); };

function dataRoot(agent) {
  const base = agent === 'claude' ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') : process.env.CODEX_HOME || join(homedir(), '.codex');
  const wanted = resolve(base, agent === 'claude' ? 'projects' : 'sessions');
  try { return realpathSync.native(wanted); } catch { return null; }
}

// Every candidate file of an agent: { id, path, folder }. Names only; nothing is opened here. Links are skipped.
function candidates(agent, root) {
  const found = [];
  const names = dir => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  if (agent === 'claude') {
    for (const folder of names(root)) {
      if (!folder.isDirectory()) continue;   // a link to a folder is not one
      for (const file of names(join(root, folder.name))) {
        const match = file.isFile() && /^(.+)\.jsonl$/.exec(file.name);
        if (match && ID.test(match[1])) found.push({ id: match[1], path: join(root, folder.name, file.name), folder: folder.name, rel: folder.name + '/' + file.name });
      }
    }
    return found;
  }
  const numbered = (dir, width) => names(dir).filter(entry => entry.isDirectory() && new RegExp('^\\d{' + width + '}$').test(entry.name));
  for (const year of numbered(root, 4)) for (const month of numbered(join(root, year.name), 2)) for (const day of numbered(join(root, year.name, month.name), 2)) {
    for (const file of names(join(root, year.name, month.name, day.name))) {
      const match = file.isFile() && /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file.name);
      if (match) found.push({ id: match[1].toLowerCase(), path: join(root, year.name, month.name, day.name, file.name), folder: '', rel: [year.name, month.name, day.name, file.name].join('/') });
    }
  }
  return found;
}

// A conversation is identified by the folder it is in plus its id, as one opaque key. The key is made from names found on disk
// now and is only ever compared with the keys of a fresh listing; it is never decoded and never part of a path.
export const keyOf = (agent, entry) => 'k_' + createHash('sha256').update(agent + '\0' + entry.rel).digest('hex').slice(0, 24);

// Opens one file of the data folder for reading and returns what is needed to read it, or null when it must not be read.
// A file with a second name (a hard link) is refused: it can be a file from outside the folder under a name inside it. Once it is
// open, the descriptor is compared with a fresh look at the listed path (same device and inode, still no link, still inside the
// folder), so a name that was swapped between the check and the open is not read. The same pattern as core/files.mjs.
export function openFile(path, given, { afterOpen } = {}) {
  let fd;
  try {
    const root = realpathSync.native(given);   // the file's real path below is spelled this way too (on Windows, not as RUNNER~1)
    if (lstatSync(path).isSymbolicLink()) return null;
    const real = realpathSync.native(path);
    if (!inside(root, real)) return null;
    fd = openSync(real, constants.O_RDONLY | NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    afterOpen?.();   // for a test: the name is swapped here, between the open and the comparison below
    const stat = fstatSync(fd, { bigint: true });
    let ok = stat.isFile() && stat.nlink <= 1n;   // a pipe or a device is refused, not waited for
    if (ok) {
      const now = lstatSync(path, { bigint: true });
      ok = !now.isSymbolicLink() && now.dev === stat.dev && now.ino === stat.ino && realpathSync.native(path) === real && inside(root, real);
    }
    if (ok && process.platform === 'linux') {
      let actual = null;
      try { actual = readlinkSync('/proc/self/fd/' + fd); } catch { /* not available */ }
      if (actual && actual.startsWith('/')) ok = inside(root, actual.replace(/ \(deleted\)$/, ''));
    }
    if (!ok) { closeSync(fd); return null; }
    return { fd, size: Number(stat.size), mtimeMs: Number(stat.mtimeMs) };
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
    return null;
  }
}

function readHead(opened, max) {
  const length = Math.min(opened.size, max);
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const got = readSync(opened.fd, buffer, done, length - done, done);
    if (!got) break;
    done += got;
  }
  return buffer.subarray(0, done);
}

// The complete lines of a head of a file. A last line that may be cut is left out.
function linesOf(bytes, more) {
  const lines = bytes.toString('utf8').split('\n');
  if (more) lines.pop();
  return lines.filter(line => line.trim());
}

const parse = line => { try { const value = JSON.parse(line); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };
const text = value => typeof value === 'string' ? value : '';
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g;
const plain = value => text(value).replace(CONTROL, '');
const tagless = value => plain(value).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// Tool input from a file is kept to a small depth and size: a few levels, 30 entries each, strings clipped. What is deeper is
// replaced by a marker and counted, so a nested file cannot make a record that later code fails to walk.
export const DEPTH = 6;
const DEEP = '[nested too deeply]';
function cleanValue(value, depth, cut, max = 8000) {
  if (typeof value === 'string') return clip(plain(value), max);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= DEPTH) { cut.count++; return DEEP; }
  if (Array.isArray(value)) return value.slice(0, 30).map(entry => cleanValue(entry, depth + 1, cut, max));
  const out = {};
  for (const [name, entry] of Object.entries(value).slice(0, 30)) out[clip(plain(name), 120)] = cleanValue(entry, depth + 1, cut, max);
  return out;
}

// What a tool call looks like in the transcript. The input is cleaned first and describeTool (written for live input) never sees
// the raw one; its titles, details and diffs get the same control-character stripping as every other text.
function describeClean(name, rawInput, cwd, cut) {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? cleanValue(rawInput, 0, cut, 60000) : {};
  let made;
  try { made = describeTool(name, input, cwd); } catch { made = { kind: 'other', title: name }; }
  const line = (value, max) => clip(plain(typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)), max);
  const out = { kind: made.kind, title: line(made.title, 400) };
  if (made.detail !== undefined && made.detail !== null) out.detail = line(made.detail, 400);
  if (Array.isArray(made.diffs)) out.diffs = made.diffs.map(diff => ({ path: line(diff.path, 400), oldText: line(diff.oldText, 60000), newText: line(diff.newText, 60000) }));
  const shown = {};
  for (const [key, value] of Object.entries(input).slice(0, 30)) shown[key] = typeof value === 'string' ? clip(value, 8000) : value;
  return { ...out, input: shown };
}

// ---- Claude Code -----------------------------------------------------------------------------------
// One JSON object per line. Conversation records have type "user" or "assistant" and a message { role, content }, where content
// is a string or blocks: text, thinking, tool_use { id, name, input }, tool_result { tool_use_id, content, is_error }, image.
// Other records (queue operations, attachments, titles, costs, mode changes) are bookkeeping, not conversation.
const CLAUDE_BOOKKEEPING = new Set(['queue-operation', 'attachment', 'last-prompt', 'ai-title', 'custom-title', 'mode', 'cost-state', 'tools-used', 'pr-link',
  'api-request-route', 'atis-latch', 'file-history-snapshot', 'summary', 'agent-name', 'permission-mode', 'worktree-state']);

const claudeEncode = path => path.replace(/[^a-zA-Z0-9]/g, '-');

function claudeText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text').map(block => text(block.text)).join('\n');
}

function claudeSummary(lines) {
  let prompt = '', cwd = '', first = 0, messages = 0, title = '';
  for (const line of lines) {
    const entry = parse(line);
    if (!entry) continue;
    if (!cwd && typeof entry.cwd === 'string') cwd = entry.cwd;
    if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') title = entry.aiTitle;
    if (entry.isSidechain || entry.isMeta) continue;
    if (entry.type === 'user' && entry.message?.role === 'user') {
      const body = claudeText(entry.message.content);
      if (!body.trim() || /^<(local-command-|system-reminder)/.test(body.trim())) continue;
      messages++;
      if (!prompt) { prompt = tagless(body); first = Date.parse(entry.timestamp) || 0; }
    } else if (entry.type === 'assistant' && Array.isArray(entry.message?.content) && entry.message.content.some(block => block?.type === 'text' && text(block.text).trim())) messages++;
  }
  return { prompt, cwd, first, messages, title: tagless(title) };
}

// Items for the transcript from the lines of a Claude Code file. `shown` counts what became an item.
function claudeItems(lines, ctx) {
  const items = [];
  const tools = new Map();   // tool_use id -> item
  const skip = new Counter();
  const cut = { count: 0 };
  let cwd = '', model = '', cost = null, title = '', n = 0;
  const add = item => { if (items.length >= LIMITS.items) { skip.add('beyond the ' + LIMITS.items + ' items that are shown'); return null; } items.push({ id: 'imp_' + ++n, ...item }); return items.at(-1); };
  for (const line of lines) {
    const entry = parse(line);
    if (!entry) { skip.add('lines that could not be read'); continue; }
    if (typeof entry.cwd === 'string' && !cwd) cwd = entry.cwd;
    const kind = entry.type;
    if (kind === 'ai-title' && typeof entry.aiTitle === 'string') title = entry.aiTitle;
    if (kind === 'cost-state' && typeof entry.totalCostUSD === 'number' && Number.isFinite(entry.totalCostUSD) && entry.totalCostUSD >= 0) cost = entry.totalCostUSD;
    if (CLAUDE_BOOKKEEPING.has(kind)) continue;
    if (kind === 'system') { if (entry.subtype === 'compact_boundary') add({ type: 'info', text: 'Claude Code compacted the conversation here.' }); continue; }
    if (kind !== 'user' && kind !== 'assistant') { skip.add('records of an unknown kind'); continue; }
    if (entry.isSidechain) { skip.add('records of a sub-agent'); continue; }
    const message = entry.message;
    if (!message || typeof message !== 'object') { skip.add('records without a message'); continue; }
    const when = Date.parse(entry.timestamp) || undefined;
    if (kind === 'user') {
      if (entry.isMeta) { skip.add('messages Claude Code added itself'); continue; }
      const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [];
      if (entry.isCompactSummary) {
        add({ type: 'info', text: 'Claude Code summarised the earlier part of this conversation:\n\n' + clip(plain(claudeText(message.content)), 4000), ts: when });
        continue;
      }
      for (const block of content) {
        if (block?.type === 'text') {
          const body = plain(block.text);
          if (!body.trim()) continue;
          if (/^<(local-command-caveat|system-reminder)/.test(body.trim())) { skip.add('messages Claude Code added itself'); continue; }
          add({ type: 'user', text: clip(body, LIMITS.text), ts: when });
        } else if (block?.type === 'tool_result') {
          const tool = tools.get(block.tool_use_id);
          if (!tool) { skip.add('tool results without their call'); continue; }
          tool.status = block.is_error ? 'error' : 'ok';
          tool.output = clip(plain(claudeResult(block.content)), LIMITS.output);
        } else if (block?.type === 'image') skip.add('pictures (not kept)');
        else skip.add('content of an unknown kind');
      }
      continue;
    }
    // assistant
    if (typeof message.model === 'string' && message.model && !message.model.startsWith('<')) model = message.model;
    if (entry.isApiErrorMessage) { add({ type: 'error', text: clip(plain(claudeText(message.content)) || 'The service reported an error.', 2000), ts: when }); continue; }
    const content = Array.isArray(message.content) ? message.content : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [];
    for (const block of content) {
      if (block?.type === 'text') { if (text(block.text).trim()) add({ type: 'assistant', text: clip(plain(block.text), LIMITS.text), streaming: false, ts: when }); }
      else if (block?.type === 'thinking') { if (text(block.thinking).trim()) add({ type: 'thinking', text: clip(plain(block.thinking), LIMITS.text), streaming: false, ts: when }); }
      else if (block?.type === 'tool_use') {
        if (typeof block.name !== 'string' || typeof block.id !== 'string') { skip.add('tool calls that could not be read'); continue; }
        const item = add({ type: 'tool', name: clip(plain(block.name), 120), ...describeClean(block.name, block.input, ctx.cwd || cwd || '', cut), status: 'cancelled', output: 'No result was recorded for this call.', ts: when });
        if (item) tools.set(block.id, item);
      } else if (block?.type === 'redacted_thinking') continue;
      else skip.add('content of an unknown kind');
    }
  }
  return { items, skipped: skip, cwd, model, cost, title: tagless(title), cut: cut.count };
}

function claudeResult(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map(part => part?.type === 'text' ? text(part.text) : part?.type === 'image' ? '[picture not kept]' : '').filter(Boolean).join('\n');
}

// ---- Codex -----------------------------------------------------------------------------------------
// A rollout: one JSON object per line, { timestamp, type, payload }. "session_meta" has the thread id and folder; "response_item"
// holds what the model saw and said (message, reasoning, function_call, function_call_output, local_shell_call, custom_tool_call and
// its output, web_search_call); "event_msg" and "turn_context" repeat or describe it. Older rollouts have the items as top-level
// records without the envelope: those are read too. Not checked against a real file: only the shape described here.
const CODEX_ITEMS = new Set(['message', 'reasoning', 'function_call', 'function_call_output', 'local_shell_call', 'custom_tool_call', 'custom_tool_call_output', 'web_search_call']);
const CODEX_BOOKKEEPING = new Set(['session_meta', 'event_msg', 'turn_context', 'state', 'session']);
const CODEX_PREAMBLE = /^\s*(<environment_context>|<user_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions|<permissions instructions>|<user_action>|<turn_aborted>)/;

const codexParts = content => (Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : []);

function codexUnwrap(entry) {
  if (entry.type === 'response_item' && entry.payload && typeof entry.payload === 'object') return entry.payload;
  if (CODEX_ITEMS.has(entry.type)) return entry;
  return null;
}

function codexSummary(lines) {
  let prompt = '', cwd = '', id = '', first = 0, messages = 0;
  for (const line of lines) {
    const entry = parse(line);
    if (!entry) continue;
    if (entry.type === 'session_meta' && entry.payload) { id ||= text(entry.payload.id); cwd ||= text(entry.payload.cwd); first ||= Date.parse(entry.payload.timestamp || entry.timestamp) || 0; }
    else if (!id && typeof entry.id === 'string' && entry.type === undefined) { id = entry.id; first ||= Date.parse(entry.timestamp) || 0; }   // the first line of an older rollout
    if (!cwd && entry.type === 'turn_context' && typeof entry.payload?.cwd === 'string') cwd = entry.payload.cwd;
    const item = codexUnwrap(entry);
    if (item?.type !== 'message') continue;
    const body = codexParts(item.content).map(part => text(part?.text)).join('\n');
    if (item.role === 'user' && body.trim() && !CODEX_PREAMBLE.test(body)) { messages++; if (!prompt) prompt = tagless(body); }
    else if (item.role === 'assistant' && body.trim()) messages++;
  }
  return { prompt, cwd, id, first, messages };
}

function codexCommand(value) {
  if (Array.isArray(value)) {
    const parts = value.filter(part => typeof part === 'string');
    if (parts.length === 3 && /^(ba|z|da)?sh$/.test(parts[0]) && /^-l?c$/.test(parts[1])) return parts[2];
    return parts.join(' ');
  }
  return text(value);
}

function codexItems(lines, ctx) {
  const items = [];
  const calls = new Map();
  const skip = new Counter();
  const cut = { count: 0 };
  let cwd = '', id = '', n = 0;
  const add = item => { if (items.length >= LIMITS.items) { skip.add('beyond the ' + LIMITS.items + ' items that are shown'); return null; } items.push({ id: 'imp_' + ++n, ...item }); return items.at(-1); };
  const call = (callId, item) => { const made = add(item); if (made && typeof callId === 'string') calls.set(callId, made); };
  for (const line of lines) {
    const entry = parse(line);
    if (!entry) { skip.add('lines that could not be read'); continue; }
    const when = Date.parse(entry.timestamp) || undefined;
    if (entry.type === 'session_meta' && entry.payload) { id ||= text(entry.payload.id); cwd ||= text(entry.payload.cwd); continue; }
    if (entry.type === undefined && typeof entry.id === 'string' && !id) { id = entry.id; continue; }   // older rollouts: the first line names the thread
    if (entry.type === 'turn_context' && !cwd && typeof entry.payload?.cwd === 'string') cwd = entry.payload.cwd;
    if (CODEX_BOOKKEEPING.has(entry.type)) continue;
    if (entry.type === 'compacted') { add({ type: 'info', text: 'Codex compacted the conversation here.' }); continue; }
    const item = codexUnwrap(entry);
    if (!item) { skip.add('records of an unknown kind'); continue; }
    switch (item.type) {
      case 'message': {
        const parts = codexParts(item.content);
        const body = plain(parts.map(part => text(part?.text)).join('\n'));
        const pictures = parts.filter(part => part?.type === 'input_image').length;
        if (pictures) skip.add('pictures (not kept)');
        if (item.role === 'user') {
          if (!body.trim()) continue;
          if (CODEX_PREAMBLE.test(body)) { skip.add('instructions Codex added itself'); continue; }
          add({ type: 'user', text: clip(body, LIMITS.text), ts: when });
        } else if (item.role === 'assistant') { if (body.trim()) add({ type: 'assistant', text: clip(body, LIMITS.text), streaming: false, ts: when }); }
        else skip.add('instructions Codex added itself');
        break;
      }
      case 'reasoning': {
        const body = plain([...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])].map(part => typeof part === 'string' ? part : text(part?.text)).filter(Boolean).join('\n\n'));
        if (body.trim()) add({ type: 'thinking', text: clip(body, LIMITS.text), streaming: false, ts: when });
        break;
      }
      case 'function_call': case 'custom_tool_call': {
        const name = plain(item.name).slice(0, 120) || 'tool';
        let args = item.type === 'function_call' ? parse(text(item.arguments)) : null;
        const raw = item.type === 'custom_tool_call' ? plain(item.input) : '';
        if (item.type === 'function_call' && !args) args = {};
        if (/^(shell|container\.exec|exec_command|shell_command|bash)$/.test(name) && args) {
          const command = codexCommand(args.command ?? args.cmd);
          call(item.call_id, { type: 'tool', name, kind: 'bash', title: clip(plain(command) || 'Shell command', 400), status: 'cancelled', output: 'No result was recorded for this call.', ts: when });
        } else if (name === 'apply_patch') {
          const patch = plain(raw || text(args?.input) || codexCommand(args?.command)), files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1].trim()).slice(0, 50);
          call(item.call_id, { type: 'tool', name, kind: 'edit', title: files.join(', ') || 'File changes', status: 'cancelled', output: 'No result was recorded for this call.', ts: when });
        } else {
          const shown = cleanValue(args || {}, 0, cut);
          if (raw) shown.input = clip(raw, 8000);
          call(item.call_id, { type: 'tool', name, kind: 'other', title: name, input: shown, status: 'cancelled', output: 'No result was recorded for this call.', ts: when });
        }
        break;
      }
      case 'local_shell_call': {
        const command = codexCommand(item.action?.command);
        call(item.call_id, { type: 'tool', name: 'shell', kind: 'bash', title: clip(plain(command) || 'Shell command', 400), status: 'cancelled', output: 'No result was recorded for this call.', ts: when });
        break;
      }
      case 'web_search_call':
        add({ type: 'tool', name: 'web_search', kind: 'web', title: clip(plain(text(item.action?.query) || 'Web search'), 400), status: 'ok', output: '', ts: when });
        break;
      case 'function_call_output': case 'custom_tool_call_output': {
        const tool = calls.get(item.call_id);
        if (!tool) { skip.add('tool results without their call'); break; }
        let output = item.output;
        if (typeof output === 'string') { const inner = parse(output); if (inner && typeof inner.output === 'string') output = inner.output; }
        else if (output && typeof output === 'object') output = typeof output.content === 'string' ? output.content : JSON.stringify(output);
        tool.output = clip(plain(output), LIMITS.output);
        tool.status = /^(Exit code|exit code):?\s*[1-9]/.test(tool.output) || item.success === false ? 'error' : 'ok';
        break;
      }
      default: skip.add('records of an unknown kind');
    }
  }
  return { items, skipped: skip, cwd, id, model: '', cost: null, title: '', cut: cut.count };
}

class Counter {
  constructor() { this.counts = new Map(); }
  add(reason) { this.counts.set(reason, (this.counts.get(reason) || 0) + 1); }
  get total() { let sum = 0; for (const count of this.counts.values()) sum += count; return sum; }
  list() { return [...this.counts].map(([reason, count]) => ({ reason, count })); }
}

// ---- listing and loading ---------------------------------------------------------------------------
function samePlace(a, b) {
  const real = value => { try { return realpathSync.native(value); } catch { return resolve(value); } };
  return real(a) === real(b);
}
function within(root, path) {
  const real = value => { try { return realpathSync.native(value); } catch { return resolve(value); } };
  return inside(real(root), real(path));
}

// The project a folder belongs to: the one whose folder it is, or the deepest one it sits in.
export function projectFor(projects, cwd) {
  if (!cwd || !isAbsolute(cwd)) return null;
  let best = null;
  for (const project of projects) {
    if (!within(project.path, cwd)) continue;
    if (!best || project.path.length > best.path.length) best = project;
  }
  return best;
}

export function listSessions({ agent, projects = [], project: wanted, keys = [] }) {
  if (!Object.hasOwn(AGENTS, agent)) throw new HttpError(400, 'Choose claude or codex.');
  const root = dataRoot(agent);
  if (!root) return { agent, sessions: [], total: 0, note: AGENTS[agent] + ' has no saved conversations on this computer.' };
  // What is shown from a file is made as the import makes it: control and direction characters out, saved keys hidden.
  const shown = value => redact(plain(value), ...keys);
  const files = [];
  for (const entry of candidates(agent, root)) {
    try { const stat = lstatSync(entry.path); if (stat.isFile()) files.push({ ...entry, mtimeMs: stat.mtimeMs }); } catch { /* gone meanwhile */ }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions = [];
  const unread = new Counter();
  let spent = 0, partial = false;
  for (const entry of files.slice(0, LIMITS.listFiles)) {
    if (spent >= LIMITS.listBytes) { partial = true; break; }
    const opened = openFile(entry.path, root);
    if (!opened) { unread.add('that are not plain files inside ' + AGENTS[agent] + '\'s own folder'); continue; }
    let summary, more = false, complete = 0;
    try {
      const bytes = readHead(opened, LIMITS.head);
      spent += bytes.length;
      more = opened.size > bytes.length;
      const lines = linesOf(bytes, more);
      complete = lines.length;
      summary = (agent === 'claude' ? claudeSummary : codexSummary)(lines);
      summary.more = more;
    } finally { closeSync(opened.fd); }
    const folder = summary.cwd || '';
    const match = projectFor(projects, folder);
    if (!summary.messages && !summary.prompt) {   // nothing to carry on from
      if (more && !complete) unread.add('whose first line is longer than ' + (LIMITS.head / 1048576) + ' MB');
      else unread.add('with no messages in the part that was read');
      continue;
    }
    const prompt = shown(summary.prompt);
    sessions.push({
      id: entry.id, key: keyOf(agent, entry), agent, prompt: prompt.length > 160 ? prompt.slice(0, 160) + '…' : prompt || '(no prompt found)', title: shown(summary.title) || undefined,
      time: Math.round(entry.mtimeMs), folder: shown(folder), messages: summary.messages, more: summary.more || undefined,
      project: match?.id || null, forProject: wanted ? match?.id === wanted : undefined, size: opened.size,
      encodedOk: agent !== 'claude' || (!!folder && claudeEncode(folder) === entry.folder)
    });
  }
  if (wanted) sessions.sort((a, b) => (b.forProject ? 1 : 0) - (a.forProject ? 1 : 0) || b.time - a.time);
  const notes = [];
  if (files.length > LIMITS.listFiles) notes.push('Only the ' + LIMITS.listFiles + ' most recent of ' + files.length + ' conversations are listed.');
  if (partial) notes.push('The list stopped early to keep reading small. Older conversations are not shown.');
  if (unread.total) notes.push(unread.total + (unread.total === 1 ? ' conversation is' : ' conversations are') + ' not listed: ' + unread.list().map(entry => entry.count + ' ' + entry.reason).join(', ') + '.');
  return { agent, sessions, total: files.length, unread: unread.total ? unread.list() : undefined, note: notes.join(' ') || undefined };
}

// Reads one conversation and converts it. `id` is matched against the files found; it is never used as a path.
// The conversation is named by `key` (from the list) or, for a caller that has only an id, by `id` when exactly one conversation has it.
export function loadSession({ agent, id, key, keys = [] }) {
  if (!Object.hasOwn(AGENTS, agent)) throw new HttpError(400, 'Choose claude or codex.');
  if (key !== undefined && (typeof key !== 'string' || !/^k_[0-9a-f]{24}$/.test(key))) throw new HttpError(400, 'That is not a conversation key. Refresh the list and choose again.');
  if (key === undefined && (typeof id !== 'string' || !ID.test(id))) throw new HttpError(400, 'That is not a conversation id.');
  const root = dataRoot(agent);
  const found = root ? candidates(agent, root).filter(candidate => key !== undefined ? keyOf(agent, candidate) === key : candidate.id === (agent === 'codex' ? id.toLowerCase() : id)) : [];
  if (found.length > 1) throw new HttpError(409, 'More than one conversation has this id, in different folders. Choose it from the list, which tells them apart.');
  const entry = found[0];
  if (!entry) throw new HttpError(404, 'That conversation was not found in ' + AGENTS[agent] + '\'s saved conversations. Refresh the list.');
  const opened = openFile(entry.path, root);
  if (!opened) throw new HttpError(409, 'That conversation cannot be read: it is not a plain file inside ' + AGENTS[agent] + '\'s own folder.');
  let bytes;
  try { bytes = readHead(opened, LIMITS.fileBytes); } finally { closeSync(opened.fd); }
  const cut = opened.size > bytes.length;
  const lines = [];
  const skipped = new Counter();
  for (const line of linesOf(bytes, cut)) {
    if (line.length > LIMITS.lineBytes) { skipped.add('lines that were too long'); continue; }
    lines.push(line);
  }
  const ctx = { cwd: '' };
  const made = (agent === 'claude' ? claudeItems : codexItems)(lines, ctx);
  for (const { reason, count } of made.skipped.list()) for (let i = 0; i < count; i++) skipped.add(reason);
  const scrub = (value, depth = 0) => typeof value === 'string' ? redact(value, ...keys) : depth > DEPTH + 4 ? DEEP : Array.isArray(value) ? value.map(inner => scrub(inner, depth + 1)) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, scrub(inner, depth + 1)])) : value;
  const notes = [];
  if (cut) notes.push('The file is ' + (opened.size / 1048576).toFixed(1) + ' MB. Only the first ' + (LIMITS.fileBytes / 1048576) + ' MB were read, so the latest messages are not shown.');
  if (made.cut) notes.push(made.cut + (made.cut === 1 ? ' part' : ' parts') + ' of tool input nested too deeply to show ' + (made.cut === 1 ? 'was' : 'were') + ' replaced by "' + DEEP + '".');
  if (made.items.some(item => item.text?.length >= LIMITS.text || item.output?.length >= LIMITS.output)) notes.push('Some long messages or tool outputs were cut.');
  return {
    agent, id: entry.id, key: keyOf(agent, entry), folder: entry.folder, cwd: made.cwd, items: made.items.map(scrub), notShown: skipped.total, reasons: skipped.list(), notes,
    model: made.model, cost: Number.isFinite(made.cost) && made.cost >= 0 && made.cost < 1e6 ? made.cost : null, title: scrub(made.title || titleFrom(made.items.find(item => item.type === 'user')?.text || '')),
    encodedOk: agent !== 'claude' || (!!made.cwd && claudeEncode(made.cwd) === entry.folder)
  };
}

export const agentLabel = agent => Object.hasOwn(AGENTS, agent) ? AGENTS[agent] : '';
export { samePlace };
