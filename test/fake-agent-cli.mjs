// Stand-ins for the `claude` and `codex` programs, used where a test needs to see how
// AgentSutra starts them: their arguments, their environment, and the requests it
// sends them. Nothing here talks to a network or needs either real tool.
//
//   node fake-agent-cli.mjs claude LOG [claude arguments]
//   node fake-agent-cli.mjs codex  LOG [no-app] [codex arguments]
//
// LOG is a file; one JSON line is appended for everything the program is asked to do.
// Codex's app-server follows the app-server protocol of Codex 0.178 (JSON-RPC lines
// without a "jsonrpc" field); `no-app` makes it behave like a Codex without one and `hang`
// makes its app-server read the handshake and never answer; `flaky` makes the first app-server start of a LOG fail. As in the real tool, an approval
// request lists accept, an exec-policy rule and cancel in availableDecisions and not "for this session", yet it honours acceptForSession.
// Like Codex it keeps a shell snapshot in its own folder (LOG.codexhome), made from the environment
// minus what -c shell_environment_policy.exclude=[...] names.
// Claude Code reads the key from the descriptor CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR names, if set.
// Claude Code options, as arguments after LOG: `turncost=N` makes every turn cost N and the result report the cumulative total of the
// conversation, kept in LOG.cost (so it survives a restart of the program, as a conversation does); `totals=A;B` makes turn n report the nth of those totals; `startcost=N` is the total a
// conversation that is resumed (--resume) already has; `renew` makes it report another session id than the one it was resumed with.
// In a message: `steerwait` keeps the turn open for 6 s (an interrupt ends it with an error_during_execution result, after 1.2 s
// when the arguments say `slowinterrupt`); `stray` follows its result with a system line; `diemidturn` ends the program during the turn.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const [, , program, logPath, ...rest] = process.argv;
const flags = new Set();
const log = entry => appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
const out = message => process.stdout.write(JSON.stringify(message) + '\n');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const SECRETISH = /ANTHROPIC|OPENAI|AGENTSUTRA|CODEX|_KEY|TOKEN|CLAUDE|SECRET|PROXY|OTEL/i;
const seenEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => SECRETISH.test(name)));

if (program === 'claude') await claude(rest);
else if (program === 'codex') await codex(rest);
else process.exit(2);

