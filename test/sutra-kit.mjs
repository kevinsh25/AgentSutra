// Shared by the tests of the built-in agent's compaction and attachments: an app whose built-in agent talks to
// test/mock-api.mjs, and replies for both API formats with a chosen input size.
import assert from 'node:assert/strict';
import { startApp, tempDir } from './helpers.mjs';

export async function sutraApp(t, sutra, { contextWindow } = {}) {
  const dir = tempDir(t, 'sutra-project-');
  const kit = await startApp(t);
  process.env.SUTRA_TEST_KEY = 'test-key';
  t.after(() => { delete process.env.SUTRA_TEST_KEY; });
  await kit.call('PUT', 'settings', { sutra: { keyVar: 'SUTRA_TEST_KEY', ...sutra } });
  if (contextWindow) await kit.call('PUT', 'sutra/context-window', { contextWindow });
  const provider = (await kit.call('GET', 'state')).providers.find(entry => entry.id === 'sutra');
  assert.equal(provider.available, true, provider.reason);
  const project = await kit.call('POST', 'projects', { path: dir });
  const begin = (prompt, extra = {}) => kit.start(project.id, prompt, { agents: [{ provider: 'sutra' }], isolate: false, mode: 'full', ...extra }).then(list => list[0]);
  const say = async (session, text, extra = {}) => {
    const before = (await kit.call('GET', 'sessions/' + session.id)).items.length;
    await kit.call('POST', 'sessions/' + session.id + '/messages', { text, ...extra });
    return kit.until(session.id, view => view.session.status !== 'running' && view.session.status !== 'waiting' && view.items.length > before);
  };
  return { ...kit, dir, project, begin, say };
}

// A Messages API reply: text, then optional tool calls; `input` is the request size the service reports.
export function claude(text, { input = 100, tools = [] } = {}) {
  const events = [{ type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: input, output_tokens: 1 } } }];
  let index = 0;
  if (text) {
    events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, { type: 'content_block_stop', index });
    index++;
  }
  for (const tool of tools) {
    events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } },
      { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } }, { type: 'content_block_stop', index });
    index++;
  }
  events.push({ type: 'message_delta', delta: { stop_reason: tools.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 20 } }, { type: 'message_stop' });
  return { events };
}

const chunk = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
export function openai(text, { input = 100, tools = [] } = {}) {
  const events = [];
  if (text) events.push(chunk({ content: text }));
  tools.forEach((tool, index) => events.push(chunk({ tool_calls: [{ index, id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] })));
  events.push(chunk({}, tools.length ? 'tool_calls' : 'stop'), { choices: [], usage: { prompt_tokens: input, completion_tokens: 20 } }, '[DONE]');
  return { events };
}

// Every tool call in a request has its result right after it, and nothing starts with a stray result.
export function pairsIntact(api, messages) {
  const open = new Set();
  messages.forEach((message, index) => {
    if (api === 'anthropic') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const results = blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id);
      if (index === 0) assert.equal(message.role, 'user');
      for (const id of results) { assert.ok(open.delete(id), 'a result without its call: ' + id); }
      assert.equal(open.size, 0, 'a call left without its result before message ' + index);
      for (const block of blocks) if (block.type === 'tool_use') open.add(block.id);
    } else {
      if (message.role === 'tool') assert.ok(open.delete(message.tool_call_id), 'a result without its call: ' + message.tool_call_id);
      else { assert.equal(open.size, 0, 'a call left without its result before message ' + index); for (const call of message.tool_calls || []) open.add(call.id); }
    }
  });
  assert.equal(open.size, 0, 'calls without results at the end');
}
