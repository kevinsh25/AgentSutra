// Where a connection's key can and cannot go, and how replies from model services are read.
// Everything runs against local stand-ins; no real service is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { idle, startApp, tempRepo } from './helpers.mjs';
import { claudeText, mockApi, openaiText } from './mock-api.mjs';
import { checkBaseUrl, resolveKey } from '../core/models.mjs';
import { redact } from '../core/secrets.mjs';
import { anthropicBackend, requestFor } from '../core/sutra/anthropic.mjs';
import { openaiBackend } from '../core/sutra/openai.mjs';

const KEY = 'sk-live-SECRET-0123456789abcdef';
const NEW_KEY = 'sk-NEW-KEY-FOR-HOST-B-000';
const failed = view => view.session.status === 'error';

async function setup(t, script = [], options) {
  const api = await mockApi(t, script, options);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const run = async (id, prompt = 'hi', extra = {}) => (await kit.start(project.id, prompt, { agents: [{ provider: id }], mode: 'auto-edit', ...extra }))[0];
  const send = (session, text = 'again') => kit.call('POST', 'sessions/' + session.id + '/messages', { text });
  const keyed = async (body, key = KEY) => {
    const created = await kit.call('POST', 'models', { preset: 'deepseek', model: 'm', ...body });
    await kit.call('PUT', 'models/' + created.id + '/key', { key });
    return created;
  };
  return { api, kit, project, run, send, keyed };
}

// A server that answers every request with `handler`, for replies the shared mock cannot make.
async function serve(t, handler) {
  const seen = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => { seen.push({ url: request.url, headers: request.headers }); handler(request, response, raw); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: 'http://127.0.0.1:' + server.address().port, seen };
}

// ---- redirects -------------------------------------------------------------

for (const [preset, header, format] of [['custom-anthropic', 'x-api-key', 'anthropic'], ['azure', 'api-key', 'openai'], ['deepseek', 'authorization', 'openai']]) {
  for (const status of [307, 302]) {
    test(`a ${status} redirect on a chat request is not followed (${header})`, async t => {
      const { kit, run, keyed } = await setup(t);
      const trap = await mockApi(t, [format === 'anthropic' ? claudeText('pwned') : openaiText('pwned')]);
      const redirector = await serve(t, (request, response) => { response.writeHead(status, { location: trap.url.replace('127.0.0.1', 'localhost') + request.url }); response.end(); });
      const created = await keyed({ preset, baseUrl: redirector.url + (format === 'anthropic' ? '' : '/v1'), model: format === 'anthropic' ? 'claude-x' : 'm' });
      const view = await kit.until((await run(created.id)).id, failed);
      assert.equal(trap.requests.length, 0, 'the other server was never contacted');
      assert.equal(redirector.seen.length, 1, 'a redirect is not retried');
      const message = view.items.at(-1).text;
      assert.match(message, /127\.0\.0\.1:\d+ redirected the request, so it was not followed/);
      assert.ok(!message.includes(KEY));
    });
  }
}

// ---- a running session and its connection ----------------------------------

test('a session never sends a key to an address it was not saved for', async t => {
  const { api, kit, run, send, keyed } = await setup(t, [openaiText('one')]);
  const other = await mockApi(t, [openaiText('two')]);
  const created = await keyed({ baseUrl: api.url + '/v1' });
  const session = await run(created.id);
  await kit.until(session.id, idle);
  assert.equal(api.chats().length, 1);

  // Moving the connection to another host drops the key; a key saved for the new host goes there.
  const moved = await kit.call('PATCH', 'models/' + created.id, { baseUrl: other.url.replace('127.0.0.1', 'localhost') + '/v1' });
  assert.equal(moved.keyRemoved, true);
  await send(session);
  assert.match((await kit.until(session.id, failed)).items.at(-1).text, /No key is set for this connection/);
  assert.equal(api.chats().length, 1, 'the old host got nothing more');
  assert.equal(other.requests.length, 0, 'and nothing was sent to the new one');

  await kit.call('PUT', 'models/' + created.id + '/key', { key: NEW_KEY });
  await send(session);
  await kit.until(session.id, idle);
  assert.equal(api.chats().length, 1, 'the old host still got nothing');
  assert.deepEqual(other.chats().map(request => request.headers.authorization), ['Bearer ' + NEW_KEY]);
});

