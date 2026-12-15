// Model connections with saved keys, run against local stand-ins for the model APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { idle, startApp, tempRepo, texts } from './helpers.mjs';
import { claudeText, mockApi, openaiText, openaiTool } from './mock-api.mjs';

const KEY = 'sk-live-SECRET-0123456789abcdef';
const OTHER = 'sk-env-OTHER-9876543210fedcba';

// Every file under a folder, so a key that leaked anywhere can be found.
function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]);
}

async function setup(t, script = [], options) {
  const api = await mockApi(t, script, options);
  const kit = await startApp(t);
  const repo = tempRepo(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  const provider = async id => (await kit.call('GET', 'state')).providers.find(entry => entry.id === id);
  const connect = (extra = {}) => kit.call('POST', 'models', { preset: 'deepseek', baseUrl: api.url + '/v1', model: 'deepseek-chat', ...extra });
  const run = async (id, prompt = 'Write a file', extra = {}) =>
    (await kit.start(project.id, prompt, { agents: [{ provider: id }], mode: 'auto-edit', ...extra }))[0];
  return { api, kit, project, provider, connect, run };
}

const refuses = async (promise, status = 400) => {
  await assert.rejects(promise, error => { assert.equal(error.status, status, error.message); return true; });
};

test('a connection runs a whole session, and its key is never exposed', async t => {
  const { api, kit, provider, connect, run } = await setup(t, [
    openaiTool('call_1', 'write_file', { path: 'a.txt', content: 'hello\n' }),
    openaiText('Wrote a.txt.')
  ]);
  const seen = [];
  const call = async (...args) => { const result = await kit.call(...args); seen.push(JSON.stringify(result)); return result; };

  const created = await connect();
  assert.match(created.id, /^m-deepseek-[a-z0-9]{4,}$/);
  assert.equal(created.keySource, 'none');
  assert.equal(created.available, false);
  assert.equal(created.reason, 'Add a key');
  seen.push(JSON.stringify(created));

  const saved = await call('PUT', 'models/' + created.id + '/key', { key: KEY });
  assert.equal(saved.keySource, 'saved');
  assert.equal(saved.available, true);
  assert.ok(!('key' in saved));

  // The connection is an agent of its own with a plain label.
  const agent = await provider(created.id);
  assert.equal(agent.available, true);
  assert.equal(agent.kind, 'sutra');
  assert.equal(agent.label, 'DeepSeek · deepseek-chat');
  assert.match(agent.note, /DeepSeek/);

  const session = await run(created.id);
  const view = await kit.until(session.id, idle);
  assert.equal(readFileSync(join(session.cwd, 'a.txt'), 'utf8'), 'hello\n');
  assert.match(texts(view), /Wrote a\.txt/);
  assert.deepEqual(view.items.filter(item => item.type === 'tool').map(item => [item.name, item.status]), [['write_file', 'ok']]);
  seen.push(JSON.stringify(view), JSON.stringify(await call('GET', 'state')), JSON.stringify(await call('GET', 'models')));

  const [first, second] = api.chats();
  assert.equal(first.path, '/v1/chat/completions');
  assert.equal(first.headers.authorization, 'Bearer ' + KEY);
  assert.equal(first.body.model, 'deepseek-chat');
  assert.equal(second.body.messages.at(-1).role, 'tool');

  // Nothing the browser can read, and nothing on disk except secrets.json, holds the key.
  kit.app.store.flush();
  for (const text of seen) assert.ok(!text.includes(KEY), 'a response held the key');
  const holders = filesUnder(kit.home).filter(file => readFileSync(file, 'utf8').includes(KEY));
  assert.deepEqual(holders, [join(kit.home, 'secrets.json')]);
  const state = JSON.parse(readFileSync(join(kit.home, 'state.json'), 'utf8'));
  assert.equal(state.settings.models[0].id, created.id);
  if (process.platform !== 'win32') assert.equal(statSync(join(kit.home, 'secrets.json')).mode & 0o777, 0o600);
});

test('a saved key wins over the environment variable, which works when nothing is saved', async t => {
  const { api, kit, connect, run } = await setup(t, [openaiText('one'), openaiText('two'), openaiText('three')]);
  process.env.MODELS_TEST_KEY = OTHER;
  t.after(() => { delete process.env.MODELS_TEST_KEY; });
  const created = await connect({ keyVar: 'MODELS_TEST_KEY' });
  assert.equal(created.keySource, 'env');
  assert.equal(created.available, true);

  await kit.until((await run(created.id)).id, idle);
  assert.equal(api.chats()[0].headers.authorization, 'Bearer ' + OTHER);

  const saved = await kit.call('PUT', 'models/' + created.id + '/key', { key: KEY });
  assert.equal(saved.keySource, 'saved');
  await kit.until((await run(created.id)).id, idle);
  assert.equal(api.chats()[1].headers.authorization, 'Bearer ' + KEY);

  const removed = await kit.call('DELETE', 'models/' + created.id + '/key');
  assert.equal(removed.keySource, 'env');
  await kit.until((await run(created.id)).id, idle);
  assert.equal(api.chats()[2].headers.authorization, 'Bearer ' + OTHER);
});

test('the key goes in the header the service expects, and local servers need none', async t => {
  const { api, kit, connect, run } = await setup(t, [openaiText('a'), openaiText('b'), openaiText('c'), claudeText('d'), openaiText('e')]);
  const azure = await connect({ preset: 'azure', baseUrl: api.url + '/openai/v1', model: 'my-deployment' });
  assert.equal(azure.auth, 'api-key');
  await kit.call('PUT', 'models/' + azure.id + '/key', { key: KEY });
  await kit.until((await run(azure.id)).id, idle);
  assert.equal(api.chats()[0].headers['api-key'], KEY);
  assert.equal(api.chats()[0].headers.authorization, undefined);
  assert.equal(api.chats()[0].path, '/openai/v1/chat/completions');

  const local = await connect({ preset: 'ollama', baseUrl: api.url + '/v1', model: 'qwen3' });
  assert.equal(local.auth, 'none');
  assert.equal(local.available, true, 'no key needed');
  assert.equal(local.keySource, 'none');
  await kit.until((await run(local.id)).id, idle);
  assert.equal(api.chats()[1].headers.authorization, undefined);
  assert.equal(api.chats()[1].headers['api-key'], undefined);

  // OpenRouter gets an app title and nothing about the person.
  const router = await connect({ preset: 'openrouter', baseUrl: api.url + '/api/v1', model: 'deepseek/deepseek-chat' });
  await kit.call('PUT', 'models/' + router.id + '/key', { key: KEY });
  await kit.until((await run(router.id)).id, idle);
  assert.equal(api.chats()[2].headers['x-title'], 'AgentSutra');
  assert.equal(api.chats()[2].headers.authorization, 'Bearer ' + KEY);
  assert.ok(!api.chats()[2].headers.referer && !api.chats()[2].headers['http-referer'] && !api.chats()[2].headers['x-user']);

  const claude = await connect({ preset: 'custom-anthropic', label: 'Claude gateway', baseUrl: api.url, model: 'claude-sonnet-5-5' });
  await kit.call('PUT', 'models/' + claude.id + '/key', { key: KEY });
  await kit.until((await run(claude.id)).id, idle);
  assert.equal(api.chats()[3].path, '/v1/messages');
  assert.equal(api.chats()[3].headers['x-api-key'], KEY);
  assert.equal(api.chats()[3].headers.authorization, undefined);
  assert.ok(!('fallbacks' in api.chats()[3].body) && !api.chats()[3].headers['anthropic-beta'], 'refusal fallbacks stay first-party only');

  // The plain Sutra agent still works from settings.sutra and its own variable.
  process.env.MODELS_SUTRA_KEY = OTHER;
  t.after(() => { delete process.env.MODELS_SUTRA_KEY; });
  await kit.call('PUT', 'settings', { sutra: { api: 'openai', baseUrl: api.url + '/v1', model: 'plain', keyVar: 'MODELS_SUTRA_KEY' } });
  await kit.until((await run('sutra')).id, idle);
  assert.equal(api.chats()[4].headers.authorization, 'Bearer ' + OTHER);
});

test('a connection says exactly what is missing, and unavailable ones cannot start', async t => {
  const { kit, provider, connect, project } = await setup(t);
  const cloudflare = await kit.call('POST', 'models', { preset: 'cloudflare', model: '@cf/meta/llama' });
  assert.equal(cloudflare.reason, 'Replace {account_id} in the base URL');
  const gateway = await kit.call('POST', 'models', { preset: 'cloudflare-gateway', model: 'x' });
  assert.equal(gateway.reason, 'Replace {account_id} and {gateway_id} in the base URL');
  const nothing = await kit.call('POST', 'models', { preset: 'custom-openai', model: 'x' });
  assert.equal(nothing.reason, 'Add a base URL');
  const noModel = await connect({ model: '' });
  assert.equal(noModel.reason, 'Choose a model');
  const noKey = await connect({ preset: 'groq', baseUrl: 'https://example.invalid/v1', model: 'm' });
  assert.equal(noKey.reason, 'Add a key');

  // Filling the placeholder fixes it.
  const fixed = await kit.call('PATCH', 'models/' + cloudflare.id, { baseUrl: 'https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1' });
  assert.equal(fixed.reason, 'Add a key');
  assert.match((await provider(cloudflare.id)).reason, /Add a key/);

  const blocked = await provider(gateway.id);
  assert.equal(blocked.available, false);
  await assert.rejects(kit.start(project.id, 'hello', { agents: [{ provider: gateway.id }] }), error => error.status === 409);

  // A connection that is turned off leaves the agent list.
  await kit.call('PATCH', 'models/' + noKey.id, { enabled: false });
  assert.equal(await provider(noKey.id), undefined);
});

test('two connections run side by side as a comparison', async t => {
  const { api, kit, project, connect } = await setup(t, [openaiText('First answer.'), openaiText('Second answer.')]);
  const a = await connect({ label: 'Service A' });
  const b = await connect({ label: 'Service B', model: 'other-model' });
  assert.notEqual(a.id, b.id);
  await kit.call('PUT', 'models/' + a.id + '/key', { key: KEY });
  await kit.call('PUT', 'models/' + b.id + '/key', { key: OTHER });
  const { sessions } = await kit.call('POST', 'sessions', { projectId: project.id, mode: 'auto-edit', isolate: true, prompt: 'Compare',
    agents: [{ provider: a.id }, { provider: b.id }] });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].groupId, sessions[1].groupId);
  for (const session of sessions) await kit.until(session.id, idle);
  const used = api.chats().map(request => request.headers.authorization).sort();
  assert.deepEqual(used, ['Bearer ' + KEY, 'Bearer ' + OTHER].sort());
  assert.deepEqual(api.chats().map(request => request.body.model).sort(), ['deepseek-chat', 'other-model']);
});

