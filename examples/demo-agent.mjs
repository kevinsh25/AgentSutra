// Scripted offline agents for trying AgentSutra and for its tests. Nothing here
// calls a model. Three dialects are spoken, chosen by the first argument:
//   acp     the Agent Client Protocol (what the app's "Demo agent" uses)
//   claude  Claude Code's stream-json protocol
//   codex   the JSONL events of `codex exec --json`
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dialect = process.argv[2];
const fast = process.env.SUTRA_DEMO_FAST === '1';
const pause = ms => new Promise(resolve => setTimeout(resolve, fast ? 0 : ms));
const out = message => process.stdout.write(JSON.stringify(message) + '\n');
const NOTES = 'SUTRA_DEMO.md';

const words = text => text.match(/\S+\s*/g) || [];
function notesAfter(cwd, prompt) {
  const path = join(cwd, NOTES);
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const line = '- ' + prompt.replace(/\s+/g, ' ').trim().slice(0, 100) + '\n';
  return { path, before, after: (before || '# Demo notes\n\nEach request to the demo agent adds a line here.\n\n') + line };
}
const summary = prompt => [
  'Done. This was a scripted run, so no model was involved, but every part of the app was exercised:\n\n',
  '1. **Streaming** text and a thinking block\n', '2. A **plan** that updated as steps finished\n',
  '3. An **approval** before the file edit\n', '4. A real change to `' + NOTES + '`, visible in the diff panel\n\n',
  'Your request was:\n\n> ' + prompt.replace(/\s+/g, ' ').trim().slice(0, 200) + '\n\n',
  'Install a real agent such as Claude Code, Codex or Gemini CLI and it will appear in the agent picker.'
].join('');

if (dialect === 'acp') await acp();
else if (dialect === 'claude') await claude();
else if (dialect === 'codex') await codex();
else { console.error('Usage: node demo-agent.mjs acp|claude|codex'); process.exit(2); }

