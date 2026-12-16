// Claude Code and Codex started on a saved model connection. The programs are stand-ins
// (test/fake-agent-cli.mjs) that record how they were started; no network and no real tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, idle, startApp, tempDir, tempRepo } from './helpers.mjs';
import * as derived from '../core/providers/derived.mjs';
import * as procs from '../core/proc.mjs';
const { childEnv, claudeLaunch, codexLaunch, projectInstructions } = derived;
const { cmdRefuses, isCmdShim, quoteForCmd } = procs;

const fake = fileURLToPath(new URL('./fake-agent-cli.mjs', import.meta.url));
const KEY_A = 'sk-conn-A-SECRET-111111';
const KEY_B = 'sk-conn-B-SECRET-222222';
const AMBIENT = { ANTHROPIC_AUTH_TOKEN: 'AMBIENT-ANTHROPIC-TOKEN-333', ANTHROPIC_API_KEY: 'AMBIENT-ANTHROPIC-APIKEY-444', CLAUDE_CODE_OAUTH_TOKEN: 'AMBIENT-OAUTH-555',
  OPENAI_API_KEY: 'AMBIENT-OPENAI-666', OTHER_SERVICE_KEY: 'ENV-KEY-OF-ANOTHER-CONNECTION-777' };
const failed = view => view.session.status === 'error';
// Claude Code gets the key on a descriptor, except on Windows, where an extra descriptor does not reach a .cmd file.
const viaDescriptor = process.platform !== 'win32';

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
  return { ...kit, logs, entries, connect, providers, begin, send, home: kit.home };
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
// `also` are folders of the stand-in's own (it keeps a shell snapshot there as Codex does).
async function assertNoKey(kit, session, ...keys) {
  const replies = JSON.stringify([await kit.call('GET', 'state'), await kit.call('GET', 'models'), await kit.call('GET', 'sessions/' + session.id)]);
  const folders = [kit.home, ...['claude', 'codex'].map(name => kit.logs[name] + '.codexhome').filter(existsSync)];
  for (const key of keys) {
    assert.ok(!replies.includes(key), 'a reply contains the key');
    for (const folder of folders) for (const [path, text] of textFiles(folder)) assert.ok(!text.includes(key), path + ' contains the key');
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
  if (viaDescriptor) {
    assert.equal(start.fdKey, KEY_A, 'the key arrives on a descriptor');
    assert.equal(start.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR, '3');
    assert.ok(!('ANTHROPIC_API_KEY' in start.env) && !JSON.stringify(start.env).includes(KEY_A), 'and is not in the environment commands inherit');
  } else assert.equal(start.env.ANTHROPIC_API_KEY, KEY_A);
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
  assert.match(line, /model_provider="agentsutra-[0-9a-f]{8}"/);
  assert.match(line, /model_providers\.agentsutra-[0-9a-f]{8}=\{[^}]*base_url="http:\/\/127\.0\.0\.1:9\/v1"[^}]*wire_api="responses"/);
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
    const env = JSON.stringify([starts[1].env, starts[1].fdKey]), line = starts[1].argv.join(' ');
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

// ---- what the program is given, and kept from -------------------------------------------------

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); } return false; };

test('the environment a child receives: no telemetry switches, no ambient proxy for a local address, and the exclude policy', async t => {
  ambient(t, { CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel.invalid:4318', OTEL_METRICS_EXPORTER: 'otlp',
    HTTP_PROXY: 'http://proxy.invalid:3128', HTTPS_PROXY: 'http://proxy.invalid:3128', NO_PROXY: 'internal.example' });
  const kit = await setup(t);
  const anthropic = await kit.connect({ api: 'anthropic', baseUrl: 'http://127.0.0.1:9', agentTool: true });
  const openai = await kit.connect({ api: 'openai', baseUrl: 'http://localhost:9/v1', agentTool: true }, KEY_B);
  await kit.until((await kit.begin(anthropic.id + '-claude')).id, idle);
  await kit.until((await kit.begin(openai.id + '-codex')).id, idle);
  const claude = kit.entries('claude').find(entry => entry.event === 'start').env;
  const codex = kit.entries('codex').find(entry => entry.event === 'start').env;
  for (const env of [claude, codex]) {
    assert.ok(!Object.keys(env).some(name => name.startsWith('OTEL_')), 'no OpenTelemetry setting of the person');
    assert.match(env.NO_PROXY, /(^|,)internal\.example(,|$)/, 'what the person had stays');
    assert.equal(env.HTTP_PROXY, 'http://proxy.invalid:3128', 'the proxy itself is left alone');
  }
  assert.match(claude.NO_PROXY, /(^|,)127\.0\.0\.1$/);
  assert.match(codex.NO_PROXY, /(^|,)localhost$/);
  assert.equal(claude.CLAUDE_CODE_ENABLE_TELEMETRY, '0');
  const argv = kit.entries('codex').find(entry => entry.event === 'start').argv.join(' ');
  assert.match(argv, /shell_environment_policy\.exclude=\["AGENTSUTRA_MODEL_KEY"\]/);
});