test('Test lists the models, and tells a wrong key from an unreachable host from a missing list', async t => {
  const { api, kit, connect } = await setup(t, [], { list: { models: ['deepseek-chat', 'deepseek-reasoner'] } });
  const created = await connect();
  assert.deepEqual(await kit.call('POST', 'models/' + created.id + '/test', {}), { ok: false, error: 'Add a key first.' });
  await kit.call('PUT', 'models/' + created.id + '/key', { key: KEY });

  const good = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.deepEqual(good, { ok: true, models: ['deepseek-chat', 'deepseek-reasoner'] });
  const listed = api.requests.at(-1);
  assert.equal(listed.method, 'GET');
  assert.equal(listed.path, '/v1/models');
  assert.equal(listed.headers.authorization, 'Bearer ' + KEY);

  api.state.list = { status: 401, message: 'Invalid key ' + KEY };
  const rejected = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.equal(rejected.ok, false);
  assert.equal(rejected.kind, 'auth');
  assert.match(rejected.error, /rejected the key \(401\)/);
  assert.ok(!rejected.error.includes(KEY), 'an echoed key is redacted');

  api.state.list = { status: 404, message: 'not found' };
  const none = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.equal(none.kind, 'no-list');
  assert.match(none.error, /Could not list models/);
  assert.doesNotMatch(none.error, /key/i, 'a missing list is not blamed on the key');

  api.state.list = { status: 200, body: { hello: 'world' } };
  assert.equal((await kit.call('POST', 'models/' + created.id + '/test', {})).kind, 'no-list');

  // A port nobody listens on.
  const closed = createServer();
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const moved = await kit.call('PATCH', 'models/' + created.id, { baseUrl: 'http://127.0.0.1:' + port + '/v1' });
  assert.equal(moved.keyRemoved, true, 'a new port is a different service');
  await kit.call('PUT', 'models/' + created.id + '/key', { key: KEY });
  const down = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.equal(down.ok, false);
  assert.equal(down.kind, 'unreachable');
  assert.match(down.error, /Nothing is listening/);

  // Anthropic-format services list models at /v1/models.
  const claude = await connect({ preset: 'custom-anthropic', baseUrl: api.url, model: 'm' });
  await kit.call('PUT', 'models/' + claude.id + '/key', { key: KEY });
  api.state.list = { models: ['claude-x'] };
  assert.deepEqual(await kit.call('POST', 'models/' + claude.id + '/test', {}), { ok: true, models: ['claude-x'] });
  assert.equal(api.requests.at(-1).path, '/v1/models');
  assert.equal(api.requests.at(-1).headers['x-api-key'], KEY);
});