// ---- Claude Code: stream-json on stdin and stdout --------------------------------
async function claude(args) {
  const fd = process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR;
  const fdKey = fd ? readFileSync(Number(fd), 'utf8') : '';
  const key = fdKey || process.env.ANTHROPIC_API_KEY;
  log({ event: 'start', program: 'claude', argv: args, env: seenEnv(), fdKey, cwd: process.cwd() });
  const sessionId = args.includes('renew') ? 'renewed-session-id' : args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude-session-1';
  const option = name => { const found = args.find(entry => entry.startsWith(name + '=')); return found ? Number(found.slice(name.length + 1)) : null; };
  const costFile = logPath + '.cost';
  const totals = (args.find(entry => entry.startsWith('totals=')) || '').slice(7).split(';').filter(Boolean).map(Number);   // `totals=-1;0.5`: the total each turn reports
  const nextTotal = () => {
    if (totals.length) {
      const done = existsSync(logPath + '.turns') ? Number(readFileSync(logPath + '.turns', 'utf8')) : 0;
      writeFileSync(logPath + '.turns', String(done + 1));
      return totals[Math.min(done, totals.length - 1)];
    }
    const turn = option('turncost');
    if (turn === null) return 0;
    const before = existsSync(costFile) ? Number(readFileSync(costFile, 'utf8')) : args.includes('--resume') ? option('startcost') || 0 : 0;
    writeFileSync(costFile, String(before + turn));
    return before + turn;
  };
  const lines = createInterface({ input: process.stdin });
  let open = null;
  const finishOpen = () => {
    clearTimeout(open.timer);
    open = null;
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 5, output_tokens: 2 }, total_cost_usd: nextTotal() });
  };
  for await (const line of lines) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.type === 'control_request' && message.request?.subtype === 'interrupt') {
      log({ event: 'interrupt', open: !!open });
      const end = () => { if (!open) return; clearTimeout(open.timer); open = null; out({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {}, total_cost_usd: 0 }); };
      if (args.includes('slowinterrupt')) setTimeout(end, 1200); else end();
      continue;
    }
    if (message.type !== 'user') continue;
    const text = typeof message.message?.content === 'string' ? message.message.content : '';
    // AgentSutra writes one message per turn and never while a turn runs; a message that does arrive mid-turn is logged as such, so
    // that a test can see it, and answered together with the turn.
    if (open) {
      log({ event: 'message', text, midTurn: true });
      out({ type: 'assistant', message: { id: 'msg_mid_' + Date.now(), role: 'assistant', content: [{ type: 'text', text: 'Claude Code stand-in heard mid-turn: ' + text }] }, parent_tool_use_id: null });
      finishOpen();
      continue;
    }
    log({ event: 'message', text });
    if (/\bsteerwait\b/.test(text)) {
      out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'default' });
      out({ type: 'assistant', message: { id: 'msg_open_' + Date.now(), role: 'assistant', content: [{ type: 'text', text: 'Working on: ' + text }] }, parent_tool_use_id: null });
      const timer = setTimeout(() => finishOpen(), 6000);
      open = { timer };
      continue;
    }
    out({ type: 'system', subtype: 'init', session_id: sessionId, model: process.env.ANTHROPIC_MODEL || 'default' });
    if (/\bdiemidturn\b/.test(text)) { out({ type: 'assistant', message: { id: 'msg_die', role: 'assistant', content: [{ type: 'text', text: 'about to die' }] }, parent_tool_use_id: null }); process.exit(3); }
    // A service that repeats the key it rejected, to see that the app hides it.
    if (/\bleak\b/.test(text)) { out({ type: 'result', subtype: 'success', is_error: true, result: 'invalid x-api-key ' + key, usage: {} }); continue; }
    if (/\bechokey\b/.test(text)) {   // a command that printed the key, and a message that streams it in two pieces
      const stream = event => out({ type: 'stream_event', event, parent_tool_use_id: null });
      stream({ type: 'message_start', message: { id: 'msgK' } });
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'the key is ' + key.slice(0, 9) } });
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: key.slice(9) + ' ok' } });
      stream({ type: 'content_block_stop', index: 0 });
      out({ type: 'assistant', message: { id: 'msgK', role: 'assistant', content: [{ type: 'text', text: 'the key is ' + key + ' ok' }, { type: 'tool_use', id: 'toolK', name: 'Bash', input: { command: 'printenv ' + key } }] }, parent_tool_use_id: null });
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolK', content: 'ANTHROPIC_API_KEY=' + key }] } });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 5, output_tokens: 2 }, total_cost_usd: 0 });
      continue;
    }
    out({ type: 'assistant', message: { id: 'msg_' + Date.now(), role: 'assistant', content: [{ type: 'text', text: 'Claude Code stand-in heard: ' + text }] }, parent_tool_use_id: null });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 5, output_tokens: 2 }, total_cost_usd: nextTotal() });
    if (/\bstray\b/.test(text)) out({ type: 'system', subtype: 'status', status: 'idle' });
  }
  log({ event: 'exit' });   // standard input was closed: AgentSutra ended this program
}

// ---- Codex ----------------------------------------------------------------------
async function codex(args) {
  while (args[0] === 'no-app' || args[0] === 'hang' || args[0] === 'flaky') flags.add(args.shift());
  const absent = flags.has('no-app');
  if (args[0] === 'app-server' && args.includes('--help')) {
    if (absent) { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2); }
    console.log('[experimental] Run the app server or related tooling\n\nUsage: codex app-server [OPTIONS] [COMMAND]');
    process.exit(0);
  }
  if (args[0] === 'app-server') {
    if (absent) { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2); }
    if (flags.has('flaky') && !existsSync(logPath + '.tried')) { writeFileSync(logPath + '.tried', '1'); console.error('app-server failed to start'); process.exit(1); }
    log({ event: 'start', program: 'codex app-server', argv: args, env: seenEnv(), cwd: process.cwd() });
    snapshot(args);
    return appServer();
  }
  if (args[0] === 'exec') {
    const prompt = await new Promise(resolve => { let text = ''; process.stdin.on('data', chunk => { text += chunk; }); process.stdin.on('end', () => resolve(text)); });
    log({ event: 'start', program: 'codex exec', argv: args, env: seenEnv(), prompt });
    snapshot(args);
    out({ type: 'thread.started', thread_id: 'exec-thread-1' });
    out({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Codex exec stand-in heard: ' + prompt } });
    out({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } });
    return;
  }
  process.exit(2);
}