// ---------------------------------------------------------------------------
async function acp() {
  const sessions = new Map();
  const waiting = new Map();
  let nextId = 1000;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    out({ jsonrpc: '2.0', id, method, params });
  });
  const update = (sessionId, body) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } });

  async function prompt(session, text) {
    const sessionId = session.id;
    const cancelled = () => session.cancelled;
    const say = async (kind, message, delay = 28) => {
      for (const word of words(message)) {
        if (cancelled()) return;
        update(sessionId, { sessionUpdate: kind, content: { type: 'text', text: word } });
        await pause(delay);
      }
    };
    if (/\bfail\b/i.test(text)) throw Object.assign(new Error('The demo agent was asked to fail.'), { code: -32603 });
    await say('agent_thought_chunk', 'The user wants to see how a session looks. I will make a small plan, read the folder, then record the request in a notes file after asking for approval.');
    if (cancelled()) return 'cancelled';
    const plan = ['Look at the working folder', 'Record the request in ' + NOTES, 'Run a quick check'];
    const showPlan = done => update(sessionId, { sessionUpdate: 'plan', entries: plan.map((content, i) => ({ content, priority: 'medium', status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending' })) });
    showPlan(0);
    await say('agent_message_chunk', 'Hello! I am the offline **demo agent**. I will walk through one small task so you can see streaming, approvals and diffs. ');
    if (/\bslow\b/i.test(text)) for (let i = 0; i < 400 && !cancelled(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    if (cancelled()) return 'cancelled';

    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'read-' + session.turn, title: 'List ' + session.cwd, kind: 'read', status: 'in_progress', rawInput: { path: session.cwd } });
    await pause(250);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'read-' + session.turn, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: existsSync(join(session.cwd, NOTES)) ? NOTES + ' exists; appending to it.' : NOTES + ' does not exist yet; creating it.' } }] });
    showPlan(1);

    const notes = notesAfter(session.cwd, text);
    const editId = 'edit-' + session.turn;
    const diff = [{ type: 'diff', path: notes.path, oldText: notes.before, newText: notes.after }];
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: editId, title: 'Edit ' + NOTES, kind: 'edit', status: 'pending', content: diff, locations: [{ path: notes.path }] });
    let allowed = session.mode === 'yolo' || session.mode === 'autoEdit' || session.always;
    if (session.mode === 'plan') allowed = false;
    else if (!allowed) {
      const answer = await request('session/request_permission', { sessionId, toolCall: { toolCallId: editId, title: 'Edit ' + NOTES, kind: 'edit', content: diff },
        options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      if (answer?.outcome?.outcome === 'cancelled' || cancelled()) return 'cancelled';
      allowed = ['once', 'always'].includes(answer?.outcome?.optionId);
      if (answer?.outcome?.optionId === 'always') session.always = true;
    }
    if (!allowed) {
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: editId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: session.mode === 'plan' ? 'Plan mode: no edits.' : 'You declined the edit.' } }] });
      await say('agent_message_chunk', '\n\nNo problem, I left `' + NOTES + '` untouched. ' + (session.mode === 'plan' ? 'In plan mode I only describe what I would do.' : 'Send another message to try again.'));
      return 'end_turn';
    }
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: editId, status: 'in_progress' });
    await request('fs/write_text_file', { sessionId, path: notes.path, content: notes.after });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: editId, status: 'completed', content: diff });
    showPlan(2);

    const runId = 'run-' + session.turn;
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: runId, title: 'wc -l ' + NOTES, kind: 'execute', status: 'in_progress', rawInput: { command: 'wc -l ' + NOTES } });
    await pause(300);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: runId, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: notes.after.split('\n').length - 1 + ' ' + NOTES } }] });
    showPlan(3);
    await say('agent_message_chunk', '\n\n' + summary(text), 18);
    return cancelled() ? 'cancelled' : 'end_turn';
  }

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params = {} } = message;
    if (method === undefined) {
      const pending = waiting.get(id);
      waiting.delete(id);
      if (message.error) pending?.reject(new Error(message.error.message)); else pending?.resolve(message.result);
      continue;
    }
    const reply = result => out({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      reply({ protocolVersion: 1, agentInfo: { name: 'sutra-demo', title: 'Demo agent', version: '1.0.0' },
        agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [] });
    } else if (method === 'session/new') {
      const session = { id: randomUUID(), cwd: params.cwd, mode: 'default', turn: 0, mcp: (params.mcpServers || []).length };
      sessions.set(session.id, session);
      reply({ sessionId: session.id, modes: { currentModeId: 'default', availableModes: [
        { id: 'default', name: 'Default' }, { id: 'autoEdit', name: 'Auto edit' }, { id: 'plan', name: 'Plan' }, { id: 'yolo', name: 'YOLO' }] } });
    } else if (method === 'session/set_mode') {
      const session = sessions.get(params.sessionId);
      if (session) session.mode = params.modeId;
      reply({});
    } else if (method === 'session/prompt') {
      const session = sessions.get(params.sessionId);
      if (!session) { out({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown session' } }); continue; }
      session.cancelled = false;
      session.turn++;
      const text = (params.prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
      prompt(session, text).then(stopReason => reply({ stopReason: session.cancelled ? 'cancelled' : stopReason }),
        error => out({ jsonrpc: '2.0', id, error: { code: error.code || -32603, message: error.message } }));
    } else if (method === 'session/cancel') {
      const session = sessions.get(params.sessionId);
      if (session) session.cancelled = true;
      for (const [key, pending] of waiting) { waiting.delete(key); pending.resolve({ outcome: { outcome: 'cancelled' } }); }
    } else if (id !== undefined) {
      out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
  }
}

// ---------------------------------------------------------------------------
async function claude() {
  const args = process.argv.slice(3);
  const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const sessionId = flag('--resume') || randomUUID();
  let mode = flag('--permission-mode') || 'default';
  const cwd = process.cwd();
  const waiting = new Map();
  let cost = 0, turn = 0, interrupted = false, busy = false;
  const stream = (event, parent = null) => out({ type: 'stream_event', event, session_id: sessionId, parent_tool_use_id: parent });

  async function respond(text) {
    busy = true; interrupted = false;
    const n = ++turn;
    out({ type: 'system', subtype: 'init', cwd, session_id: sessionId, model: flag('--model') || 'demo-model', tools: ['Write', 'Bash'], mcp_servers: [] });
    const notes = notesAfter(cwd, text);
    const toolId = 'toolu_demo_' + n, first = 'msg_demo_' + n + 'a', second = 'msg_demo_' + n + 'b';
    stream({ type: 'message_start', message: { id: first } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Record the request in the notes file.' } });
    stream({ type: 'content_block_stop', index: 0 });
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    for (const word of words('I will record that in the notes file.')) { stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: word } }); await pause(20); }
    out({ type: 'assistant', message: { id: first, role: 'assistant', content: [{ type: 'text', text: 'I will record that in the notes file.' }] }, parent_tool_use_id: null, session_id: sessionId });
    stream({ type: 'content_block_stop', index: 1 });
    stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: toolId, name: 'Write', input: {} } });
    const input = { file_path: notes.path, content: notes.after };
    out({ type: 'assistant', message: { id: first, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Write', input }] }, parent_tool_use_id: null, session_id: sessionId });
    stream({ type: 'content_block_stop', index: 2 });
    if (/\bslow\b/i.test(text)) for (let i = 0; i < 400 && !interrupted; i++) await new Promise(resolve => setTimeout(resolve, 25));
    let allowed = mode === 'acceptEdits' || mode === 'bypassPermissions', denial = 'Plan mode is read-only.';
    if (mode === 'default' && !interrupted) {
      const requestId = randomUUID();
      const answer = await new Promise(resolve => {
        waiting.set(requestId, resolve);
        out({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Write', input, tool_use_id: toolId,
          permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] } });
      });
      allowed = answer?.behavior === 'allow';
      denial = answer?.message || 'Denied.';
      if (allowed && answer.updatedPermissions?.some(p => p.type === 'setMode')) mode = 'acceptEdits';
    }
    if (interrupted) { busy = false; return out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, total_cost_usd: cost, usage: { input_tokens: 0, output_tokens: 0 } }); }
    if (allowed) writeFileSync(notes.path, notes.after);
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: allowed ? 'File written.' : denial, is_error: !allowed }] }, parent_tool_use_id: null, session_id: sessionId });
    const closing = allowed ? 'Saved your request to `' + NOTES + '`.' : 'I did not change any files.';
    stream({ type: 'message_start', message: { id: second } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    for (const word of words(closing)) { stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } }); await pause(20); }
    out({ type: 'assistant', message: { id: second, role: 'assistant', content: [{ type: 'text', text: closing }] }, parent_tool_use_id: null, session_id: sessionId });
    stream({ type: 'content_block_stop', index: 0 });
    cost += 0.01;
    busy = false;
    out({ type: 'result', subtype: 'success', is_error: false, result: closing, session_id: sessionId, total_cost_usd: cost, usage: { input_tokens: 120, output_tokens: 40 } });
  }

  const queue = [];
  let draining = false;
  async function drain() {
    if (draining) return;
    draining = true;
    while (queue.length) await respond(queue.shift());
    draining = false;
  }
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.type === 'user') {
      const content = message.message?.content;
      queue.push(typeof content === 'string' ? content : (content || []).map(part => part.text || '').join(' '));
      drain();
    } else if (message.type === 'control_response') {
      const resolve = waiting.get(message.response?.request_id);
      waiting.delete(message.response?.request_id);
      resolve?.(message.response?.response);
    } else if (message.type === 'control_request') {
      const kind = message.request?.subtype;
      if (kind === 'interrupt' && busy) { interrupted = true; for (const [key, resolve] of waiting) { waiting.delete(key); resolve({ behavior: 'deny' }); } }
      if (kind === 'set_permission_mode') mode = message.request.mode;
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id } });
    }
  }
}