test('Test does not follow a redirect with the key attached', async t => {
  const { kit, connect } = await setup(t);
  const trap = await mockApi(t);
  const redirector = createServer((request, response) => { response.writeHead(302, { location: trap.url + '/v1/models' }); response.end(); });
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { redirector.closeAllConnections(); redirector.close(resolve); }));
  const created = await connect({ baseUrl: 'http://127.0.0.1:' + redirector.address().port + '/v1' });
  await kit.call('PUT', 'models/' + created.id + '/key', { key: KEY });
  const result = await kit.call('POST', 'models/' + created.id + '/test', {});
  assert.equal(result.ok, false);
  assert.match(result.error, /redirected/);
  assert.equal(trap.requests.length, 0);
});

test('an upstream error that echoes the key is shown without it', async t => {
  const { kit, connect, run } = await setup(t, [{ status: 401, message: entry => 'Incorrect API key provided: ' + entry.headers.authorization.slice(7) + '.' }]);
  const created = await connect();
  await kit.call('PUT', 'models/' + created.id + '/key', { key: KEY });
  const session = await run(created.id, 'Hello');
  const view = await kit.until(session.id, v => v.session.status === 'error');
  const message = view.items.at(-1).text;
  assert.match(message, /401/);
  assert.match(message, /Incorrect API key provided/);
  assert.ok(!message.includes(KEY));
  kit.app.store.flush();
  assert.deepEqual(filesUnder(kit.home).filter(file => readFileSync(file, 'utf8').includes(KEY)), [join(kit.home, 'secrets.json')]);
});

