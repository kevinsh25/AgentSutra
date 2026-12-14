// The built-in agent, run against small local stand-ins for the model APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { git, idle, startApp, tempRepo, texts, waiting } from './helpers.mjs';

// A model API double: each request is recorded and answered by the next script entry.
async function mockApi(t, script) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ path: request.url, headers: request.headers, body });
      const step = script[requests.length - 1];
      if (!step) { response.writeHead(500); return response.end('{"error":{"message":"script exhausted"}}'); }
      if (step.status) {
        response.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers || {}) });
        return response.end(JSON.stringify({ error: { message: step.message || 'failed' } }));
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of step.events) response.write((event.type ? 'event: ' + event.type + '\n' : '') + 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n');
      response.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: 'http://127.0.0.1:' + server.address().port, requests };
}

// Build one Anthropic streaming reply from a list of content blocks.
function claudeReply(blocks, stop = 'end_turn') {
  const events = [{ type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 1 } } }];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      for (const part of block.text.match(/.{1,12}/gs)) events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } });
    } else if (block.type === 'thinking') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      const json = block.raw ?? JSON.stringify(block.input);
      for (const part of json.match(/.{1,9}/gs) || []) events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: part } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 50 } }, { type: 'message_stop' });
  return { events };
}

async function sutraApp(t, sutra) {
  const repo = tempRepo(t);
  const kit = await startApp(t);
  process.env.SUTRA_TEST_KEY = 'test-key';
  t.after(() => { delete process.env.SUTRA_TEST_KEY; });
  await kit.call('PUT', 'settings', { sutra: { keyVar: 'SUTRA_TEST_KEY', ...sutra } });
  const provider = (await kit.call('GET', 'state')).providers.find(entry => entry.id === 'sutra');
  assert.equal(provider.available, true, provider.reason);
  const project = await kit.call('POST', 'projects', { path: repo });
  const begin = (prompt, extra = {}) => kit.start(project.id, prompt, { agents: [{ provider: 'sutra' }], ...extra }).then(list => list[0]);
  return { ...kit, repo, begin };
}