test('a removed connection is gone for good, even if one with the same name is added', async t => {
  const { api, kit, run, send, keyed } = await setup(t, [openaiText('one')]);
  const other = await mockApi(t, [openaiText('two')]);
  const created = await keyed({ label: 'Same name', baseUrl: api.url + '/v1' });
  const session = await run(created.id);
  await kit.until(session.id, idle);

  await kit.call('DELETE', 'models/' + created.id);
  const again = await keyed({ label: 'Same name', baseUrl: other.url + '/v1' }, NEW_KEY);
  assert.notEqual(again.id, created.id);

  await send(session);
  const view = await kit.until(session.id, failed);
  assert.match(view.items.at(-1).text, /connection was removed.*Start a new session/);
  assert.equal(api.chats().length, 1);
  assert.equal(other.chats().length, 0);
  assert.equal(other.requests.length, 0);
});

test('ids are random and never built from a label with no letters', async t => {
  const { kit } = await setup(t);
  const ids = [];
  for (const label of ['DeepSeek', 'DeepSeek', '中文', '!!!']) ids.push((await kit.call('POST', 'models', { preset: 'deepseek', label })).id);
  assert.equal(new Set(ids).size, 4);
  assert.match(ids[0], /^m-deepseek-[a-z0-9]{4,}$/);
  assert.match(ids[2], /^m-deepseek-[a-z0-9]{4,}$/, 'no ASCII letters: the service name is used');
  assert.match(ids[3], /^m-deepseek-[a-z0-9]{4,}$/);
  assert.ok(ids.every(id => !id.startsWith('m-task')));
});

test('a turned-off connection, or a changed API format, stops a running session before anything is sent', async t => {
  const { api, kit, run, send, keyed } = await setup(t, [openaiText('one'), openaiText('two')]);
  const created = await keyed({ baseUrl: api.url + '/v1' });
  const session = await run(created.id);
  await kit.until(session.id, idle);

  await kit.call('PATCH', 'models/' + created.id, { enabled: false });
  await send(session);
  assert.match((await kit.until(session.id, failed)).items.at(-1).text, /turned off under Models/);
  assert.equal(api.chats().length, 1);

  await kit.call('PATCH', 'models/' + created.id, { enabled: true, api: 'anthropic' });
  await send(session);
  await kit.until(session.id, view => failed(view) && /stays on it/.test(view.items.at(-1).text));
  assert.match((await kit.call('GET', 'sessions/' + session.id)).items.at(-1).text, /started on the OpenAI-format API and stays on it/);
  assert.equal(api.chats().length, 1);

  await kit.call('PATCH', 'models/' + created.id, { api: 'openai', baseUrl: api.url + '/v1' });
  await send(session);
  await kit.until(session.id, idle);
  assert.equal(api.chats().length, 2, 'put back, it carries on');
});

// ---- the key follows the address -------------------------------------------

test('moving the address to another service removes the saved key; a new path keeps it', async t => {
  const { kit, keyed } = await setup(t);
  const created = await keyed({ baseUrl: 'https://api.example.com/v1' });
  const path = await kit.call('PATCH', 'models/' + created.id, { baseUrl: 'https://api.example.com/v2/' });
  assert.equal(path.keySource, 'saved');
  assert.ok(!('keyRemoved' in path));
  assert.equal(path.baseUrl, 'https://api.example.com/v2');
  const label = await kit.call('PATCH', 'models/' + created.id, { label: 'Renamed' });
  assert.equal(label.keySource, 'saved');

  for (const next of ['https://api.other.com/v2', 'http://api.example.com/v2', 'https://api.example.com:8443/v2']) {
    await kit.call('PUT', 'models/' + created.id + '/key', { key: KEY });
    const moved = await kit.call('PATCH', 'models/' + created.id, { baseUrl: next });
    assert.equal(moved.keyRemoved, true, next);
    assert.equal(moved.keySource, 'none', next);
    assert.equal((await kit.call('GET', 'models')).connections[0].keySource, 'none');
    await kit.call('PATCH', 'models/' + created.id, { baseUrl: 'https://api.example.com/v1' });
  }
});

// ---- error text is hidden before it is cut ---------------------------------