test('removing a connection removes its key', async t => {
  const { kit, connect, provider } = await setup(t);
  const a = await connect();
  const b = await connect({ label: 'Second' });
  await kit.call('PUT', 'models/' + a.id + '/key', { key: KEY });
  await kit.call('PUT', 'models/' + b.id + '/key', { key: OTHER });
  const file = join(kit.home, 'secrets.json');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), [a.id, b.id].sort());

  await kit.call('DELETE', 'models/' + a.id);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), [b.id]);
  assert.ok(!readFileSync(file, 'utf8').includes(KEY));
  assert.equal(await provider(a.id), undefined);
  assert.equal((await kit.call('GET', 'models')).connections.length, 1);
  await refuses(kit.call('DELETE', 'models/' + a.id), 404);
  // A new connection with the same name does not inherit the old key.
  const again = await connect();
  assert.equal(again.keySource, 'none');
});

test('the catalogue comes with the connections, and memory and skills are served', async t => {
  const { kit } = await setup(t);
  const data = await kit.call('GET', 'models');
  assert.ok(data.groups.includes('Gateways'));
  assert.ok(data.catalog.some(entry => entry.id === 'openrouter'));
  assert.deepEqual(data.connections, []);

  assert.equal((await kit.call('GET', 'sutra/memory')).text, '');
  await kit.call('PUT', 'sutra/memory', { text: '- The user prefers tabs.\n' });
  assert.equal(readFileSync(join(kit.home, 'memory.md'), 'utf8'), '- The user prefers tabs.\n');
  assert.equal((await kit.call('GET', 'sutra/memory')).text, '- The user prefers tabs.\n');
  await refuses(kit.call('PUT', 'sutra/memory', { text: 'x'.repeat(8001) }));
  await refuses(kit.call('PUT', 'sutra/memory', { text: 5 }));

  assert.deepEqual((await kit.call('GET', 'sutra/skills')).skills, []);
  mkdirSync(join(kit.home, 'skills', 'release'), { recursive: true });
  writeFileSync(join(kit.home, 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: How to cut a release.\n---\nSteps\n');
  const { skills, dir } = await kit.call('GET', 'sutra/skills');
  assert.equal(dir, join(kit.home, 'skills'));
  assert.deepEqual(skills, [{ name: 'release', description: 'How to cut a release.', path: join(kit.home, 'skills', 'release', 'SKILL.md') }]);
});

test('bad input is turned away with a 400', async t => {
  const { kit, connect } = await setup(t);
  const created = await connect();
  const bad = [
    ['POST', 'models', { preset: 'no-such-service' }],
    ['POST', 'models', {}],
    ['POST', 'models', { preset: 'openai', baseUrl: 'file:///etc/passwd' }],
    ['POST', 'models', { preset: 'openai', baseUrl: 'ftp://example.com/v1' }],
    ['POST', 'models', { preset: 'openai', baseUrl: 'https://user:secret@example.com/v1' }],
    ['POST', 'models', { preset: 'openai', baseUrl: 'https://example.com/' + 'a'.repeat(400) }],
    ['POST', 'models', { preset: 'openai', label: 'x'.repeat(61) }],
    ['POST', 'models', { preset: 'openai', model: 'x'.repeat(201) }],
    ['POST', 'models', { preset: 'openai', model: 'two\nlines' }],
    ['POST', 'models', { preset: 'openai', api: 'soap' }],
    ['POST', 'models', { preset: 'openai', auth: 'magic' }],
    ['POST', 'models', { preset: 'openai', keyVar: 'not a name' }],
    ['POST', 'models', { preset: 'openai', enabled: 'yes' }],
    ['POST', 'models', { preset: ['openai'] }],
    ['PATCH', 'models/' + created.id, { baseUrl: 'javascript:alert(1)' }],
    ['PATCH', 'models/' + created.id, { label: '' }],
    ['PUT', 'models/' + created.id + '/key', {}],
    ['PUT', 'models/' + created.id + '/key', { key: '   ' }],
    ['PUT', 'models/' + created.id + '/key', { key: 'has space inside' }],
    ['PUT', 'models/' + created.id + '/key', { key: 'k'.repeat(2001) }],
    ['PUT', 'models/' + created.id + '/key', { key: 42 }]
  ];
  for (const [method, path, body] of bad) await refuses(kit.call(method, path, body), 400).catch(error => { error.message = method + ' ' + path + ' ' + JSON.stringify(body).slice(0, 80) + ': ' + error.message; throw error; });
  for (const id of ['nope', 'm-missing', '../state', 'm-' + 'a'.repeat(60)]) {
    await refuses(kit.call('PATCH', 'models/' + encodeURIComponent(id), { label: 'x' }), 404);
    await refuses(kit.call('PUT', 'models/' + encodeURIComponent(id) + '/key', { key: KEY }), 404);
    await refuses(kit.call('POST', 'models/' + encodeURIComponent(id) + '/test', {}), 404);
  }
  // Nothing from the rejected requests was kept.
  assert.equal((await kit.call('GET', 'models')).connections.length, 1);
  assert.ok(!existsSync(join(kit.home, 'secrets.json')));
});
