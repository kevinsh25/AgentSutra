import { forCodex, serverEnv } from '../mcp.mjs';
import { agentEnv, spawnJsonLines } from '../proc.mjs';
import { redact } from '../secrets.mjs';
import { VERSION, clip, newId, relativeIn, shortPath } from '../util.mjs';
import { codexLaunch } from './derived.mjs';

// Codex's app-server speaks JSON-RPC over stdio (one JSON object per line, without
// a "jsonrpc" field). One process serves the whole session: threads are started or
// resumed by id, each turn streams items, and Codex asks the client for a decision
// before it runs a command or changes a file. The four permission modes become
// Codex's approval policy and sandbox. Both are sent with every turn, so a mode
// changed in the middle of a session applies to the next turn.
const POLICY = {
  ask: { approval: 'untrusted', sandbox: 'workspace-write', policy: { type: 'workspaceWrite' } },
  'auto-edit': { approval: 'on-request', sandbox: 'workspace-write', policy: { type: 'workspaceWrite' } },
  plan: { approval: 'never', sandbox: 'read-only', policy: { type: 'readOnly' } },
  full: { approval: 'never', sandbox: 'danger-full-access', policy: { type: 'dangerFullAccess' } }
};

const unsupported = message => Object.assign(new Error(message), { unsupported: true });
const stopped = () => Object.assign(new Error('Stopped.'), { stopped: true });

// How long the handshake (start, initialize, thread) may take before the app-server counts as unusable. Tests shorten it.
export const timing = { handshakeMs: 30000 };

// A patch item carries each change as a unified diff (or, for an added or deleted file, the whole text).
export function changeDiffs(changes, cwd = '') {
  return (changes || []).slice(0, 50).map(change => {
    const kind = typeof change.kind === 'string' ? change.kind : change.kind?.type;
    const path = shortPath(cwd, change.path);
    const diff = String(change.diff ?? '');
    if (kind === 'add') return { path, oldText: '', newText: clip(diff, 60000) };
    if (kind === 'delete') return { path, oldText: clip(diff, 60000), newText: '' };
    const before = [], after = [];
    let first = true;
    for (const line of diff.split('\n')) {
      if (line.startsWith('@@')) { if (!first) { before.push(''); after.push(''); } first = false; continue; }
      if (line.startsWith('\\')) continue;
      if (line.startsWith('-')) before.push(line.slice(1));
      else if (line.startsWith('+')) after.push(line.slice(1));
      else if (line.startsWith(' ')) { before.push(line.slice(1)); after.push(line.slice(1)); }
    }
    return { path, oldText: clip(before.join('\n'), 60000), newText: clip(after.join('\n'), 60000) };
  });
}

