import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { connectMcp } from '../mcp-client.mjs';
import { DEFAULT_MODEL, anthropicAvailable, anthropicBackend } from '../sutra/anthropic.mjs';
import { openaiAvailable, openaiBackend } from '../sutra/openai.mjs';
import { TOOLS, createToolbox, validateInput } from '../sutra/tools.mjs';
import { createSubagents } from '../sutra/subagents.mjs';
import { attachmentParts } from '../attachments.mjs';
import { compactHistory, due, estimate, isContextError, windowOf } from '../sutra/compact.mjs';
import { dropImages, isRefusal, limitImages } from '../sutra/images.mjs';
import { clip, newId, writeAtomic } from '../util.mjs';
import { extraHeaders, resolveKey } from '../models.mjs';
import { createSecrets, redact } from '../secrets.mjs';

const READ_ONLY = new Set(['read_file', 'list_files', 'search']);
const EDITS = new Set(['write_file', 'edit_file']);
export const STEP_LIMIT = { steps: 200 };   // an object so a test can lower it

export function sutraStatus(settings) {
  const config = settings.sutra || {};
  if (config.api === 'openai') {
    if (!openaiAvailable(config)) return { available: false, reason: 'Set ' + (config.keyVar || 'OPENAI_API_KEY') + ', or a base URL for a local server, in Settings.' };
    if (!config.model) return { available: false, reason: 'Choose a model in Settings.' };
    return { available: true, version: config.model };
  }
  if (!anthropicAvailable(config)) return { available: false, reason: 'Run `ant auth login` or set ' + (config.keyVar || 'ANTHROPIC_API_KEY') + ', then restart.' };
  return { available: true, version: config.model || DEFAULT_MODEL };
}

function readCapped(path, max = 16000) {
  try { return clip(readFileSync(path, 'utf8').trim(), max); } catch { return ''; }
}

// Skills are folders with a SKILL.md. Only names and descriptions go into the
// prompt; the agent reads the file when a skill is relevant.
export function findSkills(dirs) {
  const skills = [];
  for (const dir of dirs) {
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const file = join(dir, name, 'SKILL.md');
      if (!existsSync(file)) continue;
      const head = readCapped(file, 2000);
      const description = /^description:\s*(.+)$/m.exec(head)?.[1]?.trim() || head.split('\n').find(l => l.trim() && !l.startsWith('---') && !l.startsWith('#') && !/^\w+:/.test(l)) || '';
      skills.push({ name: /^name:\s*(.+)$/m.exec(head)?.[1]?.trim() || name, description: description.slice(0, 300), file });
      if (skills.length >= 40) return skills;
    }
  }
  return skills;
}

function systemPrompt({ cwd, home, mode }) {
  const parts = [
    'You are Sutra, the coding agent built into AgentSutra. You work directly in the user\'s project on their machine, through the tools provided.',
    'Working folder: ' + cwd + '\nPlatform: ' + process.platform,
    'The user reads your replies in a chat transcript that renders Markdown and shows each tool call with its result, so there is no need to repeat tool output. Read the relevant code before changing it, keep changes focused on what was asked, and check your work by running the project\'s own tests or commands when they exist. When you finish, say what you did and what you could not verify. If the request is ambiguous in a way that changes what you would build, ask before doing the work.',
    'Depending on the permission mode, the user may be asked to approve file edits and shell commands. If they decline one, take that as their answer and adjust instead of retrying it.'
  ];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const text = readCapped(join(cwd, name));
    if (text) { parts.push('Project instructions from ' + name + ':\n\n' + text); break; }
  }
  const memory = readCapped(join(home, 'memory.md'), 8000);
  if (memory) parts.push('Notes you saved in earlier sessions with the remember tool:\n\n' + memory);
  const skills = findSkills([join(home, 'skills'), join(cwd, '.agentsutra', 'skills'), join(cwd, '.claude', 'skills')]);
  if (skills.length) {
    parts.push('Skills are instructions for particular kinds of task. When one fits the request, read its file before starting:\n\n' +
      skills.map(skill => '- ' + skill.name + ': ' + skill.description + ' (' + skill.file + ')').join('\n'));
  }
  parts.push('The task tool hands a self-contained piece of work to a fresh sub-agent that returns only its final answer. Use it for independent searches or sub-problems whose details you do not need in this conversation, and send several task calls in one reply to run them at once. Do not use it for a single quick lookup or for work that depends on what you are doing right now: the sub-agent sees nothing of this conversation, so its prompt must be complete.');
  if (mode === 'plan') parts.push('The session is in plan mode: explore with the read-only tools and propose a plan. Edits and commands are unavailable until the user switches mode.');
  return parts.join('\n\n');
}