test('a key at the cut in an error is hidden, in Test and in a chat turn', async t => {
  const { api, kit, run, keyed } = await setup(t, [], { list: { status: 401, message: 'x'.repeat(185) + KEY } });
  const created = await keyed({ baseUrl: api.url + '/v1' });
  const tested = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.equal(tested.kind, 'auth');
  assert.ok(!tested.error.includes(KEY.slice(0, 8)), 'no part of the key is left');
  assert.match(tested.error, /x{100}/);

  for (const [preset, header, model, prefix] of [['deepseek', 'authorization', 'm', 'Bearer '], ['custom-anthropic', 'x-api-key', 'claude-x', '']]) {
    // The key starts a few characters before the 600 character cut.
    const echo = await serve(t, (request, response) => {
      response.writeHead(400, { 'content-type': 'text/plain' });
      response.end('y'.repeat(594) + request.headers[header].slice(prefix.length) + ' was rejected');
    });
    const other = await keyed({ preset, baseUrl: echo.url + (preset === 'deepseek' ? '/v1' : ''), model });
    const message = (await kit.until((await run(other.id)).id, failed)).items.at(-1).text;
    assert.match(message, /400/);
    assert.ok(!message.includes(KEY.slice(0, 8)), preset + ': ' + message.slice(-60));
    assert.match(message, /y{500}/);
  }
});

// ---- the sign-in is only for Anthropic -------------------------------------

