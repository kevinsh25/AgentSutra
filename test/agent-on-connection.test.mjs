// Claude Code and Codex started on a saved model connection. The programs are stand-ins
// (test/fake-agent-cli.mjs) that record how they were started; no network and no real tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

const fake = fileURLToPath(new URL('./fake-agent-cli.mjs', import.meta.url));
const KEY_A = 'sk-conn-A-SECRET-111111';
const KEY_B = 'sk-conn-B-SECRET-222222';
const AMBIENT = { ANTHROPIC_AUTH_TOKEN: 'AMBIENT-ANTHROPIC-TOKEN-333', ANTHROPIC_API_KEY: 'AMBIENT-ANTHROPIC-APIKEY-444', CLAUDE_CODE_OAUTH_TOKEN: 'AMBIENT-OAUTH-555',
  OPENAI_API_KEY: 'AMBIENT-OPENAI-666', OTHER_SERVICE_KEY: 'ENV-KEY-OF-ANOTHER-CONNECTION-777' };
const failed = view => view.session.status === 'error';

// The program environment of the process under test is changed for one test and put back after it.
function ambient(t, values) {
  const before = {};
  for (const [name, value] of Object.entries(values)) { before[name] = process.env[name]; process.env[name] = value; }
  cleanup(t, () => { for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
}

async function setup(t) {
  // Folders first: clean-up runs last-in first-out, and on Windows a folder cannot be removed while an agent started in it is alive.
  const repo = tempRepo(t), dir = tempDir(t);
  const kit = await startApp(t);
  const logs = { claude: join(dir, 'claude.log'), codex: join(dir, 'codex.log') };
  await kit.call('PUT', 'settings', { agents: {
    claude: { command: process.execPath, args: [fake, 'claude', logs.claude] },
    codex: { command: process.execPath, args: [fake, 'codex', logs.codex], appServer: true }
  } });
  const project = await kit.call('POST', 'projects', { path: repo });
  const entries = name => existsSync(logs[name]) ? readFileSync(logs[name], 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const connect = async (body, key = KEY_A) => {
    const created = await kit.call('POST', 'models', { preset: body.api === 'openai' ? 'custom-openai' : 'custom-anthropic', label: 'Service', model: 'the-model', ...body });
    if (key) await kit.call('PUT', 'models/' + created.id + '/key', { key });
    return created;
  };
  const providers = async () => (await kit.call('GET', 'state')).providers;
  const begin = async (provider, prompt = 'hello', extra = {}) => (await kit.start(project.id, prompt, { agents: [{ provider }], mode: 'full', isolate: false, ...extra }))[0];
  const send = (session, text = 'again') => kit.call('POST', 'sessions/' + session.id + '/messages', { text });
  return { ...kit, entries, connect, providers, begin, send, home: kit.home };
}

// Everything on disk and in every reply the browser can ask for, except the file that holds saved keys.
function textFiles(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...textFiles(path));
    else if (name !== 'secrets.json') found.push([path, readFileSync(path, 'utf8')]);
  }
  return found;
}
async function assertNoKey(kit, session, ...keys) {
  const replies = JSON.stringify([await kit.call('GET', 'state'), await kit.call('GET', 'models'), await kit.call('GET', 'sessions/' + session.id)]);
  for (const key of keys) {
    assert.ok(!replies.includes(key), 'a reply contains the key');
    for (const [path, text] of textFiles(kit.home)) assert.ok(!text.includes(key), path + ' contains the key');
  }
}

test('Claude Code and Codex on a connection are off by default and offered only for the matching API format', async t => {
  const { connect, providers, call } = await setup(t);
  const anthropic = await connect({ api: 'anthropic', baseUrl: 'http://127.0.0.1:9' });
  const openai = await connect({ api: 'openai', baseUrl: 'http://127.0.0.1:9/v1' }, KEY_B);
  assert.equal(anthropic.agentTool, false);
  assert.ok(!(await providers()).some(p => /-(claude|codex)$/.test(p.id)), 'nothing extra is offered until a connection opts in');

  await call('PATCH', 'models/' + anthropic.id, { agentTool: true });
  await call('PATCH', 'models/' + openai.id, { agentTool: true });
  const list = await providers();
  const claude = list.find(p => p.id === anthropic.id + '-claude'), codex = list.find(p => p.id === openai.id + '-codex');
  assert.match(claude.label, /^Claude Code on Service · the-model$/);
  assert.match(codex.label, /^Codex on Service · the-model$/);
  assert.equal(claude.available, true);
  assert.equal(codex.available, true);
  assert.ok(!list.some(p => p.id === anthropic.id + '-codex' || p.id === openai.id + '-claude'), 'an Anthropic-format connection offers Claude Code only, an OpenAI-format one Codex only');
  assert.ok(list.some(p => p.id === anthropic.id && p.kind === 'sutra'), 'the built-in agent on the connection is still there');

  await call('PATCH', 'models/' + anthropic.id, { agentTool: false });
  assert.ok(!(await providers()).some(p => p.id === anthropic.id + '-claude'));
  await assert.rejects(call('PATCH', 'models/' + anthropic.id, { agentTool: 'yes' }), /400/);
});

test('a derived agent needs a key of its own: the Anthropic sign-in does not count', async t => {
  ambient(t, { ANTHROPIC_AUTH_TOKEN: AMBIENT.ANTHROPIC_AUTH_TOKEN });
  const { connect, providers } = await setup(t);
  const first = await connect({ api: 'anthropic', baseUrl: 'https://api.anthropic.com', agentTool: true }, '');
  const list = await providers();
  assert.equal(list.find(p => p.id === first.id).available, true, 'the built-in agent may use the sign-in for the first-party address');
  const derived = list.find(p => p.id === first.id + '-claude');
  assert.equal(derived.available, false);
  assert.match(derived.reason, /Add a key/);
});

test('Claude Code gets the connection\'s key, address and model, and nothing else that is a credential', async t => {
  ambient(t, AMBIENT);
  const kit = await setup(t);
  const a = await kit.connect({ api: 'anthropic', baseUrl: 'http://127.0.0.1:9/', model: 'service-model-a', agentTool: true });
  await kit.connect({ api: 'anthropic', label: 'Other', baseUrl: 'http://127.0.0.1:10', keyVar: 'OTHER_SERVICE_KEY' }, KEY_B);
  const session = await kit.begin(a.id + '-claude', 'say hello');
  const view = await kit.until(session.id, idle);
  assert.match(view.items.find(item => item.type === 'assistant').text, /stand-in heard: say hello/);
  assert.equal(view.session.activeModel, 'service-model-a');

  const [start] = kit.entries('claude').filter(entry => entry.event === 'start');
  assert.equal(start.env.ANTHROPIC_API_KEY, KEY_A);
  assert.equal(start.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9', 'the address as saved, without the trailing slash');
  assert.equal(start.env.ANTHROPIC_MODEL, 'service-model-a');
  assert.equal(start.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'OTHER_SERVICE_KEY']) assert.ok(!(name in start.env), name + ' was passed on');
  const everything = JSON.stringify(start.env);
  for (const secret of [...Object.values(AMBIENT), KEY_B]) assert.ok(!everything.includes(secret), 'another credential reached the child');

  const line = start.argv.join(' ');
  assert.ok(!line.includes(KEY_A), 'the key is not on the command line');
  assert.ok(start.argv.includes('--setting-sources='));
  const settings = JSON.parse(start.argv[start.argv.indexOf('--settings') + 1]);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9', 'settings files cannot move the address');
  assert.equal(settings.env.ANTHROPIC_MODEL, 'service-model-a');
  assert.ok(!JSON.stringify(settings).includes(KEY_A));
  assert.ok(!start.argv.includes('--model'), 'the model comes from the connection');
  await assertNoKey(kit, session, KEY_A, KEY_B, ...Object.values(AMBIENT));
});

test('Codex gets the key only in its environment, and a custom provider on the command line', async t => {
  ambient(t, AMBIENT);
  const kit = await setup(t);
  const openai = await kit.connect({ api: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'service-model-c', agentTool: true });
  await kit.connect({ api: 'openai', label: 'Other', baseUrl: 'http://127.0.0.1:10/v1', keyVar: 'OTHER_SERVICE_KEY' }, KEY_B);
  const session = await kit.begin(openai.id + '-codex', 'say hello');
  const view = await kit.until(session.id, idle);
  assert.match(view.items.find(item => item.type === 'assistant').text, /stand-in heard: say hello/);

  const [start] = kit.entries('codex').filter(entry => entry.event === 'start');
  assert.equal(start.env.AGENTSUTRA_MODEL_KEY, KEY_A);
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OTHER_SERVICE_KEY']) assert.ok(!(name in start.env), name + ' was passed on');
  const line = start.argv.join(' ');
  assert.ok(!line.includes(KEY_A) && !line.includes(KEY_B), 'no key on the command line');
  assert.match(line, /model_provider="agentsutra"/);
  assert.match(line, /model_providers\.agentsutra=\{[^}]*base_url="http:\/\/127\.0\.0\.1:9\/v1"[^}]*wire_api="responses"/);
  assert.match(line, /env_key="AGENTSUTRA_MODEL_KEY"/, 'only the name of the variable is given');
  assert.match(line, /web_search="disabled"/);
  const thread = kit.entries('codex').find(entry => entry.method === 'thread/start');
  assert.equal(thread.params.model, 'service-model-c');
  await assertNoKey(kit, session, KEY_A, KEY_B, ...Object.values(AMBIENT));
});

