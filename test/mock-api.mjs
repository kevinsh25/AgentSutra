// A local stand-in for a model service: it records every request, answers chat
// requests from a script, and answers the model list the way a real service
// does. Nothing in the tests talks to a real host.
import { createServer } from 'node:http';

// options.list: { status, models, body } for GET .../models; options.script: replies for POSTs.
export async function mockApi(t, script = [], options = {}) {
  const requests = [];
  const state = { list: options.list || { models: ['alpha-1', 'beta-2'] } };
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', async () => {
      const entry = { method: request.method, path: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : null };
      requests.push(entry);
      if (request.method === 'GET') {
        const { status = 200, models = [], body } = state.list;
        response.writeHead(status, { 'content-type': 'application/json' });
        return response.end(JSON.stringify(body ?? (status === 200 ? { data: models.map(id => ({ id })) } : { error: { message: state.list.message || 'nope' } })));
      }
      const chats = requests.filter(item => item.method === 'POST');
      const step = script[chats.length - 1];
      if (!step) { response.writeHead(500); return response.end('{"error":{"message":"script exhausted"}}'); }
      if (step.status) {
        response.writeHead(step.status, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ error: { message: typeof step.message === 'function' ? step.message(entry) : step.message || 'failed' } }));
      }
      // A step may hold its reply until the test lets it go: a model that is slow to answer.
      if (step.hold) await step.hold;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      // A Messages API stream names each event, as the real service does; Claude Code's client needs that.
      for (const event of step.events) response.write((event?.type ? 'event: ' + event.type + '\n' : '') + 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n');
      response.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: 'http://127.0.0.1:' + server.address().port, requests, chats: () => requests.filter(item => item.method === 'POST'), state };
}

const chunk = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const usage = { choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } };

// A Chat Completions reply that only talks.
export const openaiText = text => ({ events: [chunk({ content: text }), chunk({}, 'stop'), usage, '[DONE]'] });

// A Chat Completions reply that calls one tool.
export const openaiTool = (id, name, input) => ({ events: [
  chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] }),
  chunk({}, 'tool_calls'), usage, '[DONE]'] });

// A Messages API reply that only talks.
export const claudeText = text => ({ events: [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }, { type: 'message_stop' }] });