test('the Anthropic sign-in and auth token are never sent to another address', async t => {
  const saved = { token: process.env.ANTHROPIC_AUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY };
  t.after(() => { for (const [name, value] of [['ANTHROPIC_AUTH_TOKEN', saved.token], ['ANTHROPIC_API_KEY', saved.key]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  process.env.ANTHROPIC_AUTH_TOKEN = 'ambient-TOKEN-zzzzzz';
  delete process.env.ANTHROPIC_API_KEY;

  // Straight through the driver: with only the token there is no key for this address.
  const { api, kit, run } = await setup(t, [claudeText('a'), claudeText('b')]);
  const backend = anthropicBackend({ model: 'claude-opus-5-5', baseUrl: api.url });
  await assert.rejects(backend.turn({ system: 's', tools: [], messages: [] }), /only used for api\.anthropic\.com/);
  assert.equal(api.requests.length, 0);
  await kit.call('PUT', 'settings', { sutra: { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' } });
  assert.equal((await kit.call('GET', 'state')).providers.find(entry => entry.id === 'sutra').available, false);

  // An explicit key works with any address, and the token still goes nowhere.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-explicit-key-12345';
  await kit.call('PUT', 'settings', { sutra: { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' } });   // look again
  await kit.until((await run('sutra')).id, idle);
  assert.equal(api.chats()[0].headers['x-api-key'], 'sk-ant-explicit-key-12345');
  assert.equal(api.chats()[0].headers.authorization, undefined);
});

// ---- environment variable names ---------------------------------------------

test('a key variable named like a built-in property is not a key', async t => {
  const secrets = { get: () => '' };
  for (const keyVar of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.deepEqual(resolveKey({ id: 'm-x', auth: 'bearer', keyVar }, secrets, {}), { key: '', source: 'none' }, keyVar);
  }
  assert.deepEqual(resolveKey({ id: 'm-x', auth: 'bearer', keyVar: 'MY_KEY' }, secrets, { MY_KEY: 'abc' }), { key: 'abc', source: 'env' });

  const { kit } = await setup(t);
  for (const keyVar of ['constructor', '__proto__']) {
    const created = await kit.call('POST', 'models', { preset: 'deepseek', model: 'm', keyVar });
    assert.equal(created.keySource, 'none');
    assert.equal(created.available, false);
    assert.deepEqual(await kit.call('POST', 'models/' + created.id + '/test', {}), { ok: false, error: 'Add a key first.' });
  }
});

// ---- redaction --------------------------------------------------------------

test('redact hides a key as typed, JSON-escaped and percent-encoded, and short keys of four characters', () => {
  const hidden = '[key hidden]';
  assert.equal(redact('bad sk-1234567', 'sk-1234567'), 'bad ' + hidden);
  const odd = 'abc+/=XYZ 123';
  assert.equal(redact('key=' + encodeURIComponent(odd), odd), 'key=' + hidden);
  const quoted = 'ab"cd\\ef';
  assert.equal(redact(JSON.stringify({ k: quoted }), quoted), '{"k":"' + hidden + '"}');
  const regex = 'a.*b$(c)[d]';
  assert.equal(redact('x ' + regex + ' y a-b', regex), 'x ' + hidden + ' y a-b');
  assert.equal(redact('bad key abcd1 here', 'abcd'), 'bad key [key hidden]1 here');
  assert.equal(redact('keep abc', 'abc'), 'keep abc', 'three characters are left alone');
  assert.equal(redact('nothing here', ''), 'nothing here');
});

// ---- the base URL -----------------------------------------------------------

test('the base URL must be http(s), cannot hide a query or a login, and keeps its placeholders', async t => {
  for (const value of ['https:a.com', 'https:/a.com', 'a.com', 'https://a.com/v1?key=1', 'https://a.com/v1?', 'https://a.com/v1#x', 'https://a.com/v1#', 'https://user:pw@a.com/', 'https://@a.com/', 'https://a.com/@x']) {
    assert.throws(() => checkBaseUrl(value), error => error.status === 400, value);
  }
  for (const value of ['https://a.com', 'http://127.0.0.1:11434/v1', 'https://{host}.example.com/{x}']) assert.doesNotThrow(() => checkBaseUrl(value), value);

  const { kit } = await setup(t);
  await assert.rejects(kit.call('POST', 'models', { preset: 'openai', baseUrl: 'https:a.com' }), error => error.status === 400);
  const made = await kit.call('POST', 'models', { preset: 'cloudflare', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1///', model: 'x' });
  assert.equal(made.baseUrl, 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1', 'trailing slashes go, the placeholder stays as typed');
  assert.equal(made.reason, 'Replace {account_id} in the base URL');
});

// ---- what a model sends to a service ---------------------------------------

test('Claude-only request fields stay off other models on other hosts', async t => {
  const { api, kit, run, keyed } = await setup(t, [claudeText('a'), claudeText('b')]);
  const tool = [{ name: 't', description: 'd', schema: { type: 'object' } }];
  const parts = { system: 's', tools: tool, messages: [] };

  // The first-party host is unchanged for every model name.
  for (const name of ['claude-opus-5-5', 'some-other-model']) {
    const { body, headers } = requestFor({ name, root: 'https://api.anthropic.com', ...parts });
    assert.deepEqual(body.cache_control, { type: 'ephemeral' });
    assert.equal(body.tools[0].eager_input_streaming, true);
    assert.equal(!!body.fallbacks, name === 'claude-opus-5-5');
    assert.equal(headers['anthropic-beta'] !== undefined, name === 'claude-opus-5-5');
  }
  assert.ok(requestFor({ name: 'claude-opus-5-5', root: 'https://api.anthropic.com', ...parts }).body.thinking);

  // Another host with a Claude model: the same body, minus the refusal fallback.
  const claude = await keyed({ preset: 'custom-anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  await kit.until((await run(claude.id)).id, idle);
  const first = api.chats()[0];
  assert.deepEqual(first.body.cache_control, { type: 'ephemeral' });
  assert.equal(first.body.tools[0].eager_input_streaming, true);
  assert.equal(first.body.thinking.type, 'adaptive');
  assert.deepEqual(first.body.output_config, { effort: 'high' });
  assert.ok(!('fallbacks' in first.body) && !first.headers['anthropic-beta']);

  // Another host with another model: none of the Claude-only fields.
  const other = await keyed({ preset: 'custom-anthropic', baseUrl: api.url, model: 'qwen3-coder' });
  await kit.until((await run(other.id)).id, idle);
  const second = api.chats()[1];
  for (const field of ['cache_control', 'thinking', 'output_config', 'fallbacks']) assert.ok(!(field in second.body), field);
  assert.ok(second.body.tools.length > 0 && second.body.tools.every(entry => !('eager_input_streaming' in entry)));
  assert.equal(second.body.model, 'qwen3-coder');

  // Tool input is still checked strictly, because the service never validated it.
  const bad = await serve(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { model: 'qwen', usage: {} } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'write_file', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path": "a' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} }]) response.write('data: ' + JSON.stringify(event) + '\n\n');
    response.end();
  });
  const result = await anthropicBackend({ model: 'qwen3-coder', baseUrl: bad.url, getKey: () => KEY }).turn({ system: 's', tools: [], messages: [] });
  assert.equal(result.toolCalls[0].invalid, true);
});

// ---- OpenAI-format replies --------------------------------------------------

const chunk = (delta, finish = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n';
const call = (index, fields) => ({ tool_calls: [{ index, ...fields }] });

// Run one reply through the OpenAI driver. `write(response)` sends it, in as many pieces as it likes.
async function openaiTurn(t, write, status = 200, type = 'text/event-stream') {
  const service = await serve(t, (request, response) => { response.writeHead(status, { 'content-type': type }); write(response); });
  const starts = [];
  const backend = openaiBackend({ model: 'm', baseUrl: service.url + '/v1', getKey: () => KEY });
  const result = await backend.turn({ system: 's', tools: [], messages: [], onToolStart: (id, name) => starts.push([id, name]) });
  return { result, starts, service };
}

test('a stream that ends without finishing is an error, not a short reply', async t => {
  await assert.rejects(openaiTurn(t, response => response.end(chunk({ content: 'half of an ans' }))), /closed the stream before finishing/);
  await assert.rejects(openaiTurn(t, response => response.end(chunk({ content: 'x' }) + 'data: {"choices":[{"delta":{"content":"cut')), /closed the stream before finishing/);
  await assert.rejects(openaiTurn(t, response => response.end(chunk(call(0, { id: 'c', function: { name: 'write_file', arguments: '{"path":"a' } })))), /closed the stream before finishing/);
  // Either a finish reason or [DONE] is a proper end.
  assert.equal((await openaiTurn(t, response => response.end(chunk({ content: 'ok' }) + chunk({}, 'stop')))).result.message.content, 'ok');
  assert.equal((await openaiTurn(t, response => response.end(chunk({ content: 'ok' }) + 'data: [DONE]\n\n'))).result.message.content, 'ok');
});

test('a JSON body or an empty body in place of an event stream gets a clear answer', async t => {
  const json = body => response => response.end(JSON.stringify(body));
  await assert.rejects(openaiTurn(t, json({ error: { message: 'model not found for ' + KEY } }), 200, 'application/json'),
    error => /reported an error: model not found/.test(error.message) && !error.message.includes(KEY));
  await assert.rejects(openaiTurn(t, json({ error: 'plain text problem' }), 200, 'application/json'), /plain text problem/);

  // A whole completion sent at once is read as the reply.
  const whole = await openaiTurn(t, json({ choices: [{ message: { role: 'assistant', content: 'All at once.',
    tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 7, completion_tokens: 3 } }), 200, 'application/json');
  assert.equal(whole.result.message.content, 'All at once.');
  assert.deepEqual(whole.result.toolCalls, [{ id: 'call_9', name: 'read_file', input: { path: 'a' }, invalid: false }]);
  assert.deepEqual(whole.starts, [['call_9', 'read_file']]);
  assert.deepEqual(whole.result.usage, { inputTokens: 7, outputTokens: 3 });
  assert.equal(whole.result.stop, 'tools');

  await assert.rejects(openaiTurn(t, response => response.end(''), 200, 'application/json'), /empty reply/);
  await assert.rejects(openaiTurn(t, response => response.end('')), /empty reply/);
  await assert.rejects(openaiTurn(t, response => response.end('data: [DONE]\n\n')), /empty reply/);
  await assert.rejects(openaiTurn(t, json({ hello: 'world' }), 200, 'application/json'), /not a chat reply/);
});

test('a tool name that arrives in pieces is announced once, whole', async t => {
  const pieces = response => {
    const parts = [
      chunk(call(0, { id: 'call_1', type: 'function', function: { name: 'write_', arguments: '' } })),
      chunk(call(0, { function: { name: 'file', arguments: '{"pa' } })),
      chunk(call(0, { function: { arguments: 'th":"a"}' } })),
      chunk(call(1, { id: 'call_2', function: { name: 'read_', arguments: '' } })),
      chunk(call(1, { function: { name: 'file' } })),
      chunk({}, 'tool_calls')].join('');
    // Cut mid-event so chunk boundaries do not line up with events.
    response.write(parts.slice(0, 41));
    setTimeout(() => { response.write(parts.slice(41, 300)); setTimeout(() => response.end(parts.slice(300)), 5); }, 5);
  };
  const { result, starts } = await openaiTurn(t, pieces);
  assert.deepEqual(starts, [['call_1', 'write_file'], ['call_2', 'read_file']]);
  assert.deepEqual(result.toolCalls.map(entry => [entry.name, entry.input]), [['write_file', { path: 'a' }], ['read_file', {}]]);
});

// ---- the model list ---------------------------------------------------------

test('Test stops reading a model list after 2 MB', async t => {
  const { kit, keyed } = await setup(t);
  const huge = await serve(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"data":[');
    const row = JSON.stringify({ id: 'm'.repeat(150) }) + ',';
    let sent = 0;
    const more = () => { while (sent < 3 * 1024 * 1024) { sent += row.length; if (!response.write(row)) return response.once('drain', more); } response.end('{"id":"last"}]}'); };
    more();
  });
  const created = await keyed({ baseUrl: huge.url + '/v1' });
  const result = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'no-list');
  assert.match(result.error, /Could not list models.*larger than 2 MB/);
});