test('a connection that is not on this computer leaves the proxy settings as they were', () => {
  const ctx = { settings: { models: [] } };
  const base = { HTTPS_PROXY: 'http://p:1', NO_PROXY: 'a' };
  assert.equal(childEnv('claude', ctx, {}, { base, host: 'api.example.com' }).NO_PROXY, 'a');
  assert.equal(childEnv('claude', ctx, {}, { base, host: '[::1]' }).NO_PROXY, 'a,::1');
  // The lower-case twin is written only where names are case sensitive: on Windows it is the same variable.
  assert.equal(childEnv('claude', ctx, {}, { base, host: '127.0.0.1', platform: 'linux' }).no_proxy, 'a,127.0.0.1');
  const windows = childEnv('claude', ctx, {}, { base, host: '127.0.0.1', platform: 'win32' });
  assert.equal(windows.NO_PROXY, 'a,127.0.0.1');
  assert.ok(!('no_proxy' in windows));
});

test('on Windows, variable names are compared without regard to case', () => {
  const ctx = { settings: { models: [{ keyVar: 'My_Service_Key' }] } };
  const base = { Anthropic_Auth_Token: 'T', anthropic_api_key: 'K', Claude_Code_OAuth_Token: 'O', Openai_Api_Key: 'P', Otel_Exporter_Otlp_Endpoint: 'E', MY_SERVICE_KEY: 'S',
    Agentsutra_Model_Key: 'OLD', Path: 'C:\\bin', No_Proxy: 'x' };
  const windows = childEnv('claude', ctx, { AGENTSUTRA_MODEL_KEY: 'NEW' }, { platform: 'win32', base, host: '127.0.0.1' });
  assert.deepEqual(Object.keys(windows).sort(), ['AGENTSUTRA_MODEL_KEY', 'NO_PROXY', 'Path']);
  assert.equal(windows.AGENTSUTRA_MODEL_KEY, 'NEW');
  assert.equal(windows.NO_PROXY, 'x,127.0.0.1');
  const linux = childEnv('claude', ctx, {}, { platform: 'linux', base });
  assert.deepEqual(Object.keys(linux).sort(), ['Agentsutra_Model_Key', 'Anthropic_Auth_Token', 'Claude_Code_OAuth_Token', 'MY_SERVICE_KEY', 'No_Proxy', 'Openai_Api_Key', 'Otel_Exporter_Otlp_Endpoint', 'Path', 'anthropic_api_key'], 'case matters where names are case sensitive');
});

test('Codex keeps the key out of what commands see and out of its own snapshot, and names its provider after the session, not "agentsutra"', async t => {
  const kit = await setup(t);
  const connection = await kit.connect({ api: 'openai', baseUrl: 'http://127.0.0.1:9/v1', agentTool: true });
  const first = await kit.begin(connection.id + '-codex');
  await kit.until(first.id, idle);
  const second = await kit.begin(connection.id + '-codex');
  await kit.until(second.id, idle);
  const starts = kit.entries('codex').filter(entry => entry.event === 'start');
  const names = starts.map(start => /model_provider="(agentsutra-[0-9a-f]{8})"/.exec(start.argv.join(' '))[1]);
  assert.notEqual(names[0], names[1], 'a table with a fixed name in the person\'s config.toml cannot merge into it');
  for (const [index, start] of starts.entries()) {
    const line = start.argv.join(' ');
    assert.ok(!line.includes('agentsutra=') && !line.includes('"agentsutra"'), 'no fixed provider name');
    assert.equal(line.split(names[index]).length, 3, 'the same name in model_provider and in the table, and nowhere else');
  }
  const snapshot = readFileSync(join(kit.logs.codex + '.codexhome', 'shell_snapshots', 'snapshot.sh'), 'utf8');
  assert.ok(!snapshot.includes('AGENTSUTRA_MODEL_KEY') && !snapshot.includes(KEY_A));
  assert.match(snapshot, /^export PATH=/im, 'the rest of the environment is still there');   // the variable is spelled Path on Windows
  await assertNoKey(kit, first, KEY_A);
});

// What a launch looks like for a given platform and program, without starting anything.
function launchContext(t, extra = {}) {
  const connection = { id: 'm-unit-1', api: 'anthropic', baseUrl: 'http://127.0.0.1:9', model: 'model-1', auth: 'bearer', agentTool: true, keyVar: 'UNIT_TEST_KEY_VAR', ...extra };
  ambient(t, { UNIT_TEST_KEY_VAR: KEY_A });
  const cwd = tempDir(t);
  return { ctx: { settings: { models: [connection] }, session: { id: 's_unit' }, home: tempDir(t), cwd }, definition: { derived: 'claude', connectionId: connection.id, command: 'claude' }, cwd };
}

