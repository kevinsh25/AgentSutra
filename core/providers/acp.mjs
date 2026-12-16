import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { forAcp } from '../mcp.mjs';
import { agentEnv, spawnJsonLines } from '../proc.mjs';
import { VERSION, clip, newId, relativeIn, shortPath } from '../util.mjs';

const KINDS = { read: 'read', edit: 'edit', delete: 'edit', move: 'edit', search: 'search', execute: 'bash', think: 'other', fetch: 'web', other: 'other' };
const STATUS = { pending: 'pending', in_progress: 'running', completed: 'ok', failed: 'error' };
const MODE_HINTS = {
  ask: /^(default|ask|normal|manual)$/i, 'auto-edit': /auto.?edit|accept.?edits|^code$/i,
  plan: /plan|read.?only|architect/i, full: /yolo|bypass|full.?auto|auto.?approve|danger/i
};

// How long an agent gets to answer session/cancel before its process is ended. The environment variable is for tests.
export function cancelGrace(definition) {
  const wanted = Number(definition?.cancelGraceMs ?? process.env.AGENTSUTRA_CANCEL_GRACE_MS);
  return Number.isFinite(wanted) && wanted >= 20 ? Math.min(wanted, 60000) : 5000;
}

// A client for the Agent Client Protocol: JSON-RPC over stdio, one long-lived
// process per session. Any agent that speaks ACP works without its own driver.
export function openAcp(ctx, definition) {
  const { emit, cwd } = ctx;
  let proc = null, nextId = 0, sessionId = null, ready = null, replaying = false, closing = false;
  let textId = null, thoughtId = null, segment = 0, capabilities = {}, modes = [];
  const waiting = new Map();
  const tools = new Map();
  const run = newId();              // keeps item ids unique when a session is reopened
  // Where a path really is, with links followed as far as the path exists, so a link inside the session
  // folder cannot stand for a file outside it.
  const real = path => {
    const target = resolve(path);
    try { return realpathSync.native(target); } catch { /* not there yet */ }
    const parent = dirname(target);
    return parent === target ? target : join(real(parent), basename(target));
  };
  const folder = real(ctx.session?.worktree?.path || cwd);
  const inside = path => relativeIn(folder, real(path)) !== null || relativeIn(real(cwd), real(path)) !== null;
  // The app's data folder holds the launch token, saved keys and every other session's transcript.
  // An agent reads its own session folder, which may be a worktree inside the data folder, and nothing else there.
  const ownData = path => !!ctx.home && relativeIn(real(ctx.home), real(path)) !== null && !inside(path);

  function call(method, params) {
    return new Promise((resolveCall, reject) => {
      if (!proc) return reject(new Error('The agent is not running.'));
      const id = ++nextId;
      waiting.set(id, { resolve: resolveCall, reject, method });
      proc.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  const notify = (method, params) => proc?.write({ jsonrpc: '2.0', method, params });

  function start() {
    proc = spawnJsonLines(definition.command, definition.args || [], {
      cwd, env: agentEnv(), onMessage: receive,
      onClose({ code, error, stderr }) {
        proc = null; ready = null; sessionId = null;
        const reason = error?.code === 'ENOENT' ? 'Could not start ' + definition.command + '. Is ' + definition.label + ' installed?'
          : definition.label + ' stopped' + (code != null ? ' (exit ' + code + ')' : '') + (stderr ? ': ' + stderr.split('\n').slice(-3).join(' ') : '.');
        for (const call of waiting.values()) call.reject(new Error(closing ? 'Stopped.' : reason));
        waiting.clear();
      }
    });
  }

  async function connect() {
    start();
    const init = await call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      clientInfo: { name: 'agentsutra', title: 'AgentSutra', version: VERSION }
    });
    capabilities = init?.agentCapabilities || {};
    const mcpServers = forAcp(ctx.mcpServers);
    let opened = null;
    if (ctx.session.providerSessionId && capabilities.loadSession) {
      replaying = true;
      try {
        opened = await call('session/load', { sessionId: ctx.session.providerSessionId, cwd, mcpServers });
        sessionId = ctx.session.providerSessionId;
      } catch { opened = null; }
      replaying = false;
    }
    if (!sessionId) {
      try { opened = await call('session/new', { cwd, mcpServers }); }
      catch (error) {
        if (error.code === -32000 || /auth/i.test(error.message)) {
          const methods = (init?.authMethods || []).map(m => m.name).filter(Boolean).join(', ');
          throw new Error(definition.label + ' needs you to sign in first. Run it once in a terminal to log in' + (methods ? ' (' + methods + ')' : '') + ', then try again.');
        }
        throw error;
      }
      sessionId = opened.sessionId;
      emit.providerSession(sessionId);
    }
    modes = opened?.modes?.availableModes || [];
    const models = opened?.models?.availableModels;
    if (Array.isArray(models) && models.length) emit.options({ models: models.map(m => ({ id: m.modelId || m.id, name: m.name || m.modelId || m.id })) });
    if (opened?.models?.currentModelId) emit.model(opened.models.currentModelId);
    await applyMode(ctx.session.mode);
    if (ctx.session.model) await applyModel(ctx.session.model);
  }

  async function applyMode(mode) {
    const hint = MODE_HINTS[mode];
    const match = modes.find(m => hint?.test(m.id)) || modes.find(m => hint?.test(m.name || ''));
    if (match) { try { await call('session/set_mode', { sessionId, modeId: match.id }); } catch { /* optional method */ } }
  }
  async function applyModel(model) {
    try { await call('session/set_model', { sessionId, modelId: model }); emit.model(model); } catch { /* optional method */ }
  }

  function receive(message) {
    if (message.id !== undefined && message.method === undefined) {
      const pending = waiting.get(message.id);
      if (!pending) return;
      waiting.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message || pending.method + ' failed'), { code: message.error.code, data: message.error.data }));
      else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined) return void serve(message);
    if (message.method === 'session/update' && !replaying) update(message.params?.update);
  }

  const reply = (id, result) => proc?.write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, text) => proc?.write({ jsonrpc: '2.0', id, error: { code, message: text } });

  async function serve({ id, method, params = {} }) {
    try {
      if (method === 'session/request_permission') return reply(id, await permission(params));
      if (method === 'fs/read_text_file') {
        if (!isAbsolute(params.path)) return fail(id, -32602, 'Path must be absolute.');
        if (ownData(params.path)) return fail(id, -32602, 'AgentSutra\'s own data folder is not readable by agents.');
        let content = readFileSync(params.path, 'utf8');
        if (params.line || params.limit) {
          const lines = content.split('\n'), from = Math.max(0, (params.line || 1) - 1);
          content = lines.slice(from, params.limit ? from + params.limit : undefined).join('\n');
        }
        return reply(id, { content });
      }
      if (method === 'fs/write_text_file') {
        const target = resolve(params.path);
        if (!isAbsolute(params.path) || !inside(target)) return fail(id, -32602, 'Writes are limited to the session folder.');
        // Git's own folder is not written through the app: a setting there could make the app's Git run a program.
        if (real(target).split(/[\\/]/).some(part => part.toLowerCase() === '.git')) return fail(id, -32602, 'Writes inside a .git folder or to a .git file are not allowed.');
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, params.content ?? '');
        return reply(id, null);
      }
      fail(id, -32601, 'Method not supported: ' + method);
    } catch (error) {
      fail(id, -32603, error.message);
    }
  }

  async function permission({ toolCall = {}, options = [] }) {
    // By kind, not by the order the agent lists its options: a plain Allow must never become a standing
    // permission. An agent that offers no one-time option gets its "always" option only when that was the answer.
    const pick = kinds => kinds.map(kind => options.find(option => option.kind === kind)).find(Boolean);
    const once = pick(['allow_once']), always = pick(['allow_always']);
    const selected = option => ({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
    if (toolCall.toolCallId) toolUpdate(toolCall, true);
    if (ctx.session.mode === 'full') return selected(once || always);
    const known = tools.get(toolCall.toolCallId) || {};
    const answer = await ctx.requestPermission({
      toolId: toolCall.toolCallId, toolName: toolCall.title || known.title || 'Tool', kind: KINDS[toolCall.kind] || known.kind || 'other',
      title: toolCall.title || known.title || 'The agent wants to use a tool', input: toolCall.rawInput ? clipObject(toolCall.rawInput) : undefined,
      diffs: diffsOf(toolCall.content), canAlways: !!always, ...(always && !once ? { onlyAlways: true } : {})
    });
    if (answer.cancelled) return { outcome: { outcome: 'cancelled' } };
    const chosen = answer.allow ? (answer.always && always) || once : null;
    return selected(chosen || pick(['reject_once', 'reject_always']));
  }

  function diffsOf(content) {
    if (!Array.isArray(content)) return undefined;
    const diffs = content.filter(part => part?.type === 'diff').map(part => ({
      path: shortPath(cwd, part.path), oldText: clip(part.oldText || '', 60000), newText: clip(part.newText || '', 60000)
    }));
    return diffs.length ? diffs : undefined;
  }
  function outputOf(content) {
    if (!Array.isArray(content)) return undefined;
    const text = content.filter(part => part?.type === 'content' && part.content?.type === 'text').map(part => part.content.text).join('\n');
    return text || undefined;
  }

  function toolUpdate(call, fromPermission = false) {
    const id = 'tool:' + run + ':' + call.toolCallId;
    const known = tools.get(call.toolCallId) || {};
    const next = { ...known };
    if (call.title) next.title = String(call.title).replaceAll(cwd + sep, '').replaceAll(cwd, '.');
    if (call.kind) next.kind = KINDS[call.kind] || 'other';
    tools.set(call.toolCallId, next);
    const item = { id, name: call.kind || known.name || 'tool', kind: next.kind || 'other', title: next.title || 'Tool call', sentence: true };
    if (call.status) item.status = STATUS[call.status] || 'running';
    else if (!known.seen) item.status = 'pending';
    if (call.rawInput !== undefined) item.input = clipObject(call.rawInput);
    const diffs = diffsOf(call.content), output = outputOf(call.content);
    if (diffs) item.diffs = diffs;
    if (output !== undefined) item.output = output;
    else if (call.rawOutput !== undefined && fromPermission === false) item.output = typeof call.rawOutput === 'string' ? call.rawOutput : JSON.stringify(call.rawOutput, null, 2);
    if (Array.isArray(call.locations) && call.locations[0]?.path) {
      const where = shortPath(cwd, call.locations[0].path);
      if (!item.title.includes(where)) item.detail = where;
    }
    next.seen = true;
    emit.tool(item);
  }

  function update(event) {
    if (!event) return;
    const text = event.content?.type === 'text' ? event.content.text : '';
    switch (event.sessionUpdate) {
      case 'agent_message_chunk':
        if (!text) return;
        if (thoughtId) { emit.done(thoughtId); thoughtId = null; }
        textId ??= 'm' + run + ':' + (++segment);
        return void emit.text(textId, text);
      case 'agent_thought_chunk':
        if (!text) return;
        if (textId) { emit.done(textId); textId = null; }
        thoughtId ??= 'th' + run + ':' + (++segment);
        return void emit.thinking(thoughtId, text);
      case 'tool_call': case 'tool_call_update':
        closeText();
        return toolUpdate(event);
      case 'plan':
        return void emit.plan((event.entries || []).map(entry => ({ text: entry.content, status: entry.status || 'pending' })));
      case 'current_mode_update': case 'available_commands_update': case 'user_message_chunk': default:
        return;
    }
  }
  function closeText() {
    if (textId) { emit.done(textId); textId = null; }
    if (thoughtId) { emit.done(thoughtId); thoughtId = null; }
  }

  return {
    async send(text) {
      if (!proc) ready = null;
      ready ??= connect();
      try { await ready; } catch (error) { ready = null; proc?.stop(); throw error; }
      try {
        const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
        closeText();
        if (result?.stopReason === 'refusal') throw new Error('The agent declined to continue.');
        if (result?.stopReason === 'max_tokens' || result?.stopReason === 'max_turn_requests') emit.info('The agent stopped early (' + result.stopReason.replace(/_/g, ' ') + ').');
        const usage = result?.usage || result?._meta?.usage;
        emit.usage({ inputTokens: usage?.inputTokens || usage?.input_tokens || 0, outputTokens: usage?.outputTokens || usage?.output_tokens || 0 });
      } finally { closeText(); }
    },
    interrupt() {
      if (!sessionId) return proc?.stop();
      notify('session/cancel', { sessionId });
      // Only the prompt that was waiting when the cancel went out is given the grace period. A later prompt (the message of
      // "Stop and send", or one sent right after Stop) is a new turn that must not be ended by this timer.
      const active = proc;
      const cancelled = [...waiting.entries()].filter(([, pending]) => pending.method === 'session/prompt').map(([id]) => id);
      setTimeout(() => { if (proc === active && cancelled.some(id => waiting.has(id))) proc.stop(); }, cancelGrace(definition)).unref?.();
    },
    setMode(mode) { if (sessionId) applyMode(mode); },
    setModel(model) { if (sessionId && model) applyModel(model); },
    close() { closing = true; return proc?.stop(); }
  };
}

function clipObject(value) {
  if (typeof value === 'string') return clip(value, 8000);
  if (!value || typeof value !== 'object') return value;
  const out = Array.isArray(value) ? [] : {};
  for (const [key, entry] of Object.entries(value)) out[key] = typeof entry === 'string' ? clip(entry, 8000) : entry;
  return out;
}