// What Codex writes under its own home: the environment its shell commands get, less the excluded names.
function snapshot(args) {
  const excluded = new Set();
  for (const arg of args) {
    const found = /^shell_environment_policy\.exclude=(\[.*\])$/.exec(arg);
    if (found) for (const name of JSON.parse(found[1])) excluded.add(name);
  }
  const home = logPath + '.codexhome';
  mkdirSync(join(home, 'shell_snapshots'), { recursive: true });
  const lines = Object.entries(process.env).filter(([name]) => !excluded.has(name)).map(([name, value]) => 'export ' + name + '=' + JSON.stringify(value));
  writeFileSync(join(home, 'shell_snapshots', 'snapshot.sh'), lines.join('\n') + '\n');
}

async function appServer() {
  const threadsFile = logPath + '.threads';
  const threads = existsSync(threadsFile) ? JSON.parse(readFileSync(threadsFile, 'utf8')) : [];
  let nextRequest = 100, turnCounter = 0, active = null;
  const answers = new Map();      // server request id -> resolve
  const send = (method, params) => out({ method, params });
  const lines = createInterface({ input: process.stdin });

  const item = (turn, id, data, done) => send(done ? 'item/completed' : 'item/started', { threadId: turn.threadId, turnId: turn.id, item: { id, ...data } });
  async function ask(method, params) {
    const id = nextRequest++;
    out({ id, method, params });
    log({ event: 'asked', method, itemId: params.itemId });
    return new Promise(resolve => answers.set(id, resolve)).then(answer => { send('serverRequest/resolved', { threadId: params.threadId, requestId: id }); return answer; });
  }

  async function runTurn(turn, text, settings) {
    const t = { ...turn, interrupted: false };
    active = t;
    send('turn/started', { threadId: t.threadId, turn: { id: t.id, status: 'inProgress', items: [] } });
    const finish = status => {
      send('thread/tokenUsage/updated', { threadId: t.threadId, turnId: t.id, tokenUsage: { total: { inputTokens: 40, outputTokens: 9, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 49 }, last: { inputTokens: 20, outputTokens: 4, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 24 } } });
      send('turn/completed', { threadId: t.threadId, turn: { id: t.id, status, items: [], error: status === 'failed' ? { message: 'The stand-in was asked to fail.' } : null } });
      active = null;
    };
    const say = async words => {
      item(t, 'm' + t.id, { type: 'agentMessage', text: '', phase: null }, false);
      for (const word of words.split(' ')) send('item/agentMessage/delta', { threadId: t.threadId, turnId: t.id, itemId: 'm' + t.id, delta: word + ' ' });
      item(t, 'm' + t.id, { type: 'agentMessage', text: words.split(' ').map(word => word + ' ').join('') }, true);
    };
    const cwd = t.cwd;
    if (/\bleak\b/.test(text)) {
      const message = 'rejected key ' + process.env.AGENTSUTRA_MODEL_KEY;
      send('error', { threadId: t.threadId, turnId: t.id, willRetry: false, error: { message } });
      send('turn/completed', { threadId: t.threadId, turn: { id: t.id, status: 'failed', items: [], error: { message } } });
      active = null;
      return;
    }
    if (/fail/.test(text)) { send('error', { threadId: t.threadId, turnId: t.id, willRetry: false, error: { message: 'The stand-in was asked to fail.' } }); return finish('failed'); }
    if (/\bwait\b/.test(text)) {
      item(t, 'slow' + t.id, { type: 'commandExecution', command: 'sleep 60', cwd, commandActions: [{ type: 'unknown', command: 'sleep 60' }], status: 'inProgress', aggregatedOutput: null }, false);
      while (!t.interrupted) await sleep(20);
      return finish('interrupted');
    }
    send('item/reasoning/summaryTextDelta', { threadId: t.threadId, turnId: t.id, itemId: 'r' + t.id, summaryIndex: 0, delta: 'Thinking it over.' });
    item(t, 'r' + t.id, { type: 'reasoning', summary: ['Thinking it over.'], content: [] }, true);
    if (/\bechokey\b/.test(text)) {   // a command that printed the key, and a message that streams it in two pieces
      const key = process.env.AGENTSUTRA_MODEL_KEY || '';
      const id = 'key' + t.id;
      item(t, id, { type: 'commandExecution', command: 'printenv', cwd, commandActions: [], status: 'inProgress', aggregatedOutput: null }, false);
      send('item/commandExecution/outputDelta', { threadId: t.threadId, turnId: t.id, itemId: id, delta: 'AGENTSUTRA_MODEL_KEY=' + key + '\n' });
      item(t, id, { type: 'commandExecution', command: 'printenv', cwd, commandActions: [], status: 'completed', exitCode: 0, aggregatedOutput: 'AGENTSUTRA_MODEL_KEY=' + key + '\n' }, true);
      item(t, 'mk' + t.id, { type: 'agentMessage', text: '', phase: null }, false);
      for (const piece of ['the key is ' + key.slice(0, 7), key.slice(7) + ' ok']) send('item/agentMessage/delta', { threadId: t.threadId, turnId: t.id, itemId: 'mk' + t.id, delta: piece });
      item(t, 'mk' + t.id, { type: 'agentMessage', text: 'the key is ' + key + ' ok' }, true);
      return finish('completed');
    }
    if (/\btwice\b/.test(text)) {   // two questions about one item, told apart by approvalId; Codex withdraws the first
      const id = 'cmd' + t.id;
      item(t, id, { type: 'commandExecution', command: 'ls', cwd, commandActions: [{ type: 'unknown', command: 'ls' }], status: 'inProgress', aggregatedOutput: null }, false);
      const params = approvalId => ({ kind: 'command', threadId: t.threadId, turnId: t.id, itemId: id, approvalId, command: 'ls', cwd, commandActions: [{ type: 'unknown', command: 'ls' }] });
      const first = ask('item/commandExecution/requestApproval', params('a1')), firstId = nextRequest - 1;
      const second = ask('item/commandExecution/requestApproval', params('a2'));
      await sleep(300);
      send('serverRequest/resolved', { threadId: t.threadId, requestId: firstId });
      const answer = await second;
      log({ event: 'decision', kind: 'second', decision: answer.decision });
      return finish('completed');
    }
    if (/\blate\b/.test(text)) {   // a question after the turn has ended
      setTimeout(async () => {
        const answer = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: t.threadId, turnId: t.id, itemId: 'late' + t.id, command: 'ls', cwd, commandActions: [{ type: 'unknown', command: 'ls' }] });
        log({ event: 'decision', kind: 'late', decision: answer.decision });
      }, 300);
      return finish('completed');
    }
    if (/\brun\b/.test(text)) {
      const id = 'cmd' + t.id;
      item(t, id, { type: 'commandExecution', command: "/bin/sh -lc 'ls'", cwd, commandActions: [{ type: 'unknown', command: 'ls' }], status: 'inProgress', aggregatedOutput: null }, false);
      if (settings.approvalPolicy !== 'never') {
        const answer = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: t.threadId, turnId: t.id, itemId: id, command: "/bin/sh -lc 'ls'", cwd,
          commandActions: [{ type: 'unknown', command: 'ls' }],
          availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['ls'] } }, 'cancel'] });   // as Codex 0.178 sends it
        log({ event: 'decision', kind: 'command', decision: answer.decision });
        if (answer.decision === 'cancel') { item(t, id, { type: 'commandExecution', command: "/bin/sh -lc 'ls'", cwd, commandActions: [], status: 'declined', aggregatedOutput: null }, true); return finish('interrupted'); }
        if (answer.decision === 'decline') { item(t, id, { type: 'commandExecution', command: "/bin/sh -lc 'ls'", cwd, commandActions: [], status: 'declined', aggregatedOutput: null }, true); await say('Understood, I will not run it.'); return finish('completed'); }
      }
      send('item/commandExecution/outputDelta', { threadId: t.threadId, turnId: t.id, itemId: id, delta: 'README.md\n' });
      item(t, id, { type: 'commandExecution', command: "/bin/sh -lc 'ls'", cwd, commandActions: [{ type: 'unknown', command: 'ls' }], status: 'completed', exitCode: 0, aggregatedOutput: 'README.md\n' }, true);
    }
    if (/\bghost\b/.test(text)) {   // an approval for a change of an item that was never announced, as from a thread that is not ours
      const answer = await ask('item/fileChange/requestApproval', { threadId: t.threadId, turnId: t.id, itemId: 'unknown-item', reason: null, grantRoot: null });
      log({ event: 'decision', kind: 'ghost', decision: answer.decision });
    }
    if (/\bpatch\b/.test(text)) {
      const id = 'patch' + t.id;
      const changes = [{ path: join(cwd, 'notes.txt'), kind: { type: 'add' }, diff: 'hello from codex\n' }, { path: join(cwd, 'README.md'), kind: { type: 'update', move_path: null }, diff: '@@ -1 +1,2 @@\n # test\n+more\n' }];
      item(t, id, { type: 'fileChange', changes: [], status: 'inProgress' }, false);   // the patch is still being written
      send('item/fileChange/patchUpdated', { threadId: t.threadId, turnId: t.id, itemId: id, changes });
      if (settings.approvalPolicy !== 'never') {
        const answer = await ask('item/fileChange/requestApproval', { threadId: t.threadId, turnId: t.id, itemId: id, reason: null, grantRoot: null });
        log({ event: 'decision', kind: 'patch', decision: answer.decision });
        if (answer.decision !== 'accept' && answer.decision !== 'acceptForSession') {
          item(t, id, { type: 'fileChange', changes, status: 'declined' }, true);
          if (answer.decision === 'cancel') return finish('interrupted');
          await say('Understood, I will not change the files.');
          return finish('completed');
        }
      }
      writeFileSync(join(cwd, 'notes.txt'), 'hello from codex\n');
      item(t, id, { type: 'fileChange', changes, status: 'completed' }, true);
    }
    await say('Codex stand-in heard: ' + text);
    finish('completed');
  }

  for await (const line of lines) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.method === undefined && message.id !== undefined) {   // an answer to something asked
      answers.get(message.id)?.(message.result || {});
      answers.delete(message.id);
      continue;
    }
    const { id, method, params = {} } = message;
    log({ event: 'request', method, params: { ...params, input: undefined, text: params.input?.[0]?.text } });
    const reply = result => out({ id, result });
    if (method === 'initialize' && flags.has('hang')) continue;
    if (method === 'initialize') reply({ userAgent: 'fake-codex/0', codexHome: process.cwd(), platformFamily: 'unix', platformOs: 'linux' });
    else if (method === 'thread/start') {
      const thread = { id: 'thread-' + (threads.length + 1), cwd: params.cwd };
      threads.push(thread);
      writeFileSync(threadsFile, JSON.stringify(threads));
      reply({ thread, model: params.model || 'default-model', modelProvider: 'agentsutra', approvalPolicy: params.approvalPolicy, sandbox: { type: 'workspaceWrite' }, cwd: params.cwd });
    } else if (method === 'thread/resume') {
      const thread = threads.find(entry => entry.id === params.threadId);
      if (!thread) out({ id, error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } });
      else reply({ thread, model: params.model || 'default-model', modelProvider: 'agentsutra', approvalPolicy: params.approvalPolicy, sandbox: { type: 'workspaceWrite' }, cwd: params.cwd });
    } else if (method === 'turn/start') {
      const turn = { id: 'turn-' + ++turnCounter, threadId: params.threadId, cwd: params.cwd };
      reply({ turn: { id: turn.id, status: 'inProgress', items: [] } });
      runTurn(turn, params.input?.[0]?.text || '', params);
    } else if (method === 'turn/interrupt') {
      reply({});
      if (active) active.interrupted = true;
    } else out({ id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
  log({ event: 'exit' });
}