test('Sutra on the Claude API: thinking, tools, approval, and an exact replay of history', async t => {
  const api = await mockApi(t, [
    claudeReply([
      { type: 'thinking', thinking: 'I should read the readme first.', signature: 'sig-abc' },
      { type: 'text', text: 'Let me look at the project.' },
      { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'README.md' } }
    ], 'tool_use'),
    claudeReply([{ type: 'tool_use', id: 'toolu_2', name: 'write_file', input: { path: 'notes/todo.md', content: '- ship it\n' } }], 'tool_use'),
    claudeReply([{ type: 'tool_use', id: 'toolu_3', name: 'bash', raw: '{"command": "echo hi' }], 'tool_use'),
    claudeReply([{ type: 'text', text: 'Done. I added **notes/todo.md**.' }])
  ]);
  const { begin, until, pending, decide, home, repo } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  writeFileSync(join(home, 'memory.md'), '- The user prefers tabs.\n');
  mkdirSync(join(home, 'skills', 'release'), { recursive: true });
  writeFileSync(join(home, 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: How to cut a release.\n---\nSteps…\n');
  writeFileSync(join(repo, 'AGENTS.md'), 'Run the tests with `node --test`.\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Add project instructions');

  const session = await begin('Add a todo file');
  let view = await until(session.id, waiting);
  const permission = pending(view);
  assert.equal(permission.toolName, 'write_file');
  assert.equal(permission.diffs[0].path, 'notes/todo.md');
  assert.ok(!existsSync(join(session.cwd, 'notes', 'todo.md')));
  await decide(session.id, permission, 'allow');

  view = await until(session.id, idle);
  assert.equal(readFileSync(join(session.cwd, 'notes', 'todo.md'), 'utf8'), '- ship it\n');
  assert.deepEqual(view.items.filter(item => item.type === 'tool').map(item => [item.name, item.status]),
    [['read_file', 'ok'], ['write_file', 'ok'], ['bash', 'error']]);
  assert.match(view.items.find(item => item.type === 'thinking').text, /read the readme/);
  assert.match(texts(view), /Done\. I added/);
  assert.equal(view.session.usage.inputTokens, 4 * 120);
  assert.equal(view.session.usage.outputTokens, 4 * 50);

  const [first, second, third, fourth] = api.requests;
  assert.equal(first.path, '/v1/messages');
  assert.equal(first.headers['x-api-key'], 'test-key');
  assert.equal(first.headers['anthropic-version'], '2026-10-21');
  assert.equal(first.body.model, 'claude-opus-5-5');
  assert.equal(first.body.stream, true);
  assert.deepEqual(first.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(first.body.cache_control, { type: 'ephemeral' });
  assert.ok(!('temperature' in first.body) && !('budget_tokens' in first.body.thinking));
  assert.ok(first.body.tools.every(tool => tool.eager_input_streaming === true && tool.input_schema.type === 'object'));
  assert.ok(!('fallbacks' in first.body) && !first.headers['anthropic-beta'], 'refusal fallbacks are only requested from the first-party API');
  const system = first.body.system[0].text;
  assert.match(system, /prefers tabs/, 'saved memory is in the prompt');
  assert.match(system, /release: How to cut a release/, 'skills are listed by name and description');
  assert.match(system, /node --test/, 'project instructions are in the prompt');

  // The cache prefix is stable: same system prompt and tool list on every request, and history only grows.
  for (const request of [second, third, fourth]) {
    assert.deepEqual(request.body.system, first.body.system);
    assert.deepEqual(request.body.tools, first.body.tools);
  }
  assert.deepEqual(fourth.body.messages.slice(0, third.body.messages.length), third.body.messages);
  // Assistant turns go back unchanged, including the thinking block and its signature.
  assert.deepEqual(second.body.messages[1].content[0], { type: 'thinking', thinking: 'I should read the readme first.', signature: 'sig-abc' });
  assert.equal(second.body.messages[2].content[0].tool_use_id, 'toolu_1');
  assert.match(second.body.messages[2].content[0].content, /# test/);
  // A tool input that is not valid JSON is never run; the model is told to send it again.
  const invalid = fourth.body.messages.at(-1).content[0];
  assert.equal(invalid.is_error, true);
  assert.match(invalid.content, /not valid JSON/);
});

test('Sutra: declined actions, plan mode, edits outside the folder and "always allow"', async t => {
  const api = await mockApi(t, [
    claudeReply([{ type: 'tool_use', id: 't1', name: 'bash', input: { command: 'echo one > one.txt' } }], 'tool_use'),
    claudeReply([{ type: 'tool_use', id: 't2', name: 'bash', input: { command: 'echo two > two.txt' } }], 'tool_use'),
    claudeReply([{ type: 'tool_use', id: 't3', name: 'bash', input: { command: 'echo three > three.txt' } }], 'tool_use'),
    claudeReply([{ type: 'tool_use', id: 't4', name: 'write_file', input: { path: '../outside.txt', content: 'x' } }], 'tool_use'),
    claudeReply([{ type: 'text', text: 'Finished.' }]),
    claudeReply([{ type: 'tool_use', id: 't5', name: 'write_file', input: { path: 'plan.txt', content: 'x' } },
      { type: 'tool_use', id: 't6', name: 'list_files', input: {} }], 'tool_use'),
    claudeReply([{ type: 'text', text: 'Here is the plan.' }])
  ]);
  const { begin, call, until, pending, decide } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Run three commands', { mode: 'auto-edit' });

  let view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'deny');
  view = await until(session.id, v => waiting(v) && pending(v).toolId === 't2');
  await decide(session.id, pending(view), 'always');
  // The third command runs without asking; the write outside the folder asks even in auto-edit mode.
  view = await until(session.id, v => waiting(v) && pending(v).toolId === 't4');
  assert.equal(pending(view).canAlways, false);
  await decide(session.id, pending(view), 'deny');
  view = await until(session.id, idle);

  assert.ok(!existsSync(join(session.cwd, 'one.txt')));
  assert.ok(existsSync(join(session.cwd, 'two.txt')) && existsSync(join(session.cwd, 'three.txt')));
  assert.ok(!existsSync(join(session.cwd, '..', 'outside.txt')));
  assert.equal(view.items.filter(item => item.type === 'permission').length, 3);
  assert.match(api.requests[1].body.messages.at(-1).content[0].content, /declined/);

  await call('PATCH', 'sessions/' + session.id, { mode: 'plan' });
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Now only plan' });
  view = await until(session.id, v => idle(v) && /Here is the plan/.test(texts(v)));
  assert.ok(!existsSync(join(session.cwd, 'plan.txt')), 'plan mode never writes');
  const results = api.requests[6].body.messages.at(-1).content;
  assert.equal(results[0].is_error, true);
  assert.match(results[0].content, /read-only/i);
  assert.match(results[1].content, /README\.md/);
});

test('Sutra: a reply cut off at the output limit never runs its half-written tool call', async t => {
  const api = await mockApi(t, [
    claudeReply([{ type: 'tool_use', id: 't1', name: 'write_file', raw: '{"path": "big.txt", "content": "partial' }], 'max_tokens'),
    claudeReply([{ type: 'text', text: 'Smaller this time.' }])
  ]);
  const { begin, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Write a big file', { mode: 'full' });
  const view = await until(session.id, idle);
  assert.ok(!existsSync(join(session.cwd, 'big.txt')));
  assert.match(api.requests[1].body.messages.at(-1).content[0].content, /output limit/);
  assert.match(texts(view), /Smaller this time/);
});

test('Sutra: API errors are retried when that can help and explained when it cannot', async t => {
  const api = await mockApi(t, [
    { status: 529, headers: { 'retry-after': '0.05' }, message: 'Overloaded' },
    claudeReply([{ type: 'text', text: 'Back again.' }]),
    { status: 401, message: 'invalid x-api-key' },
    claudeReply([{ type: 'text', text: 'I cannot help with that.' }], 'refusal')
  ]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Hello', { mode: 'full' });
  let view = await until(session.id, idle);
  assert.match(texts(view), /Back again/);
  assert.equal(api.requests.length, 2, 'the overloaded request was sent again');

  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Again' });
  view = await until(session.id, v => v.session.status === 'error');
  assert.match(view.items.at(-1).text, /401.*Check the API key/);
  assert.equal(api.requests.length, 3, 'a rejected key is not retried');

  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Once more' });
  view = await until(session.id, v => v.session.status === 'error' && /declined/.test(v.items.at(-1).text));
  // The conversation stays valid after failures: user and assistant turns still alternate.
  const roles = api.requests[3].body.messages.map(message => message.role);
  assert.ok(roles.every((role, index) => index === 0 || role !== roles[index - 1] || role === 'user'), roles.join(' '));
});

test('Sutra on an OpenAI-compatible API: streamed tool calls and results', async t => {
  const chunk = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const api = await mockApi(t, [
    { events: [
      chunk({ role: 'assistant', content: 'Checking. ' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt",' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"content":"hello\\n"}' } }] }),
      chunk({}, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 80, completion_tokens: 12 } },
      '[DONE]'
    ] },
    { events: [chunk({ content: 'Wrote a.txt.' }), chunk({}, 'stop'), { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } }, '[DONE]'] }
  ]);
  const { begin, until } = await sutraApp(t, { api: 'openai', baseUrl: api.url + '/v1', model: 'local-model' });
  const session = await begin('Write a file', { mode: 'auto-edit' });
  const view = await until(session.id, idle);
  assert.equal(readFileSync(join(session.cwd, 'a.txt'), 'utf8'), 'hello\n');
  assert.match(texts(view), /Wrote a\.txt/);
  assert.equal(view.session.usage.inputTokens, 180);

  const [first, second] = api.requests;
  assert.equal(first.path, '/v1/chat/completions');
  assert.equal(first.headers.authorization, 'Bearer test-key');
  assert.equal(first.body.model, 'local-model');
  assert.equal(first.body.messages[0].role, 'system');
  assert.equal(first.body.tools[0].type, 'function');
  assert.deepEqual(second.body.messages.slice(-2).map(message => message.role), ['assistant', 'tool']);
  assert.equal(second.body.messages.at(-1).tool_call_id, 'call_1');
  assert.equal(JSON.parse(second.body.messages.at(-2).tool_calls[0].function.arguments).path, 'a.txt');
});

test('Sutra uses the MCP servers from the manifest and saves memory between sessions', async t => {
  const demoServer = join(import.meta.dirname, '..', 'examples', 'demo-server.mjs');
  const api = await mockApi(t, [
    claudeReply([{ type: 'tool_use', id: 't1', name: 'mcp__text__word_count', input: { text: 'one two three' } },
      { type: 'tool_use', id: 't2', name: 'remember', input: { note: 'The project counts words.' } }], 'tool_use'),
    claudeReply([{ type: 'text', text: 'Three words.' }])
  ]);
  const { begin, call, until, home } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  await call('PUT', 'mcp', { servers: [{ name: 'text', command: process.execPath, args: [demoServer, 'text'] }] });
  const session = await begin('Count words', { mode: 'full' });
  const view = await until(session.id, idle);

  const names = api.requests[0].body.tools.map(tool => tool.name);
  assert.ok(names.includes('mcp__text__word_count') && names.includes('mcp__text__uppercase'));
  const [counted] = api.requests[1].body.messages.at(-1).content;
  assert.match(counted.content, /3/);
  assert.equal(view.items.find(item => item.name === 'mcp__text__word_count').kind, 'mcp');
  assert.match(readFileSync(join(home, 'memory.md'), 'utf8'), /counts words/);
});