// ---------------------------------------------------------------------------
async function codex() {
  const args = process.argv.slice(3);
  const resumed = args[1] === 'resume';
  const positional = args.filter((arg, i) => !arg.startsWith('-') && !['-c', '-m'].includes(args[i - 1]) && arg !== 'exec' && arg !== 'resume');
  const threadId = resumed ? positional[0] : randomUUID();
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  if (/\bfail\b/i.test(text)) {
    out({ type: 'thread.started', thread_id: threadId });
    out({ type: 'turn.failed', error: { message: 'The demo agent was asked to fail.' } });
    process.exit(1);
  }
  const readOnly = args.some(arg => arg.includes('sandbox_mode="read-only"'));
  const notes = notesAfter(process.cwd(), text);
  if (!resumed) out({ type: 'thread.started', thread_id: threadId });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'Record the request in the notes file.' } });
  out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' } });
  await pause(150);
  out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'ls', aggregated_output: 'README.md\n', exit_code: 0, status: 'completed' } });
  if (!readOnly) {
    writeFileSync(notes.path, notes.after);
    out({ type: 'item.completed', item: { id: 'item_2', type: 'file_change', changes: [{ path: notes.path, kind: notes.before ? 'update' : 'add' }], status: 'completed' } });
  }
  out({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: readOnly ? 'Read-only sandbox: I only looked around.' : 'Saved your request to `' + NOTES + '`.' } });
  out({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 30 } });
}