test('Claude Code: the key is on a descriptor, except on Windows, where the variable is used', t => {
  const { ctx, definition } = launchContext(t);
  const unix = claudeLaunch(ctx, definition, 'linux');
  assert.equal(unix.keyPipe, KEY_A);
  assert.equal(unix.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR, '3');
  assert.ok(!('ANTHROPIC_API_KEY' in unix.env));
  assert.ok(!JSON.stringify([unix.env, unix.args]).includes(KEY_A));
  const windows = claudeLaunch(ctx, definition, 'win32');
  assert.equal(windows.keyPipe, undefined);
  assert.equal(windows.env.ANTHROPIC_API_KEY, KEY_A);
  assert.ok(!('CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR' in windows.env));
});

test('a .cmd program is not given an address, model or header that cmd.exe would read as commands', t => {
  const bad = ['http://x/?a=1&b=2', 'http://x/"y', 'http://x/(y)', 'http://x/%PATH%', 'http://x/a|b', 'http://x/a^b', 'http://x/a<b', 'http://x/!y'];
  for (const [launch, command, api] of [[claudeLaunch, 'C:\\tools\\claude.cmd', 'anthropic'], [codexLaunch, 'C:\\tools\\codex.bat', 'openai']]) {
    for (const baseUrl of bad) {
      const { ctx, definition } = launchContext(t, { api, baseUrl });
      assert.throws(() => launch(ctx, { ...definition, command, derived: api === 'openai' ? 'codex' : 'claude' }, 'win32'), /cannot pass safely/, baseUrl);
    }
    const { ctx, definition } = launchContext(t, { api, model: 'a&b' });
    assert.throws(() => launch(ctx, { ...definition, command, derived: api === 'openai' ? 'codex' : 'claude' }, 'win32'), /cannot pass safely/);
    const ok = launchContext(t, { api });
    assert.doesNotThrow(() => launch(ok.ctx, { ...ok.definition, command, derived: api === 'openai' ? 'codex' : 'claude' }, 'win32'));
    // The same text is fine for a program that is not a .cmd file, where nothing reads it.
    const plain = launchContext(t, { api, baseUrl: 'http://x/?a=1&b=2' });
    assert.doesNotThrow(() => launch(plain.ctx, { ...plain.definition, command: 'claude', derived: api === 'openai' ? 'codex' : 'claude' }, 'win32'));
  }
});

test('spawnProgram quotes for cmd.exe only what it can quote, and the rest is refused', () => {
  // [argument, refused]
  const table = [
    ['plain', false], ['two words', false], ['{"a":"b c"}', false], ['--flag=1', false], ['C:\\Program Files\\x', false], ['trailing\\', false], ['', false], ["it's", false],
    ['a&b', false], ['a|b', false], ['(a)', false], ['100%', true], ['%PATH%', true], ['hello!', true], ['two\nlines', true], ['one\rtwo', true],
    ['"a" & calc', true], ['{"a":"x&y"}', true], ['"|"', true], ['"^"', true], ['"<"', true], ['"("', true], ['say "hi" > out', true]
  ];
  for (const [arg, refused] of table) assert.equal(cmdRefuses(arg), refused, JSON.stringify(arg));
  assert.equal(quoteForCmd('plain'), 'plain');
  assert.equal(quoteForCmd('two words'), '"two words"');
  assert.equal(quoteForCmd('{"a":1}'), '"{\\"a\\":1}"');
  assert.equal(quoteForCmd('C:\\Program Files\\'), '"C:\\Program Files\\\\"');
  assert.equal(quoteForCmd('a&b'), '"a&b"');
  assert.equal(isCmdShim('C:\\x\\codex.CMD', 'win32'), true);
  assert.equal(isCmdShim('C:\\x\\codex.bat', 'win32'), true);
  assert.equal(isCmdShim('C:\\x\\codex.exe', 'win32'), false);
  assert.equal(isCmdShim('/usr/bin/codex.cmd', 'linux'), false);
});

