import { forClaude, serverEnv } from '../mcp.mjs';
import { agentEnv, spawnJsonLines } from '../proc.mjs';
import { clip, newId, shortPath } from '../util.mjs';
import { redact } from '../secrets.mjs';
import { claudeLaunch } from './derived.mjs';

const MODES = { ask: 'default', 'auto-edit': 'acceptEdits', plan: 'plan', full: 'bypassPermissions' };

const short = shortPath;

// Turn a Claude Code tool call into the fields the transcript shows.
export function describeTool(name, input = {}, cwd = '') {
  const file = short(cwd, input.file_path || input.notebook_path || input.path);
  switch (name) {
    case 'Bash': return { kind: 'bash', title: input.command || 'Shell command', detail: input.description };
    case 'Read': return { kind: 'read', title: file };
    case 'Write': return { kind: 'edit', title: file, diffs: [{ path: file, oldText: '', newText: clip(input.content, 60000) }] };
    case 'Edit': return { kind: 'edit', title: file, diffs: [{ path: file, oldText: clip(input.old_string, 60000), newText: clip(input.new_string, 60000) }] };
    case 'MultiEdit': return { kind: 'edit', title: file, diffs: (input.edits || []).slice(0, 50).map(e => ({ path: file, oldText: clip(e.old_string, 20000), newText: clip(e.new_string, 20000) })) };
    case 'NotebookEdit': return { kind: 'edit', title: file };
    case 'Glob': case 'Grep': return { kind: 'search', title: input.pattern || name, detail: file || undefined };
    case 'WebFetch': return { kind: 'web', title: input.url || name };
    case 'WebSearch': return { kind: 'web', title: input.query || name };
    case 'Task': case 'Agent': return { kind: 'task', title: input.description || 'Subagent', detail: input.subagent_type };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      if (mcp) return { kind: 'mcp', title: mcp[1] + ' · ' + mcp[2] };
      return { kind: 'other', title: name };
    }
  }
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map(part => part?.type === 'text' ? part.text : part?.type === 'image' ? '[image]' : '').filter(Boolean).join('\n');
}