test('a connection that needs no key starts Codex without one, and the Azure style sends the key as a header variable', async t => {
  const kit = await setup(t);
  const local = await kit.connect({ api: 'openai', baseUrl: 'http://127.0.0.1:9/v1', auth: 'none', agentTool: true }, '');
  let session = await kit.begin(local.id + '-codex');
  await kit.until(session.id, idle);
  const [first] = kit.entries('codex').filter(entry => entry.event === 'start');
  assert.ok(!('AGENTSUTRA_MODEL_KEY' in first.env));
  assert.ok(!first.argv.join(' ').includes('env_key'));

  const azure = await kit.connect({ api: 'openai', baseUrl: 'http://127.0.0.1:9/openai/v1', auth: 'api-key', agentTool: true }, KEY_B);
  session = await kit.begin(azure.id + '-codex');
  await kit.until(session.id, idle);
  const second = kit.entries('codex').filter(entry => entry.event === 'start')[1];
  assert.equal(second.env.AGENTSUTRA_MODEL_KEY, KEY_B);
  assert.match(second.argv.join(' '), /env_http_headers=\{"api-key"="AGENTSUTRA_MODEL_KEY"\}/);
  assert.ok(!second.argv.join(' ').includes('env_key='));
});

for (const tool of ['claude', 'codex']) {
  const api = tool === 'claude' ? 'anthropic' : 'openai';
  const base = tool === 'claude' ? 'http://127.0.0.1:9' : 'http://127.0.0.1:9/v1';
  const sent = kit => kit.entries(tool).filter(entry => entry.event === 'message' || (entry.event === 'request' && entry.method === 'turn/start')).length;
  const started = kit => kit.entries(tool).filter(entry => entry.event === 'start').length;

  for (const [name, change, expected] of [
    ['is turned off', kit => kit.call('PATCH', 'models/' + kit.id, { enabled: false }), /turned off under Models/],
    ['loses the Claude Code or Codex option', kit => kit.call('PATCH', 'models/' + kit.id, { agentTool: false }), /turned off under Models/],
    ['is removed', kit => kit.call('DELETE', 'models/' + kit.id), /was removed/],
    ['changes its API format', kit => kit.call('PATCH', 'models/' + kit.id, { api: api === 'anthropic' ? 'openai' : 'anthropic' }), /can no longer run/],
    ['moves to another address, which removes the key', kit => kit.call('PATCH', 'models/' + kit.id, { baseUrl: 'http://localhost:9' + (api === 'openai' ? '/v1' : '') }), /No key is set/]
  ]) {
    test(`a ${tool} session stops before anything is sent when its connection ${name}`, async t => {
      const kit = await setup(t);
      const connection = await kit.connect({ api, baseUrl: base, agentTool: true });
      kit.id = connection.id;
      const session = await kit.begin(connection.id + '-' + tool);
      await kit.until(session.id, idle);
      const [messages, processes] = [sent(kit), started(kit)];
      assert.equal(messages, 1);

      await change(kit);
      await kit.send(session);
      const view = await kit.until(session.id, failed);
      assert.match(view.items.at(-1).text, expected);
      assert.equal(sent(kit), messages, 'the running program was not given the message');
      assert.equal(started(kit), processes, 'and no new program was started');
      await assertNoKey(kit, session, KEY_A);
    });
  }

  test(`${tool}: a new address with a new key restarts the program with only the new key`, async t => {
    const kit = await setup(t);
    const connection = await kit.connect({ api, baseUrl: base, agentTool: true });
    const session = await kit.begin(connection.id + '-' + tool);
    await kit.until(session.id, idle);
    const moved = await kit.call('PATCH', 'models/' + connection.id, { baseUrl: 'http://localhost:9' + (api === 'openai' ? '/v1' : '') });
    assert.equal(moved.keyRemoved, true);
    await kit.call('PUT', 'models/' + connection.id + '/key', { key: KEY_B });
    await kit.send(session);
    await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
    const starts = kit.entries(tool).filter(entry => entry.event === 'start');
    assert.equal(starts.length, 2, 'a changed key and address start a new process');
    const env = JSON.stringify(starts[1].env), line = starts[1].argv.join(' ');
    assert.ok(env.includes(KEY_B) && !env.includes(KEY_A));
    assert.ok((env + line).includes('localhost:9') && !(env + line).includes('127.0.0.1:9'), 'the new address, not the old one');
    assert.ok(!line.includes(KEY_A) && !line.includes(KEY_B));
    await assertNoKey(kit, session, KEY_A, KEY_B);
  });

  test(`${tool}: an unchanged connection keeps one program for the whole session`, async t => {
    const kit = await setup(t);
    const connection = await kit.connect({ api, baseUrl: base, agentTool: true });
    const session = await kit.begin(connection.id + '-' + tool);
    await kit.until(session.id, idle);
    await kit.send(session);
    await kit.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
    assert.equal(started(kit), 1);
    assert.equal(sent(kit), 2);
  });

  test(`${tool}: a service that repeats the key in an error does not get it into the transcript`, async t => {
    const kit = await setup(t);
    const connection = await kit.connect({ api, baseUrl: base, agentTool: true });
    const session = await kit.begin(connection.id + '-' + tool, 'please leak');
    const view = await kit.until(session.id, failed);
    const message = view.items.find(item => item.type === 'error').text;
    assert.match(message, /\[key hidden\]/);
    assert.ok(!message.includes(KEY_A));
    await assertNoKey(kit, session, KEY_A);
  });
}

test('a session on a derived agent whose option was turned off gets a clear message when it is reopened', async t => {
  const kit = await setup(t);
  const connection = await kit.connect({ api: 'anthropic', baseUrl: 'http://127.0.0.1:9', agentTool: true });
  const session = await kit.begin(connection.id + '-claude');
  await kit.until(session.id, idle);
  await kit.call('PATCH', 'models/' + connection.id, { agentTool: false });
  await kit.app.hub.shutdown();          // the program is gone, so the next message opens the agent again
  await kit.send(session);
  const view = await kit.until(session.id, failed);
  assert.match(view.items.at(-1).text, /no longer offered/);
  assert.equal(kit.entries('claude').filter(entry => entry.event === 'start').length, 1);
});