export function openCodexAppServer(ctx, definition) {
  const { emit, cwd } = ctx;
  let proc = null, nextId = 0, ready = null, threadId = null, turn = null, closing = false, launched = null, secret = '', model = '';
  let connecting = false, aborted = false;   // the handshake is under way / Stop or close arrived during it
  const waiting = new Map();
  const items = new Map();          // item id -> the item as last reported
  const streamed = new Set();       // items whose text arrived as deltas
  const output = new Map();         // command item id -> output so far
  const emitted = new Map();        // command item id -> when its output was last shown
  const requests = new Map();       // JSON-RPC request id -> tool id, for requests Codex withdraws itself
  const run = newId();              // keeps item ids unique when a session is reopened
  const key = id => run + ':' + id;

  const call = (method, params) => new Promise((resolve, reject) => {
    if (!proc) return reject(new Error('Codex is not running.'));
    const id = ++nextId;
    waiting.set(id, { resolve, reject, method });
    proc.write({ id, method, params });
  });
  const notify = (method, params) => proc?.write(params === undefined ? { method } : { method, params });

  function start(launch) {
    launched = launch?.fingerprint ?? null;
    secret = launch?.secret || '';
    const args = [...(definition.args || []), 'app-server', ...(launch?.args || []), ...forCodex(ctx.mcpServers)];
    proc = spawnJsonLines(definition.command, args, {
      cwd, env: launch ? launch.env : agentEnv(serverEnv(ctx.mcpServers)), onMessage: receive,
      onClose({ code, error, stderr }) {
        proc = null; ready = null; threadId = null;
        const detail = stderr.split('\n').filter(line => line.trim()).slice(-3).join(' ');
        const reason = error?.code === 'ENOENT' ? 'Could not start ' + definition.command + '. Is Codex installed?'
          : 'Codex stopped unexpectedly' + (code != null ? ' (exit ' + code + ')' : '') + (detail ? ': ' + detail : '.');
        for (const entry of waiting.values()) entry.reject(closing || aborted ? stopped() : connecting && error?.code !== 'ENOENT' ? unsupported(reason) : new Error(reason));
        waiting.clear();
        const pending = turn;
        turn = null;
        if (!pending || closing || aborted) return pending?.resolve();
        pending.reject(new Error(redact(reason, secret)));
      }
    });
  }

  async function connect() {
    try {
      await call('initialize', { clientInfo: { name: 'agentsutra', title: 'AgentSutra', version: VERSION }, capabilities: { experimentalApi: false } });
    } catch (error) {
      // Closing or stopping the session rejects the handshake. That says nothing about the app-server.
      throw error.unsupported || error.stopped ? error : unsupported(error.message);
    }
    notify('initialized');
    const settings = threadSettings();
    let opened = null;
    const earlier = threadId || ctx.session.providerSessionId;
    if (earlier) {
      try { opened = await call('thread/resume', { threadId: earlier, ...settings }); }
      catch (error) {
        if (error.code === -32601) throw unsupported(error.message);
        if (error.code === undefined) throw error;   // the process went away, not a refusal of this thread
        emit.info('Codex could not reopen the earlier thread (' + error.message + '), so this turn starts a new one without the earlier context.');
      }
    }
    if (!opened) {
      try { opened = await call('thread/start', settings); }
      catch (error) { throw error.code === -32601 || error.code === -32600 ? unsupported(error.message) : error; }
    }
    threadId = opened?.thread?.id;
    if (!threadId) throw unsupported('Codex did not return a thread.');
    emit.providerSession(threadId);
    if (opened.model) emit.model(opened.model);
  }

  function threadSettings() {
    const policy = POLICY[ctx.session.mode] || POLICY.ask;
    return { cwd, approvalPolicy: policy.approval, sandbox: policy.sandbox, approvalsReviewer: 'user', ...(model ? { model } : {}) };
  }

  // ---- messages from Codex ----------------------------------------------------
  function receive(message) {
    if (message.method === undefined) {
      const pending = waiting.get(message.id);
      if (!pending) return;
      waiting.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message || pending.method + ' failed'), { code: message.error.code }));
      else pending.resolve(message.result);
    } else if (message.id !== undefined) serve(message);
    else notification(message.method, message.params || {});
  }

  function notification(method, params) {
    // Another thread, for example a sub-agent's: its items are remembered, so an approval from it can show the change, and nothing else is shown.
    if (params.threadId && threadId && params.threadId !== threadId) {
      if (method === 'item/started' || method === 'item/completed') known(params.item);
      else if (method === 'item/fileChange/patchUpdated') patched(params);
      else if (method === 'serverRequest/resolved') withdrawn(params);
      return;
    }
    switch (method) {
      case 'turn/started':
        if (turn) { turn.id = params.turn?.id; if (turn.stop) askStop(); }
        return;
      case 'item/started': return item(params.item, false);
      case 'item/completed': return item(params.item, true);
      case 'item/agentMessage/delta':
        if (!params.delta) return;
        streamed.add(params.itemId);
        return emit.text(key(params.itemId), params.delta);
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (!params.delta) return;
        streamed.add(params.itemId);
        return emit.thinking(key(params.itemId), params.delta);
      case 'item/reasoning/summaryPartAdded':
        if (streamed.has(params.itemId)) emit.thinking(key(params.itemId), '\n\n');
        return;
      case 'item/commandExecution/outputDelta': {
        if (!params.delta) return;
        const text = (output.get(params.itemId) || '') + params.delta;
        output.set(params.itemId, text);
        const at = Date.now();
        if (at - (emitted.get(params.itemId) || 0) > 250) { emitted.set(params.itemId, at); emit.tool({ id: key(params.itemId), output: text }); }
        return;
      }
      case 'turn/plan/updated':
        return emit.plan((params.plan || []).map(entry => ({ text: entry.step, status: entry.status === 'inProgress' ? 'in_progress' : entry.status || 'pending' })));
      case 'thread/tokenUsage/updated':
        if (turn && params.tokenUsage?.last) { turn.input += params.tokenUsage.last.inputTokens || 0; turn.output += params.tokenUsage.last.outputTokens || 0; }
        return;
      case 'error':
        if (turn && params.error && !params.willRetry) turn.failure = params.error.message || 'Codex reported an error.';
        return;
      case 'turn/completed': return finish(params.turn || {});
      case 'serverRequest/resolved': return withdrawn(params);
      case 'item/fileChange/patchUpdated': return patched(params);
      default: return;
    }
  }

  // Codex withdrew one question itself, for example because the turn ended. Only that question is withdrawn:
  // several can wait on one item, and they differ by request.
  function withdrawn(params) {
    const tool = requests.get(params.requestId);
    if (tool) { requests.delete(params.requestId); ctx.cancelPermission(tool, params.requestId); }
  }
  const known = data => { if (data && typeof data === 'object' && data.id) items.set(data.id, data); };
  // The patch grows while Codex streams it. The item as started may hold none of it, or part.
  function patched(params) {
    const earlier = items.get(params.itemId) || { id: params.itemId, type: 'fileChange', status: 'inProgress' };
    items.set(params.itemId, { ...earlier, changes: params.changes || [] });
    if (!params.threadId || params.threadId === threadId) item(items.get(params.itemId), false);
  }

  function title(data) {
    return data.commandActions?.length === 1 && data.commandActions[0].command ? data.commandActions[0].command : data.command || 'Shell command';
  }

  function item(data, done) {
    if (!data || typeof data !== 'object' || !data.id) return;
    items.set(data.id, data);
    const id = key(data.id);
    switch (data.type) {
      case 'agentMessage':
        if (!done) return;
        if (streamed.has(data.id)) emit.done(id, data.text);
        else if (data.text) emit.message(id, data.text);
        return;
      case 'reasoning': {
        if (!done) return;
        if (streamed.has(data.id)) return emit.done(id);
        const text = [...(data.summary || []), ...(data.content || [])].join('\n\n');
        if (text) { emit.thinking(id, text); emit.done(id); }
        return;
      }
      case 'commandExecution': {
        const text = data.aggregatedOutput ?? output.get(data.id) ?? '';
        if (!done) return emit.tool({ id, name: 'shell', kind: 'bash', title: title(data), status: 'running' });
        output.delete(data.id); emitted.delete(data.id);
        const failed = data.status === 'failed' || data.status === 'declined' || (typeof data.exitCode === 'number' && data.exitCode !== 0);
        return emit.tool({ id, name: 'shell', kind: 'bash', title: title(data), status: failed ? 'error' : 'ok',
          output: data.status === 'declined' && !text ? 'Not run: the request was declined.' : text });
      }
      case 'fileChange': {
        const diffs = changeDiffs(data.changes, cwd);
        const kinds = (data.changes || []).map(change => typeof change.kind === 'string' ? change.kind : change.kind?.type);
        return emit.tool({ id, name: 'apply_patch', kind: 'edit', title: diffs.map(diff => diff.path).join(', ') || 'File changes', diffs,
          files: (data.changes || []).map((change, index) => ({ path: shortPath(cwd, change.path), change: kinds[index] })),
          status: !done ? 'running' : data.status === 'completed' ? 'ok' : 'error',
          ...(done && data.status === 'declined' ? { output: 'Not applied: the request was declined.' } : {}) });
      }
      case 'mcpToolCall':
        return emit.tool({ id, name: data.tool, kind: 'mcp', title: (data.server || 'mcp') + ' · ' + (data.tool || 'tool'), input: data.arguments,
          status: !done ? 'running' : data.error || data.status === 'failed' ? 'error' : 'ok',
          output: done ? data.error?.message || (data.result ? JSON.stringify(data.result.structuredContent ?? data.result.structured_content ?? data.result.content ?? data.result) : '') : undefined });
      case 'webSearch':
        return emit.tool({ id, name: 'web_search', kind: 'web', title: data.query || 'Web search', status: done ? 'ok' : 'running' });
      default: return;
    }
  }

  function finish(done) {
    const pending = turn;
    if (!pending || (pending.id && done.id && pending.id !== done.id)) return;
    turn = null;
    emit.usage({ inputTokens: pending.input, outputTokens: pending.output });
    if (done.status === 'failed') pending.reject(new Error(redact(done.error?.message || pending.failure || 'The turn failed.', secret)));
    else pending.resolve();
  }

  // ---- questions from Codex -----------------------------------------------------
  async function serve({ id, method, params = {} }) { 
    const reply = result => proc?.write({ id, result });
    const fail = (code, text) => proc?.write({ id, error: { code, message: text } });
    try {
      switch (method) {
        case 'item/commandExecution/requestApproval': return reply({ decision: await commandApproval(id, params) });
        case 'item/fileChange/requestApproval': return reply({ decision: await changeApproval(id, params) });
        case 'item/permissions/requestApproval': {
          const answer = await ask(id, params, { toolId: key(params.itemId), toolName: 'permissions', kind: 'other', title: 'Extra permissions', detail: params.reason || undefined, canAlways: false });
          return reply(answer.allow ? { permissions: params.permissions, scope: 'turn' } : { permissions: {} });
        }
        case 'mcpServer/elicitation/request': return reply({ action: 'decline' });
        default: return fail(-32601, 'AgentSutra does not handle ' + method);
      }
    } catch (error) {
      fail(-32603, error.message);
    }
  }

  async function ask(requestId, params, request) {
    requests.set(requestId, request.toolId);
    try { return await ctx.requestPermission(request, requestId); } finally { requests.delete(requestId); }
  }
  const decision = (answer, always) => answer.cancelled ? 'cancel' : !answer.allow ? 'decline' : answer.always && always ? 'acceptForSession' : 'accept';

  async function commandApproval(requestId, params) {
    const known = items.get(params.itemId);
    // Codex 0.178 lists accept, an exec-policy rule and cancel in availableDecisions, and no "for this session",
    // yet it honours acceptForSession (checked: the same command is not asked about again). So the list is not used.
    const sessionWide = true;
    const text = params.commandActions?.length === 1 && params.commandActions[0].command ? params.commandActions[0].command : params.command || (known && title(known)) || 'Shell command';
    const detail = [params.kind === 'writeStdin' ? 'Sends input to a running command.' : '', params.reason, params.networkApprovalContext ? 'Needs network access.' : '',
      params.cwd && relativeIn(cwd, params.cwd) !== '' ? 'In ' + shortPath(cwd, params.cwd) : ''].filter(Boolean).join(' ');
    const answer = await ask(requestId, params, { toolId: key(params.itemId), toolName: 'shell', kind: 'bash', title: text, detail: detail || undefined, canAlways: sessionWide });
    return decision(answer, sessionWide);
  }

  async function changeApproval(requestId, params) {
    const known = items.get(params.itemId);
    const diffs = changeDiffs(known?.changes, cwd);
    const detail = [diffs.length ? '' : 'The change is not available to show.', params.reason, params.grantRoot ? 'Asks for write access to ' + shortPath(cwd, params.grantRoot) : ''].filter(Boolean).join(' ');
    const answer = await ask(requestId, params, { toolId: key(params.itemId), toolName: 'apply_patch', kind: 'edit', title: diffs.map(diff => diff.path).join(', ') || 'File changes',
      detail: detail || undefined, ...(diffs.length ? { diffs } : {}), canAlways: true });
    return decision(answer, true);
  }

  function askStop() {
    if (!turn?.id || !threadId) return;
    call('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {});
  }

  return {
    async send(text) {
      aborted = false;
      let launch = null;
      // The connection was removed, turned off or lost its key: the idle process still holds the old key, so it ends now.
      try { launch = definition.derived ? codexLaunch(ctx, definition) : null; } catch (error) { if (proc && !turn) { await proc.stop(); proc = null; } throw error; }
      if (proc && launch && launch.fingerprint !== launched) { await proc.stop(); proc = null; }
      model = launch ? launch.model : ctx.session.model || '';
      if (!proc) { start(launch); ready = connect(); ready.catch(() => {}); }
      // A process that never answers must not leave the session "running" for good.
      let timer;
      const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(unsupported('Codex did not answer within ' + +(timing.handshakeMs / 1000).toFixed(1) + ' seconds.')), timing.handshakeMs); });
      connecting = true;
      try { await Promise.race([ready, late]); } catch (error) {
        ready = null;
        const old = proc;
        proc = null;
        await old?.stop();
        if (closing || aborted || error.stopped) return;   // Stop or close ended it: not a failure, and nothing else is started
        throw error;
      } finally { clearTimeout(timer); connecting = false; }
      if (aborted || closing) return;
      const policy = POLICY[ctx.session.mode] || POLICY.ask;
      return new Promise((resolve, reject) => {
        const current = turn = { resolve, reject, id: null, stop: false, input: 0, output: 0, failure: null };
        call('turn/start', {
          threadId, input: [{ type: 'text', text, text_elements: [] }], cwd, approvalPolicy: policy.approval, sandboxPolicy: policy.policy,
          approvalsReviewer: 'user', ...(model ? { model } : {})
        }).then(result => {
          current.id ||= result?.turn?.id;
          if (current.stop) askStop();
        }, error => { if (turn === current) { turn = null; reject(error); } });
      });
    },
    interrupt() {
      // During the handshake there is no turn to interrupt: end the process, and the turn ends as stopped.
      if (connecting && !turn) { aborted = true; proc?.stop(); return; }
      if (!proc || !turn) return;
      turn.stop = true;
      askStop();
      // If Codex does not end the turn, stop the process; the thread resumes by id.
      const waitingTurn = turn;
      setTimeout(() => { if (turn === waitingTurn && proc) proc.stop(); }, 4000).unref?.();
    },
    setMode() { /* read from the session at the start of each turn */ },
    setModel() { /* read from the session when the process starts */ },
    close() { closing = true; return proc?.stop(); }
  };
}