// Claude Code stays running for the whole session and reads each user turn
// from stdin. Permission prompts arrive as control requests on the same pipe.
export function openClaude(ctx, definition) {
  const { emit, cwd } = ctx;
  let proc = null, turn = null, closing = false, launched = null, secret = '';
  const streamed = new Set();          // message ids that arrived as partial events
  const blocks = new Map();            // "<message>:<index>" -> { id, type }
  const current = new Map();           // parent tool id -> message id being streamed
  const counters = new Map();
  const todo = new Set();

  // On a model connection the key, address and model come from the connection, read again
  // for every turn. The process is replaced when any of them changed, before a message is sent.
  const launching = () => definition.derived ? claudeLaunch(ctx, definition) : null;

  function start(launch) {
    launched = launch?.fingerprint ?? null;
    secret = launch?.secret || '';
    const args = [...(definition.args || []), '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-prompt-tool', 'stdio',
      '--permission-mode', MODES[ctx.session.mode] || 'default'];
    if (ctx.session.model) args.push('--model', ctx.session.model);
    if (launch) args.push(...launch.args);
    if (ctx.session.providerSessionId) args.push('--resume', ctx.session.providerSessionId);
    if (ctx.mcpServers.size) args.push('--mcp-config', JSON.stringify(forClaude(ctx.mcpServers)));
    proc = spawnJsonLines(definition.command, args, {
      cwd, env: launch ? launch.env : agentEnv(serverEnv(ctx.mcpServers)), keyPipe: launch?.keyPipe, onMessage: receive,
      onClose({ code, error, stderr }) {
        proc = null;
        const pending = turn;
        turn = null;
        clearTimeout(pending?.grace);
        if (!pending || closing) return pending?.resolve();
        const reason = error?.code === 'ENOENT' ? 'Could not start ' + definition.command + '. Is Claude Code installed?'
          : 'Claude Code stopped unexpectedly' + (code != null ? ' (exit ' + code + ')' : '') + (stderr ? ': ' + stderr.split('\n').slice(-4).join(' ') : '.');
        pending.reject(new Error(redact(reason, secret)));
      }
    });
  }

  function receive(message) {
    if (turn?.grace) { clearTimeout(turn.grace); turn.grace = null; }   // more output after a result: the message sent mid-turn is being answered
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') { emit.providerSession(message.session_id); emit.model(message.model); }
        else if (message.subtype === 'compact_boundary') emit.info('Claude Code compacted the conversation to free up context.');
        return;
      case 'stream_event': return partial(message);
      case 'assistant': return assistant(message);
      case 'user': return toolResults(message);
      case 'result': return finish(message);
      case 'control_request': return control(message);
      case 'control_cancel_request': return ctx.cancelPermission(pendingTools.get(message.request_id));
      default: return;
    }
  }

  function partial({ event, parent_tool_use_id: parent }) {
    const key = parent || '';
    if (event.type === 'message_start') { current.set(key, event.message.id); streamed.add(event.message.id); return; }
    const messageId = current.get(key);
    if (!messageId) return;
    const blockKey = messageId + ':' + event.index;
    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (block.type === 'text' || block.type === 'thinking') blocks.set(blockKey, { id: blockKey, type: block.type });
      else if (block.type === 'tool_use') {
        blocks.set(blockKey, { id: block.id, type: 'tool' });
        if (block.name !== 'TodoWrite') emit.tool({ id: block.id, name: block.name, ...describeTool(block.name, {}, cwd), parentId: parent || undefined, status: 'pending' });
        else todo.add(block.id);
      }
    } else if (event.type === 'content_block_delta') {
      const block = blocks.get(blockKey);
      if (!block) return;
      if (event.delta.type === 'text_delta' && event.delta.text) emit.text(block.id, event.delta.text, parent ? { parentId: parent } : undefined);
      else if (event.delta.type === 'thinking_delta' && event.delta.thinking) emit.thinking(block.id, event.delta.thinking, parent ? { parentId: parent } : undefined);
    } else if (event.type === 'content_block_stop') {
      const block = blocks.get(blockKey);
      if (block && block.type !== 'tool') emit.done(block.id);
      blocks.delete(blockKey);
    }
  }

  function assistant({ message, parent_tool_use_id: parent }) {
    if (!message || !Array.isArray(message.content)) return;
    const wasStreamed = streamed.has(message.id);
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        if (block.name === 'TodoWrite' && Array.isArray(block.input?.todos)) {
          todo.add(block.id);
          emit.plan(block.input.todos.map(t => ({ text: t.content || t.text || '', status: t.status || 'pending' })));
          continue;
        }
        emit.tool({ id: block.id, name: block.name, input: trimInput(block.input), ...describeTool(block.name, block.input, cwd),
          parentId: parent || undefined, status: 'running' });
      } else if (!wasStreamed && (block.type === 'text' || block.type === 'thinking')) {
        const n = (counters.get(message.id) || 0) + 1;
        counters.set(message.id, n);
        const text = block.type === 'text' ? block.text : block.thinking;
        if (!text) continue;
        const id = message.id + ':a' + n;
        if (block.type === 'text') emit.message(id, text, parent ? { parentId: parent } : undefined);
        else { emit.thinking(id, text); emit.done(id); }
      }
    }
  }

  function toolResults({ message }) {
    if (!message || !Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (block.type !== 'tool_result' || todo.has(block.tool_use_id)) continue;
      emit.tool({ id: block.tool_use_id, status: block.is_error ? 'error' : 'ok', output: resultText(block.content) });
    }
  }

  function finish(message) {
    emit.usage({
      inputTokens: (message.usage?.input_tokens || 0) + (message.usage?.cache_read_input_tokens || 0) + (message.usage?.cache_creation_input_tokens || 0),
      outputTokens: message.usage?.output_tokens || 0,
      costUsd: turnCost(message.total_cost_usd)
    });
    const pending = turn;
    if (!pending) return;
    if (message.is_error && message.subtype !== 'error_during_execution') {
      turn = null;
      pending.reject(new Error(redact(typeof message.result === 'string' && message.result ? message.result : 'Claude Code reported ' + (message.subtype || 'an error') + '.', secret)));
      return;
    }
    // A message written while the turn ran may be answered with a result of its own, or folded into this one. Wait briefly
    // for the second result when fewer have come than messages were written; if nothing follows, the turn is over.
    pending.results++;
    if (pending.results < 1 + pending.steers) {
      pending.grace = setTimeout(() => { if (turn === pending) { turn = null; pending.resolve(); } }, 2500);
      pending.grace.unref?.();
      return;
    }
    turn = null;
    pending.resolve();
  }
  // Claude Code reports a running total for the whole conversation, and a resumed
  // conversation carries its earlier total with it, so keep only the difference.
  let costSoFar = ctx.session.providerSessionId ? (ctx.session.usage?.costUsd || 0) + (ctx.session.imported?.costUsd || 0) : 0;   // an imported conversation brings the cost it had before
  function turnCost(total) {
    if (typeof total !== 'number') return 0;
    const delta = total >= costSoFar ? total - costSoFar : total;   // a lower total means the count started again
    costSoFar = total;
    return delta;
  }

  const pendingTools = new Map();     // control request id -> tool id
  async function control({ request_id: requestId, request }) {
    const reply = response => proc?.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    if (request?.subtype !== 'can_use_tool') {
      proc?.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'AgentSutra does not handle ' + request?.subtype } });
      return;
    }
    const { tool_name: name, input = {}, tool_use_id: toolId } = request;
    pendingTools.set(requestId, toolId);
    const ask = { toolId, toolName: name, ...describeTool(name, input, cwd) };
    if (name === 'AskUserQuestion' && Array.isArray(input.questions)) Object.assign(ask, { kind: 'question', title: 'Claude has a question', questions: input.questions });
    else if (name === 'ExitPlanMode') Object.assign(ask, { kind: 'plan', title: 'Plan ready for review', plan: clip(input.plan || '', 40000) });
    else ask.input = trimInput(input);
    ask.canAlways = Array.isArray(request.permission_suggestions) && request.permission_suggestions.length > 0;
    const answer = await ctx.requestPermission(ask);
    pendingTools.delete(requestId);
    if (answer.cancelled) return reply({ behavior: 'deny', message: 'The user stopped the turn.', interrupt: true });
    if (!answer.allow) return reply({ behavior: 'deny', message: answer.message || 'The user declined this action.' });
    const updatedInput = ask.kind === 'question' ? { ...input, answers: answer.answers || {} } : input;
    reply({ behavior: 'allow', updatedInput, ...(answer.always && ask.canAlways ? { updatedPermissions: request.permission_suggestions } : {}) });
  }

  const request = body => proc?.write({ type: 'control_request', request_id: newId('c_'), request: body });

  return {
    async send(text) {
      let launch;
      // The connection was removed, turned off or lost its key: the idle process still holds the old key, so it ends now.
      try { launch = launching(); } catch (error) { if (proc && !turn) { await proc.stop(); proc = null; } throw error; }
      if (proc && launch && launch.fingerprint !== launched) { await proc.stop(); proc = null; }
      if (!proc) start(launch);
      return new Promise((resolve, reject) => {
        turn = { resolve, reject, steers: 0, results: 0, grace: null };
        proc.write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: ctx.session.providerSessionId || '' });
      });
    },
    interrupt() {
      if (!proc || !turn) return;
      request({ subtype: 'interrupt' });
      // If the interrupt is not acknowledged, stop the process; the session resumes by id.
      const waiting = turn;
      setTimeout(() => { if (turn === waiting && proc) proc.stop(); }, 4000).unref?.();
    },
    // "Send now": Claude Code reads a message written to its streaming input while it works and takes it up at its next step.
    // Returns false when no turn is running, so the caller keeps the message queued. An approval that is open stays open.
    steer(text, files, { landed } = {}) {
      if (!proc || !turn || closing) return false;
      turn.steers++;
      proc.write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: ctx.session.providerSessionId || '' });
      landed?.();
      return true;
    },
    setMode(mode) { request({ subtype: 'set_permission_mode', mode: MODES[mode] || 'default' }); },
    setModel(model) { request({ subtype: 'set_model', model: model || null }); },
    close() { closing = true; return proc?.stop(); }
  };
}

function trimInput(input) {
  if (!input || typeof input !== 'object') return input;
  const out = {};
  for (const [key, value] of Object.entries(input)) out[key] = typeof value === 'string' ? clip(value, 8000) : value;
  return out;
}