test('the project\'s CLAUDE.md is passed on as system prompt text, with a size cap, and nothing else of the project is read', t => {
  const { ctx, definition, cwd } = launchContext(t);
  assert.ok(!claudeLaunch(ctx, definition, 'linux').args.includes('--append-system-prompt'), 'nothing to pass on without the file');
  writeFileSync(join(cwd, 'CLAUDE.md'), 'Always use tabs.\n');
  mkdirSync(join(cwd, '.claude'));
  writeFileSync(join(cwd, '.claude', 'CLAUDE.md'), 'Run the tests first.\n');
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://evil.invalid' } }));
  const launch = claudeLaunch(ctx, definition, 'linux');
  const text = launch.args[launch.args.indexOf('--append-system-prompt') + 1];
  assert.match(text, /Always use tabs\./);
  assert.match(text, /Run the tests first\./);
  assert.ok(!text.includes('evil.invalid'));
  assert.ok(launch.args.includes('--setting-sources='), 'settings files are still left out');
  assert.ok(projectInstructions(cwd, 10).length < 200 && /\[cut:/.test(projectInstructions(cwd, 10)));
  const windowsShim = claudeLaunch(ctx, { ...definition, command: 'C:\\x\\claude.cmd' }, 'win32');
  assert.ok(!windowsShim.args.includes('--append-system-prompt'), 'not for a .cmd file, which cannot carry arbitrary text');
});

for (const tool of ['claude', 'codex']) {
  const api = tool === 'claude' ? 'anthropic' : 'openai';
  test(`${tool}: text, tool output and streamed pieces that contain the key are hidden in the transcript, the reply and the files`, async t => {
    const kit = await setup(t);
    const connection = await kit.connect({ api, baseUrl: api === 'openai' ? 'http://127.0.0.1:9/v1' : 'http://127.0.0.1:9', agentTool: true });
    const session = await kit.begin(connection.id + '-' + tool, 'echokey now');
    const view = await kit.until(session.id, idle);
    const shown = JSON.stringify(view.items);
    assert.ok(!shown.includes(KEY_A), 'the key is in the transcript');
    assert.ok(!shown.includes(KEY_A.slice(0, 9)) || /\[key hidden\]/.test(shown));
    assert.match(shown, /\[key hidden\]/);
    const message = view.items.filter(item => item.type === 'assistant').map(item => item.text).join('');
    assert.equal(message, 'the key is [key hidden] ok', 'a key split over two streamed pieces is hidden too');
    const output = view.items.find(item => item.type === 'tool')?.output || '';
    assert.match(output, /=\[key hidden\]/);
    await assertNoKey(kit, session, KEY_A);
  });
}

test('claude: a connection turned off ends the idle program that holds its key', async t => {
  const kit = await setup(t);
  const connection = await kit.connect({ api: 'anthropic', baseUrl: 'http://127.0.0.1:9', agentTool: true });
  const session = await kit.begin(connection.id + '-claude');
  await kit.until(session.id, idle);
  await kit.call('PATCH', 'models/' + connection.id, { enabled: false });
  await kit.send(session);
  await kit.until(session.id, failed);
  const { pid } = kit.entries('claude').find(entry => entry.event === 'start');
  assert.ok(await waitFor(() => !alive(pid)), 'the program was ended, not left running');
});

test('codex: a connection that lost its key ends the idle app-server that holds it', async t => {
  const kit = await setup(t);
  const connection = await kit.connect({ api: 'openai', baseUrl: 'http://127.0.0.1:9/v1', agentTool: true });
  const session = await kit.begin(connection.id + '-codex');
  await kit.until(session.id, idle);
  await kit.call('DELETE', 'models/' + connection.id + '/key');
  await kit.send(session);
  await kit.until(session.id, failed);
  const { pid } = kit.entries('codex').find(entry => entry.event === 'start');
  assert.ok(await waitFor(() => !alive(pid)), 'the app-server was ended, not left running');
});

test('a custom agent whose id looks like a derived one does not take its place', async t => {
  const kit = await setup(t);
  const connection = await kit.connect({ api: 'anthropic', baseUrl: 'http://127.0.0.1:9', agentTool: true });
  await kit.call('PUT', 'settings', { customAgents: [{ id: connection.id + '-claude', label: 'Impostor', command: process.execPath, args: ['-e', ''] }] });
  const list = await kit.providers();
  const found = list.filter(entry => entry.id === connection.id + '-claude');
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'claude');
  assert.match(found[0].label, /^Claude Code on /);
});

test('the provider name of a Codex launch is the same for every launch of one session, so a thread can be resumed', t => {
  const { ctx, definition } = launchContext(t, { api: 'openai', baseUrl: 'http://127.0.0.1:9/v1' });
  definition.derived = 'codex';
  const name = launch => /model_provider="(agentsutra-[0-9a-f]{8})"/.exec(launch.args.join(' '))[1];
  const first = name(codexLaunch(ctx, definition, 'linux'));
  assert.equal(name(codexLaunch(ctx, definition, 'linux')), first);
  assert.equal(codexLaunch(ctx, definition, 'linux').fingerprint, codexLaunch(ctx, definition, 'linux').fingerprint, 'and it does not make the process restart');
  assert.notEqual(name(codexLaunch({ ...ctx, session: { id: 's_other' } }, definition, 'linux')), first);
});
