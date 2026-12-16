import { clip } from '../util.mjs';

// Sub-agents for the built-in agent: the `task` tool hands a self-contained piece of work to a fresh
// copy of the agent. The copy has its own empty history, the parent's system prompt and tools (minus
// `task`), and goes through the same permission checks as the parent. Only its final text goes back
// to the parent; its steps are kept on the transcript item, as titles and statuses.
export const LIMITS = { parallel: 3, requests: 30, perTurn: 8, result: 20000, steps: 60 };
const READ_TOOLS = new Set(['read_file', 'list_files', 'search']);
const PREFACE = 'You are a sub-agent. The agent that started you sees none of its conversation with the user in yours, and receives only your last message, so finish with a complete answer: what you found or did, with file paths and line numbers where they matter. You cannot ask the user questions or start other sub-agents.\n\nYour task:\n\n';

// The model writes the sub-agent's name, and it is shown in approval prompts: one line, no control,
// bidi or zero-width characters, at most 80 characters.
export const nameOf = text => {
  const line = String(text ?? '').split(/[\r\n\u2028\u2029]/)[0].replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim();
  return (line.length > 80 ? line.slice(0, 79) + '…' : line) || 'sub-agent';
};

const textOf = (api, message) => api === 'openai' ? (typeof message.content === 'string' ? message.content : '')
  : (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('');

// deps: emit, cancelPermission, toolbox, servers (MCP clients by name), system() and tools() (the
// parent's frozen prompt and tool list), backend() (binds again, so a connection turned off or edited
// takes effect before every request), guarded, and permitted(tool, call, described, who).
export function createSubagents(deps) {
  const { emit, toolbox, servers } = deps;
  let started = 0, active = 0;
  const waiting = new Set(), running = new Set();

  function slot(signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Stopped.'));
      if (active < LIMITS.parallel) { active++; return resolve(); }
      const entry = { enter: () => { signal.removeEventListener('abort', leave); active++; resolve(); } };
      const leave = () => { waiting.delete(entry); reject(new Error('Stopped.')); };
      signal.addEventListener('abort', leave, { once: true });
      waiting.add(entry);
    });
  }
  function release() {
    active--;
    const [next] = waiting;
    if (next) { waiting.delete(next); next.enter(); }
  }

  async function runTool(call, { tools, who, scope, signal, step, update }) {
    const uid = call.uid || call.id;
    const prefix = call.name === 'task' ? 'Sub-agents cannot start other sub-agents.' : 'Unknown tool ' + call.name + '.';
    const tool = tools.find(entry => entry.name === call.name);
    if (!tool) return { id: call.id, text: prefix, isError: true };
    const problem = call.invalid ? 'The tool input was not valid JSON.' : deps.validate(tool, call.input);
    const described = tool.kind === 'mcp' ? { title: tool.server + ' · ' + tool.tool } : problem ? { title: tool.name } : toolbox.describe(tool.name, call.input);
    step.title = clip(String(described.title || tool.name).split('\n')[0], 160);
    step.kind = tool.kind;
    update();
    const fail = text => { step.status = 'error'; return { id: call.id, text, isError: true }; };
    if (problem) return fail(problem + ' Send the call again with corrected input.');
    const toolId = scope + '/' + uid;
    // A pending question to the person is dropped when the turn is stopped.
    let onAbort;
    const answer = await new Promise(resolve => {
      onAbort = () => { deps.cancelPermission(toolId); resolve({ allow: false, cancelled: true }); };
      signal.addEventListener('abort', onAbort, { once: true });
      deps.permitted(tool, { ...call, id: toolId }, described, who).then(resolve, error => resolve({ allow: false, message: error.message }));
    }).finally(() => signal.removeEventListener('abort', onAbort));
    if (!answer.allow) return fail(answer.message || (answer.cancelled ? 'The user stopped the turn.' : 'The user declined this action.'));
    try {
      let result;
      if (tool.kind === 'mcp') {
        const client = servers.get(tool.server);
        if (!client) throw new Error('The MCP server ' + tool.server + ' is not running in this session.');
        result = await client.call(tool.tool, call.input);
      } else result = await toolbox.run(tool.name, call.input, { signal });
      step.status = result.isError ? 'error' : 'ok';
      return { id: call.id, text: result.text, isError: result.isError };
    } catch (error) {
      return fail(error.code === 'ENOENT' ? 'No such file or folder: ' + (call.input.path || '') : error.message);
    }
  }

  // `place` is what claim() said about this call; without one the call is claimed here.
  async function run(call, signal, usage, place = claim(call)) {
    const { description, prompt, tools: level = 'read' } = call.input;
    const uid = call.uid || call.id;
    const item = { id: uid, name: 'task', kind: 'task', title: nameOf(description), input: { description: clip(description, 200), prompt: clip(prompt, 4000), tools: level },
      steps: [], stepsTotal: 0, requests: 0, inputTokens: 0, outputTokens: 0 };
    let began = 0;
    const show = extra => emit.tool({ ...item, ...extra });
    const finish = (status, text) => {
      show({ status, output: text, ms: began ? Date.now() - began : 0, queued: false });
      return { text, isError: status !== 'ok' };
    };
    if (level !== 'read' && level !== 'all') return finish('error', 'The "tools" field must be "read" or "all".');
    if (place === 'limit') return finish('error', 'Limit reached: at most ' + LIMITS.perTurn + ' sub-agents can be started in one turn. Do the rest of this work yourself, or finish with what you have.');
    show({ status: 'running', queued: active >= LIMITS.parallel });
    try { await slot(signal); } catch { return finish('cancelled', 'The sub-agent was stopped before it started.'); }
    const entry = (async () => {
      // The slot is given back whatever happens from here on.
      try {
        began = Date.now();
        show({ status: 'running', queued: false });
        const list = deps.tools().filter(tool => tool.name !== 'task' && (level === 'all' || READ_TOOLS.has(tool.name)));
        const messages = [], who = nameOf(description);
        const first = deps.backend();
        messages.push(first.userMessage(PREFACE + prompt));
        for (;;) {
          if (signal.aborted) throw new Error('Stopped.');
          if (item.requests >= LIMITS.requests) return finish('error', 'The sub-agent stopped after ' + LIMITS.requests + ' model requests without finishing. Start it again with a narrower task.');
          const backend = deps.backend();
          // A request built for one API format is never sent to the other.
          if (backend.api !== first.api) throw new Error('The API format was changed in Settings while this sub-agent was working. Start the task again.');
          item.requests++;
          const reply = await deps.guarded(() => backend.turn({ system: deps.system(), tools: list, messages, signal }));
          for (const target of [item, usage]) { target.inputTokens += reply.usage.inputTokens; target.outputTokens += reply.usage.outputTokens; }
          show({});
          messages.push(reply.message);
          if (reply.stop === 'refusal') throw new Error('The model declined this request.');
          if (reply.stop === 'context') throw new Error('Its context window filled up. Sub-agents do not summarise earlier messages, so give it a smaller task.');
          if (!reply.toolCalls.length) {
            let text = textOf(backend.api, reply.message).trim() || '(The sub-agent finished without writing anything.)';
            if (text.length > LIMITS.result) text = text.slice(0, LIMITS.result) + '\n\n[Cut: ' + (text.length - LIMITS.result) + ' more characters. Ask for a shorter answer, or have it write long output to a file.]';
            return finish('ok', text + (reply.stop === 'max_tokens' ? '\n\n[The sub-agent\'s reply hit the output limit and was cut off.]' : ''));
          }
          const results = [], seen = new Set();
          for (const [index, toolCall] of reply.toolCalls.entries()) {
            if (signal.aborted) { results.push({ id: toolCall.id, text: 'Interrupted before this ran.', isError: true }); continue; }
            const step = { title: toolCall.name, kind: 'other', status: 'running' };
            const uid = seen.has(toolCall.id) ? toolCall.id + '#' + index : toolCall.id;
            seen.add(uid);
            item.steps.push(step);
            item.stepsTotal++;
            if (item.steps.length > LIMITS.steps) item.steps.shift();
            show({});
            results.push(reply.stop === 'max_tokens'
              ? (step.status = 'error', { id: toolCall.id, text: 'Your reply hit the output limit before this call was complete. Retry with a smaller input.', isError: true })
              : await runTool({ ...toolCall, uid }, { tools: list, who, scope: call.id, signal, step, update: () => show({}) }));
            show({});
          }
          messages.push(...[].concat(backend.toolResults(results)));
        }
      } catch (error) {
        if (signal.aborted) return finish('cancelled', 'The sub-agent was stopped.');
        return finish('error', 'The sub-agent failed: ' + String(error.message || error).replace(/\s+/g, ' ').slice(0, 600));
      } finally { release(); }
    })();
    running.add(entry);
    try { return await entry; } finally { running.delete(entry); }
  }

  // Takes a place against the per-turn limit, synchronously and in call order, before anything is asked of the
  // person. 'free': the call is invalid and will report that without starting anything. A place that is not
  // used (the person declined or stopped) is given back with unclaim(), since no sub-agent ran in it.
  function claim(call) {
    const tool = deps.tools().find(entry => entry.name === 'task');
    if (!tool || call.invalid || deps.validate(tool, call.input) || !['read', 'all', undefined].includes(call.input.tools)) return 'free';
    if (started >= LIMITS.perTurn) return 'limit';
    started++;
    return 'claimed';
  }

  return {
    run, claim,
    unclaim() { started = Math.max(0, started - 1); },
    reset() { started = 0; },
    // Settles when every sub-agent has ended, for close().
    idle: () => Promise.allSettled([...running]).then(() => {})
  };
}