// The built-in agent: a model API, a tool loop and the user's approval. A
// provider made from a model connection (see core/models.mjs) brings its own
// service, model and key; the plain "Sutra" agent uses settings.sutra.
export function openSutra(ctx, definition) {
  const { emit, cwd, home } = ctx;
  const secrets = createSecrets(home);
  let secret = '';   // the key of the request being built, for hiding it in errors
  const historyPath = join(ctx.dataDir, 'sutra-history.json');
  const toolbox = createToolbox({ cwd, home, sandbox: ctx.sandbox });
  const run = newId();
  const always = new Set();
  const servers = new Map();
  let history = null, controller = null, inbox = [], backend = null, connected = false, windowTokens = 0, requests = 0, stepNow = 0;

  function load() {
    if (history || !existsSync(historyPath)) return;
    try { history = JSON.parse(readFileSync(historyPath, 'utf8')); } catch { history = null; }
  }

  // Everything one request needs is read here, together: address, API format, key
  // style and key. A session on a connection looks the connection up again every
  // time, so an edited, turned-off or removed connection takes effect at once and a
  // key can only be sent to the address it is saved with.
  function bind() {
    let config = ctx.settings.sutra || {}, connection = null;
    if (definition?.connectionId) {
      connection = (ctx.settings.models || []).find(entry => entry.id === definition.connectionId);
      if (!connection) throw new Error('This model connection was removed, so this session cannot continue. Start a new session with another agent.');
      if (connection.enabled === false) throw new Error('This model connection is turned off under Models. Turn it on there to continue, or start a new session with another agent.');
      config = connection;
    }
    const api = config.api === 'openai' ? 'openai' : 'anthropic';
    if (connection && history && history.api !== api) {
      throw new Error('This conversation started on the ' + (history.api === 'openai' ? 'OpenAI' : 'Anthropic') + '-format API and stays on it, but the connection now uses the ' + (api === 'openai' ? 'OpenAI' : 'Anthropic') + ' format. Start a new session to use the new setting.');
    }
    // A conversation stays on the API it started with, and its prompt and tool
    // list stay frozen, so earlier turns replay exactly as the model saw them.
    // Only an empty one may switch; any other is left as it is and the turn fails.
    if (history?.messages?.length && history.api !== api) {
      const name = format => format === 'openai' ? 'OpenAI' : 'Anthropic';
      throw new Error('This conversation was started with the ' + name(history.api) + ' format. Start a new session to use the ' + name(api) + ' format, or switch the setting back.');
    }
    if (!history || history.api !== api) history = { api, system: systemPrompt({ cwd, home, mode: ctx.session.mode }), tools: null, messages: [] };
    const model = ctx.session.model || config.model;
    let options = { ...config, model };
    if (connection) {
      const { key } = resolveKey(connection, secrets);
      secret = key;
      options = { model, baseUrl: connection.baseUrl, keyVar: connection.keyVar, auth: connection.auth, headers: extraHeaders(connection), getKey: () => key };
    }
    backend = api === 'openai' ? openaiBackend(options) : anthropicBackend(options);
    windowTokens = windowOf(config, api);
  }
  const save = () => writeAtomic(historyPath, JSON.stringify(history));

  async function connect() {
    if (connected) return;
    connected = true;
    const discovered = [];
    await Promise.all([...ctx.mcpServers.values()].map(async server => {
      try {
        const client = await connectMcp(server);
        servers.set(server.name, client);
        for (const tool of client.tools) {
          discovered.push({ name: ('mcp__' + server.name + '__' + tool.name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64), kind: 'mcp',
            description: (tool.description || tool.name).slice(0, 1000), schema: tool.inputSchema || { type: 'object', properties: {} },
            server: server.name, tool: tool.name });
        }
      } catch (error) {
        emit.info('MCP server ' + server.name + ' did not start: ' + error.message);
      }
    }));
    if (!history.tools) {
      discovered.sort((a, b) => a.name.localeCompare(b.name));
      history.tools = [...TOOLS.map(({ name, kind, description, schema }) => ({ name, kind, description, schema })), ...discovered];
    }
  }

  // `who` names the sub-agent asking, if one is.
  async function permitted(tool, call, described, who) {
    const mode = ctx.session.mode;
    const outside = typeof call.input.path === 'string' && !toolbox.inside(call.input.path);
    if (READ_ONLY.has(tool.name) && !outside) return { allow: true };
    if (tool.name === 'task' && (call.input.tools !== 'all' || mode === 'plan')) return { allow: true };   // its own calls are checked one by one
    if (mode === 'plan' && !READ_ONLY.has(tool.name)) return { allow: false, message: 'Plan mode is read-only. Present your plan; the user will switch modes when they want changes made.' };
    if (tool.name === 'remember') return { allow: true };
    if (mode === 'full') return { allow: true };
    if (mode === 'auto-edit' && EDITS.has(tool.name) && !outside) return { allow: true };
    if (always.has(tool.name) && !outside) return { allow: true };
    const answer = await ctx.requestPermission({
      toolId: call.id, toolName: tool.name, kind: tool.kind, title: described.title, detail: [outside && 'Outside the working folder', who && 'Asked by sub-agent: ' + who].filter(Boolean).join('. ') || undefined, fromSubagent: who ? true : undefined,
      diffs: described.diffs, input: tool.kind === 'mcp' || tool.kind === 'task' ? call.input : undefined, canAlways: !outside
    });
    if (answer.allow && answer.always) always.add(tool.name);
    return answer;
  }

  // `call.uid` is the id of the transcript item and of the question to the person, unique in the reply;
  // the result goes back under `call.id`. `place` is what subagents.claim() said about a task call.
  async function execute(call, signal, usage, place) {
    const uid = call.uid || call.id;
    const tool = history.tools.find(entry => entry.name === call.name);
    if (!tool) return { id: call.id, text: 'Unknown tool ' + call.name + '.', isError: true };
    const problem = call.invalid ? 'The tool input was not valid JSON.' : validateInput(tool, call.input);
    const described = tool.kind === 'mcp' ? { title: tool.server + ' · ' + tool.tool } : problem ? { title: tool.name } : toolbox.describe(tool.name, call.input);
    emit.tool({ id: uid, name: tool.name, kind: tool.kind, ...described, input: tool.kind === 'mcp' ? call.input : undefined, status: 'running' });
    const fail = text => { emit.tool({ id: uid, status: 'error', output: text }); return { id: call.id, text, isError: true }; };
    if (problem) return fail(problem + ' Send the call again with corrected input.');
    const answer = place === 'limit' ? { allow: true } : await permitted(tool, { ...call, id: uid }, described);   // over the limit: refused by run(), nothing to ask
    if (!answer.allow) {
      if (place === 'claimed') subagents.unclaim();
      return fail(answer.message || (answer.cancelled ? 'The user stopped the turn.' : 'The user declined this action.'));
    }
    try {
      if (tool.name === 'task') return { id: call.id, ...await subagents.run({ ...call, uid }, signal, usage, place) };   // it ends its own transcript item
      let result;
      if (tool.kind === 'mcp') {
        const client = servers.get(tool.server);
        if (!client) throw new Error('The MCP server ' + tool.server + ' is not running in this session.');
        result = await client.call(tool.tool, call.input);
      } else result = await toolbox.run(tool.name, call.input, { signal });
      emit.tool({ id: uid, status: result.isError ? 'error' : 'ok', output: result.text });
      return { id: call.id, text: result.text, isError: result.isError };
    } catch (error) {
      return fail(error.code === 'ENOENT' ? 'No such file or folder: ' + (call.input.path || '') : error.message);
    }
  }

  const subagents = createSubagents({
    emit, toolbox, servers, guarded, permitted, validate: validateInput, cancelPermission: ctx.cancelPermission,
    system: () => history.system, tools: () => history.tools, backend: () => { bind(); return backend; }
  });

  // A service can echo the key it rejected in its error message. That message
  // is shown in the transcript, so the key is removed before it leaves here.
  async function guarded(turn) {
    try { return await turn(); } catch (error) {
      const hidden = redact(error.message, secret);
      if (hidden !== error.message) throw new Error(hidden);
      throw error;
    }
  }

  // A call that is not run: the turn was stopped, or the reply was cut off at the output limit (its input may be truncated).
  function skipped(call, stop, signal) {
    if (signal.aborted) return { id: call.id, text: 'Interrupted before this ran.', isError: true };
    if (stop !== 'max_tokens') return null;
    emit.tool({ id: call.uid, status: 'error', output: 'Cut off at the output limit.' });
    return { id: call.id, text: 'Your reply hit the output limit before this call was complete. Retry with a smaller input.', isError: true };
  }

  // If a turn was cut off after the model asked for tools, answer those calls
  // so the saved conversation is still valid for the next request.
  function repair() {
    const last = history.messages.at(-1);
    const open = backend.pendingToolCalls(last);
    if (open.length) history.messages.push(...[].concat(backend.toolResults(open.map(id => ({ id, text: 'Interrupted before this ran.', isError: true })))));
  }

  // ---- keeping a long conversation inside the context window ---------------------
  // How full the next request will be: what the last one measured plus what has been added since.
  function fullness() {
    const last = history.size;
    return last?.input ? last.input + last.output + estimate(history.messages.slice(last.count + 1)) : estimate([history.system, history.tools, history.messages]);
  }

  // See compactHistory: a failure leaves the history as it was, a pass that frees little is dropped.
  async function compact(signal, usage) {
    const done = await compactHistory({ history, backend, window: windowTokens, signal, usage, guarded, emit, full: fullness() });
    save();
    return done;
  }

  // Messages the person sent with "Send now" while the turn runs. They are added to the conversation at a step boundary,
  // after a model reply or the results of its tools and before the next request, so no call in flight is cut off.
  function takeInbox() {
    if (!inbox.length) return false;
    for (const entry of inbox.splice(0)) {
      const last = history.messages.at(-1);
      // The same code a message sent in the ordinary way goes through, so its files are carried too.
      const made = backend.userMessage(entry.text, entry.files?.length ? attachmentParts(ctx.dataDir, entry.files) : []);
      // After tool results the Anthropic format already has a user message: the content joins it, so roles still alternate.
      if (history.api === 'anthropic' && last?.role === 'user' && Array.isArray(last.content)) last.content.push(...(Array.isArray(made.content) ? made.content : [{ type: 'text', text: made.content }]));
      else history.messages.push(made);
      entry.landed?.();
    }
    save();
    return true;
  }

  return {
    async send(text, attachments = []) {
      load();
      bind();
      emit.model(backend.model);
      await connect();
      repair();
      controller = new AbortController();
      inbox = [];
      const { signal } = controller;
      subagents.reset();
      history.messages.push(backend.userMessage(text, attachments.length ? attachmentParts(ctx.dataDir, attachments) : []));
      save();
      const usage = { inputTokens: 0, outputTokens: 0 };
      try {
        for (let step = 0; step < STEP_LIMIT.steps; step++) {
          stepNow = step;
          if (step) bind();
          // A request that was already nearly full is not sent as it is: the older part is summarised first.
          if (due(history, windowTokens, fullness())) { await compact(signal, usage); bind(); }
          let result, shrunk = false;
          for (;;) {
            const prefix = run + ':' + (++requests) + ':';
            const open = new Set(), started = [];
            let reply = null, failure = null;
            try {
              reply = await guarded(() => backend.turn({
                system: history.system, tools: history.tools, messages: limitImages(history.messages), signal,
                onText: (index, delta) => { open.add(prefix + index); emit.text(prefix + index, delta); },
                onThinking: (index, delta) => { open.add(prefix + 't' + index); emit.thinking(prefix + 't' + index, delta); },
                onToolStart: (id, name) => {
                  started.push(id);
                  const tool = history.tools.find(entry => entry.name === name);
                  emit.tool({ id, name, kind: tool?.kind || 'other', title: tool?.kind === 'mcp' ? tool.server + ' · ' + tool.tool : name, status: 'pending' });
                }
              }));
            } catch (error) { failure = error; }
            for (const id of open) emit.done(id);
            // The service says the conversation is too big: summarise once and send the request again.
            if (failure ? isContextError(failure) : reply.stop === 'context') {
              if (!shrunk && !signal.aborted && await compact(signal, usage)) {
                // The reply that was cut off stays out of the saved history, so it leaves the transcript too.
                for (const id of open) emit.done(id, '');
                for (const id of started) emit.tool({ id, status: 'cancelled' });
                shrunk = true; bind(); continue;
              }
              if (failure) throw failure;
            }
            if (failure) throw failure;
            result = reply;
            break;
          }
          usage.inputTokens += result.usage.inputTokens;
          usage.outputTokens += result.usage.outputTokens;
          if (result.servedBy && result.servedBy !== backend.model) emit.model(result.servedBy);
          history.size = { input: result.usage.inputTokens, output: result.usage.outputTokens, count: history.messages.length };
          history.messages.push(result.message);
          save();
          if (result.stop === 'refusal') throw new Error('The model declined this request.');
          if (result.stop === 'context') throw new Error('The conversation no longer fits in the model\'s context window. Start a new session to continue.');
          if (!result.toolCalls.length) {
            if (result.stop === 'max_tokens') emit.info('The reply hit the output limit and was cut off.');
            if (!signal.aborted && step < STEP_LIMIT.steps - 1 && takeInbox()) continue;   // a message arrived while this reply was being written: the turn goes on with it
            break;
          }
          // Within one reply the main agent's own calls run first, one at a time, and then the sub-agents start
          // together, so an edit and a sub-agent never work in the folder at the same moment. Results go back in call order.
          const results = new Array(result.toolCalls.length), seen = new Set(), started = [];
          const calls = result.toolCalls.map((call, index) => {
            const uid = seen.has(call.id) ? call.id + '#' + index : call.id;   // two calls with one id stay two items
            seen.add(uid);
            return { ...call, uid };
          });
          try {
            for (const [index, call] of calls.entries()) {
              if (call.name === 'task') continue;
              results[index] = skipped(call, result.stop, signal) || await execute(call, signal, usage);
            }
            for (const [index, call] of calls.entries()) {
              if (call.name !== 'task') continue;
              results[index] = skipped(call, result.stop, signal);
              if (results[index]) continue;
              const task = execute(call, signal, usage, subagents.claim(call)).catch(error => ({ id: call.id, text: error.message, isError: true }));
              started.push(task);
              results[index] = task;
            }
            results.splice(0, results.length, ...await Promise.all(results));
          } catch (error) {
            // Nothing is left running with no way to stop it.
            controller.abort(new Error('Stopped.'));
            await Promise.allSettled(started);
            throw error;
          }
          history.messages.push(...[].concat(backend.toolResults(results)));
          save();
          if (signal.aborted) break;
          if (step < STEP_LIMIT.steps - 1) takeInbox();   // at the last allowed step nothing would answer it: it stays queued for the next turn
          if (step === STEP_LIMIT.steps - 1) emit.info('Paused after ' + STEP_LIMIT.steps + ' steps. Send a message to continue.');
        }
      } catch (error) {
        // A service that refuses the picture would refuse every later message too, so the picture is taken out.
        const removed = !signal.aborted && isRefusal(error) && !isContextError(error) ? dropImages(history.api, history.messages) : 0;
        if (removed) {
          save();
          emit.info('The model service refused the request, so ' + (removed === 1 ? 'the image' : removed + ' images') + ' attached to your last message ' + (removed === 1 ? 'was' : 'were') + ' removed from the conversation. Text files stay. Send the message again without ' + (removed === 1 ? 'it' : 'them') + ', or with a smaller one, or choose a model that reads images.');
        }
        throw error;
      } finally {
        emit.usage(usage);
        controller = null;
      }
    },
    // "Send now": returns false when no turn is running (the message then stays queued).
    steer(text, files, { landed } = {}) {
      if (!controller || controller.signal.aborted || stepNow >= STEP_LIMIT.steps - 1) return false;
      inbox.push({ text, files, landed });
      return true;
    },
    interrupt() { controller?.abort(new Error('Stopped.')); toolbox.stop(); },
    setMode() { /* the mode is read from the session on every tool call */ },
    close() {
      controller?.abort(new Error('Stopped.'));
      return Promise.all([toolbox.stop(), subagents.idle(), ...[...servers.values()].map(client => client.close())]);
    }
  };
}
