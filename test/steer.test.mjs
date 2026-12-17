// "Send now" on a queued message: injected at the next step (built-in agent) or the turn is stopped and the
// message goes next (every other agent, Claude Code included). No account and no network: the model is a local stand-in, the agents are stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { cleanup, idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';
import { mockApi } from './mock-api.mjs';
import { claude, openai, pairsIntact, sutraApp } from './sutra-kit.mjs';
import { DEVICE_ROUTES } from '../core/remote.mjs';
import { STEP_LIMIT } from '../core/providers/sutra.mjs';
import { startServer } from '../core/server.mjs';

const fake = fileURLToPath(new URL('./fake-agent-cli.mjs', import.meta.url));
const poll = async (check, ms = 10000) => {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > ms) assert.fail('Timed out waiting: ' + check);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const holdable = () => { let release; const hold = new Promise(resolve => { release = resolve; }); return { hold, release }; };
const userText = (api, message) => typeof message.content === 'string' ? message.content : message.content.map(block => block.text || '').join('');

const formats = [
  { api: 'anthropic', reply: claude, config: url => ({ api: 'anthropic', baseUrl: url, model: 'claude-opus-5-5' }) },
  { api: 'openai', reply: openai, config: url => ({ api: 'openai', baseUrl: url + '/v1', model: 'local-model' }) }
];
const lastRequestTexts = (format, request) => (format.api === 'openai' ? request.body.messages : request.body.messages).map(message => message.role === 'user' ? userText(format.api, message) : '').join('\n');

for (const format of formats) {
  test('built-in agent (' + format.api + '): Send now lands after the tool result, before the next request, and the turn continues', async t => {
    const gate = holdable();
    const api = await mockApi(t, [
      { ...format.reply('Looking around.', { tools: [{ id: 'call_1', name: 'bash', input: { command: 'echo hi' } }] }), hold: gate.hold },
      format.reply('Done, with your change of plan.')
    ]);
    const { begin, call, until } = await sutraApp(t, format.config(api.url));
    const session = await begin('Do the first thing');
    await poll(() => api.chats().length === 1);

    await call('POST', 'sessions/' + session.id + '/messages', { text: 'Actually, change of plan' });
    let view = await call('GET', 'sessions/' + session.id);
    const queued = view.items.find(item => item.type === 'user' && item.queued);
    assert.ok(queued && queued.typed, 'the message waits in the queue and is marked as typed by the person');
    await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
    view = await call('GET', 'sessions/' + session.id);
    const waitingItem = view.items.find(item => item.id === queued.id);
    assert.equal(waitingItem.steering, true, 'handed to the agent, not read yet');
    assert.equal(waitingItem.queued, false);
    assert.equal(api.chats().length, 1, 'nothing was sent to the model yet: the current reply is not cut off');

    gate.release();
    view = await until(session.id, idle);
    assert.equal(api.chats().length, 2, 'one more request in the same turn, not a new turn');
    assert.equal(view.session.usage.turns, 1);
    const second = api.chats()[1];
    assert.match(lastRequestTexts(format, second), /Actually, change of plan/);
    pairsIntact(format.api, format.api === 'openai' ? second.body.messages.slice(1) : second.body.messages);
    const types = view.items.map(item => item.id === queued.id ? 'steered' : item.type);
    const at = types.indexOf('steered');
    const tool = view.items.findIndex(item => item.type === 'tool');
    assert.ok(at > tool && types.slice(at + 1).includes('assistant'), 'the message sits after the tool result and before the final answer: ' + types.join(','));
    const item = view.items.find(entry => entry.id === queued.id);
    assert.equal(item.steered, 'inject');
    assert.equal(item.steering, false);
    assert.ok(view.items.every(entry => !entry.queued));
  });
}

test('built-in agent: a message sent now while the last reply is written starts another step of the same turn', async t => {
  const gate = holdable();
  const api = await mockApi(t, [{ ...claude('First answer'), hold: gate.hold }, claude('Second answer')]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Question');
  await poll(() => api.chats().length === 1);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'One more thing' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  gate.release();
  const view = await until(session.id, idle);
  assert.equal(api.chats().length, 2);
  assert.equal(view.session.usage.turns, 1);
  assert.equal(view.items.filter(item => item.type === 'assistant').map(item => item.text).join('|'), 'First answer|Second answer');
  const order = view.items.filter(item => item.type === 'user' || item.type === 'assistant').map(item => item.text);
  assert.deepEqual(order, ['Question', 'First answer', 'One more thing', 'Second answer']);
});

test('two quick clicks send the message once', async t => {
  const gate = holdable();
  const api = await mockApi(t, [{ ...claude('Working'), hold: gate.hold }, claude('Finished')]);
  const { begin, call, until, raw } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 1);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Send me once' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  const path = '/api/sessions/' + session.id + '/queue/' + queued.id + '/now';
  const results = await Promise.all([raw('POST', path, {}), raw('POST', path, {})]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  gate.release();
  const view = await until(session.id, idle);
  assert.equal(api.chats().length, 2);
  const sent = api.chats()[1].body.messages.filter(message => message.role === 'user' && /Send me once/.test(JSON.stringify(message.content)));
  assert.equal(sent.length, 1, 'the model saw the message once');
  assert.equal(view.items.filter(item => item.text === 'Send me once').length, 1);
});

test('only the person\'s own typed message can be sent now; anything else stays in the queue', async t => {
  const gate = holdable();
  const api = await mockApi(t, [{ ...claude('Working'), hold: gate.hold }, claude('Then the other one')]);
  const { begin, call, until, app } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 1);
  // What an automation, a review comment, a webhook, an issue or a team does: it calls the hub itself.
  app.hub.send(session.id, 'Text from an automation');
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  assert.equal(queued.text, 'Text from an automation');
  assert.ok(!queued.typed);
  await assert.rejects(call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {}), error => error.status === 403 && /typed/.test(error.message));
  assert.equal(api.chats().length, 1);
  assert.equal((await call('GET', 'sessions/' + session.id)).items.find(item => item.id === queued.id).queued, true, 'still waiting its turn');
  gate.release();
  // It is sent as the next turn, the ordinary way.
  const view = await until(session.id, v => idle(v) && api.chats().length === 2);
  assert.ok(!view.items.find(item => item.id === queued.id).steered);
});

test('Send now on a message that is gone, in an idle session, or in a closed session is refused', async t => {
  const api = await mockApi(t, [claude('Hello')]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Hi');
  await until(session.id, idle);
  await assert.rejects(call('POST', 'sessions/' + session.id + '/queue/u_nothing/now', {}), error => error.status === 409);
  await assert.rejects(call('POST', 'sessions/nope1234/queue/u_x/now', {}), error => error.status === 404);

  const repo = tempRepo(t);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  const [demo] = await kit.start(project.id, undefined, { isolate: true });
  await kit.call('POST', 'sessions/' + demo.id + '/git', { action: 'discard' });
  await assert.rejects(kit.call('POST', 'sessions/' + demo.id + '/queue/u_x/now', {}), error => error.status === 409 && /closed/.test(error.message));
});

// One request with any Host and cookie, because fetch() will not let a test choose the Host.
function send(app, path, { method = 'GET', host, origin, cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers = { ...(host ? { host } : {}), ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) };
    const local = !host || /^(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(host);   // a request that claims another name goes to the tunnel's port, as a tunnel would send it
    const req = httpRequest({ host: '127.0.0.1', port: !local && app.tunnelPort ? app.tunnelPort : app.port, path, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: response.statusCode, headers: response.headers, json, text }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('a paired device cannot send a message now: it could reorder the queue the person made at the computer. It can still send and stop.', async t => {
  assert.ok(!('POST sessions/:id/queue/:id/now' in DEVICE_ROUTES));
  assert.equal(DEVICE_ROUTES['POST sessions/:id/messages'], true);
  assert.equal(DEVICE_ROUTES['POST sessions/:id/interrupt'], true);
  const PUBLIC = 'sutra.example.ts.net', ORIGIN = 'https://' + PUBLIC;
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: PUBLIC }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const api = (method, path, body) => send(app, '/api/' + path, { method, body, ...owner });
  const pairing = await api('POST', 'devices/pairing', {});
  const claimed = await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: ORIGIN, body: { code: pairing.json.code, name: 'phone' } });
  assert.equal(claimed.status, 200, claimed.text);
  const token = /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])[1];
  const asDevice = (method, path, body) => send(app, '/api/' + path, { method, body, host: PUBLIC, cookie: 'agentsutra_device=' + token, origin: method === 'GET' ? undefined : ORIGIN });

  const project = (await api('POST', 'projects', { path: tempRepo(t) })).json;
  const { sessions: [session] } = (await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'full', isolate: false, prompt: 'slow please' })).json;
  const until = async check => { for (let i = 0; i < 400; i++) { const view = (await api('GET', 'sessions/' + session.id)).json; const value = check(view); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)); } assert.fail('timed out'); };
  await until(view => view.items.some(item => item.type === 'assistant'));
  assert.equal((await api('POST', 'sessions/' + session.id + '/messages', { text: 'queued at the computer' })).status, 202);
  const queued = await until(view => view.items.find(item => item.queued));
  assert.equal(queued.typed, true);

  const refused = await asDevice('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  assert.equal(refused.status, 403);
  assert.match(refused.json.error, /not allowed to do that/);
  assert.equal((await api('GET', 'sessions/' + session.id)).json.items.find(item => item.id === queued.id).queued, true, 'the queue was not touched');
  assert.equal((await api('GET', 'sessions/' + session.id)).json.session.status, 'running', 'nothing was stopped either');
  // What a device may do, it still does.
  assert.equal((await asDevice('POST', 'sessions/' + session.id + '/messages', { text: 'from the phone' })).status, 202);
  assert.equal((await asDevice('POST', 'sessions/' + session.id + '/interrupt', {})).status, 200);
});

test('built-in agent: an open approval stays waiting when a message is sent now, and the message lands once it is answered', async t => {
  const api = await mockApi(t, [
    claude('I will run it.', { tools: [{ id: 'call_1', name: 'bash', input: { command: 'echo hi' } }] }),
    claude('Ran it, and read your message.')
  ]);
  const { begin, call, until, pending, decide } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Run a command', { mode: 'ask' });
  let view = await until(session.id, waiting);
  const permission = pending(view);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Also mind the tests' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  view = await call('GET', 'sessions/' + session.id);
  assert.equal(view.session.status, 'waiting', 'steering does not answer the approval');
  assert.equal(pending(view).id, permission.id);
  assert.equal(view.items.find(item => item.id === queued.id).steering, true);
  await decide(session.id, permission, 'allow');
  view = await until(session.id, idle);
  assert.equal(view.items.find(item => item.id === permission.id).status, 'allowed');
  assert.match(JSON.stringify(api.chats()[1].body.messages), /Also mind the tests/);
  assert.equal(view.items.find(item => item.id === queued.id).steered, 'inject');
});

test('a message handed to the built-in agent that was stopped before it was read is not sent', async t => {
  const gate = holdable();
  const api = await mockApi(t, [{ ...claude('Working', { tools: [{ id: 'c1', name: 'bash', input: { command: 'echo hi' } }] }), hold: gate.hold }, claude('Never asked')]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 1);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Too late' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  await call('POST', 'sessions/' + session.id + '/interrupt', {});
  gate.release();
  const view = await until(session.id, idle);
  const item = view.items.find(entry => entry.id === queued.id);
  assert.equal(item.dropped, true);
  assert.ok(!item.steered);
  assert.equal(api.chats().length, 1);
});

// ---- Claude Code through its streaming input -------------------------------------------
async function claudeApp(t) {
  const kit = await startApp(t);
  const log = join(tempDir(t), 'claude.log');
  await kit.call('PUT', 'settings', { agents: { claude: { command: process.execPath, args: [fake, 'claude', log] } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const begin = async prompt => (await kit.start(project.id, prompt, { agents: [{ provider: 'claude' }], isolate: false, mode: 'ask' }))[0];
  return { ...kit, log, entries, begin };
}

test('Claude Code: Stop and send ends the turn with an interrupt, then sends the message to the same process as the next turn; nothing is written mid-turn', async t => {
  const { begin, call, until, entries } = await claudeApp(t);
  const provider = (await call('GET', 'state')).providers.find(entry => entry.id === 'claude');
  assert.equal(provider.steer, 'restart', 'no message is written to a running Claude Code: that has not been checked against the real program');
  const session = await begin('steerwait first');
  await poll(() => entries().some(entry => entry.event === 'message'));
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'second thought' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  const view = await until(session.id, v => idle(v) && v.items.some(item => item.id === queued.id && item.steered));
  const log = entries();
  assert.equal(log.filter(entry => entry.event === 'start').length, 1, 'the same process took it: no restart');
  assert.deepEqual(log.filter(entry => entry.event === 'message').map(entry => [entry.text, !!entry.midTurn]), [['steerwait first', false], ['second thought', false]]);
  assert.deepEqual(log.filter(entry => entry.event === 'message' || entry.event === 'interrupt').map(entry => entry.event), ['message', 'interrupt', 'message'], 'the interrupt came between the two');
  assert.match(view.items.filter(item => item.type === 'assistant').at(-1).text, /heard: second thought/);
  assert.equal(view.items.find(item => item.id === queued.id).steered, 'restart');
  assert.ok(view.items.some(item => item.type === 'info' && /Stopped, so that your message/.test(item.text)));
  assert.ok(view.items.every(item => !item.queued && !item.steering && !item.redirecting));
  assert.equal(view.session.usage.turns, 2);
});

test('Claude Code: the second message is written only after the interrupted turn has ended, however slowly it ends', async t => {
  const kit = await startApp(t);
  const log = join(tempDir(t), 'claude.log');
  await kit.call('PUT', 'settings', { agents: { claude: { command: process.execPath, args: [fake, 'claude', log, 'slowinterrupt'] } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'steerwait slow', { agents: [{ provider: 'claude' }], isolate: false, mode: 'ask' });
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  await poll(() => entries().some(entry => entry.event === 'message'));
  const queued = await queue(kit.call, session.id, 'after the stop');
  const began = Date.now();
  await kit.call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  await poll(() => entries().some(entry => entry.event === 'interrupt'));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(entries().filter(entry => entry.event === 'message').length, 1, 'the new message waits while the old turn is still ending');
  const view = await kit.until(session.id, v => idle(v) && v.items.some(item => item.id === queued.id && item.steered));
  assert.ok(Date.now() - began >= 1100, 'it did wait for the result of the interrupted turn');
  assert.equal(entries().filter(entry => entry.event === 'message').length, 2);
  assert.equal(view.session.usage.turns, 2);
});

test('Claude Code: a turn ends at its result and at nothing else; a line after the result changes nothing', async t => {
  const { begin, call, until, entries } = await claudeApp(t);
  const session = await begin('stray line');   // the stand-in follows its result with a system line
  let view = await until(session.id, idle);
  assert.equal(view.session.status, 'idle', 'a system line after the result did not leave the session running');
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'second' });
  view = await until(session.id, v => idle(v) && v.items.filter(item => item.type === 'assistant').length === 2);
  assert.deepEqual(view.items.filter(item => item.type === 'assistant').map(item => item.text.replace(/^.*heard: /, '')), ['stray line', 'second']);
  assert.equal(view.session.usage.turns, 2, 'one turn for each message, none closed by the result of the one before');
  assert.equal(entries().filter(entry => entry.event === 'start').length, 1);
});

test('Claude Code: the process ending in the middle of a turn ends the turn with an error, and the next message starts a new process', async t => {
  const { begin, call, until, entries } = await claudeApp(t);
  const session = await begin('diemidturn now');
  let view = await until(session.id, v => v.session.status === 'error');
  assert.match(view.session.lastError, /Claude Code stopped unexpectedly \(exit 3\)/);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'carry on' });
  view = await until(session.id, v => idle(v) && v.items.some(item => item.type === 'assistant' && /heard: carry on/.test(item.text)));
  assert.equal(entries().filter(entry => entry.event === 'start').length, 2, 'a new process');
});

// ---- every other agent: stop, then send --------------------------------------------------
async function demoApp(t) {
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'slow please', { isolate: false, mode: 'full' });
  return { ...kit, project, session };
}
const queue = async (call, id, text) => {
  await call('POST', 'sessions/' + id + '/messages', { text });
  return (await call('GET', 'sessions/' + id)).items.find(item => item.type === 'user' && item.text === text);
};

test('other agents: the turn is stopped and the message is sent next, ahead of the rest of the queue, in order', async t => {
  const { call, until, session } = await demoApp(t);
  const provider = (await call('GET', 'state')).providers.find(entry => entry.id === 'demo');
  assert.equal(provider.steer, 'restart');
  await until(session.id, view => view.items.some(item => item.type === 'assistant'));
  const first = await queue(call, session.id, 'go first');
  const second = await queue(call, session.id, 'then this');
  assert.equal(first.queued, true);
  await call('POST', 'sessions/' + session.id + '/queue/' + second.id + '/now', {});   // the later one jumps the queue
  let view = await until(session.id, v => v.items.some(item => item.id === second.id && item.steered === 'restart'));
  const info = view.items.findIndex(item => item.type === 'info' && /Stopped, so that your message/.test(item.text));
  const at = view.items.findIndex(item => item.id === second.id);
  assert.ok(info >= 0 && at > info, 'the transcript says the turn was stopped, then shows the message');
  assert.equal(view.items.find(item => item.text === 'slow please').queued, undefined);
  view = await until(session.id, v => idle(v) && v.items.filter(item => item.type === 'tool').length >= 6);
  const users = view.items.filter(item => item.type === 'user').map(item => item.text);
  assert.deepEqual(users, ['slow please', 'then this', 'go first'], 'the steered message ran before the one queued earlier');
  assert.ok(!view.items.find(item => item.id === first.id).steered);
  assert.equal(view.session.stopped, undefined);
});

test('other agents: an open approval is cancelled exactly as Stop cancels it, then the message is sent', async t => {
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'edit the notes', { isolate: false, mode: 'ask' });
  let view = await kit.until(session.id, waiting);
  const permission = kit.pending(view);
  const queued = await queue(kit.call, session.id, 'do it differently');
  await kit.call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  view = await kit.until(session.id, v => v.items.find(item => item.id === permission.id)?.status === 'cancelled');
  assert.equal(view.items.find(item => item.id === permission.id).status, 'cancelled');
  view = await kit.until(session.id, v => v.items.some(item => item.type === 'permission' && item.status === 'pending'));
  assert.equal(view.items.find(item => item.id === queued.id).steered, 'restart', 'the message was sent as a new turn');
  await kit.decide(session.id, kit.pending(view), 'deny');
  await kit.until(session.id, idle);
});

test('Stop after Stop and send: Stop wins. The message that was waiting to be sent is not sent, and says so', async t => {
  // Claude Code stand-in that ends its turn 1.2 s after the interrupt, so the second request surely arrives while the first is ending.
  const kit = await startApp(t);
  const log = join(tempDir(t), 'claude.log');
  await kit.call('PUT', 'settings', { agents: { claude: { command: process.execPath, args: [fake, 'claude', log, 'slowinterrupt'] } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'steerwait first', { agents: [{ provider: 'claude' }], isolate: false, mode: 'ask' });
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  await poll(() => entries().some(entry => entry.event === 'message'));
  const first = await queue(kit.call, session.id, 'never mind');
  const behind = await queue(kit.call, session.id, 'and not this either');
  await kit.call('POST', 'sessions/' + session.id + '/queue/' + first.id + '/now', {});
  let view = await kit.call('GET', 'sessions/' + session.id);
  assert.equal(view.items.find(item => item.id === first.id).redirecting, true, 'the message is waiting for the stop to finish');
  await kit.call('POST', 'sessions/' + session.id + '/interrupt', {});
  view = await kit.until(session.id, idle);
  for (const id of [first.id, behind.id]) {
    const item = view.items.find(entry => entry.id === id);
    assert.equal(item.dropped, true, 'neither message was sent');
    assert.ok(!item.steered && !item.redirecting && !item.queued);
  }
  assert.equal(view.session.stopped, true);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(entries().filter(entry => entry.event === 'message').map(entry => entry.text), ['steerwait first'], 'the agent was never given them');
});

test('Codex (stop and send): an approval that Codex is waiting on is cancelled by the hub, which is what lets the turn end', async t => {
  const kit = await startApp(t);
  const log = join(tempDir(t), 'codex.log');
  await kit.call('PUT', 'settings', { agents: { codex: { command: process.execPath, args: [fake, 'codex', log], appServer: true } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'please run it', { agents: [{ provider: 'codex' }], mode: 'ask', isolate: false });
  assert.equal((await kit.call('GET', 'state')).providers.find(entry => entry.id === 'codex').steer, 'restart', 'no steering request in the protocol this driver speaks');
  let view = await kit.until(session.id, waiting);
  const permission = kit.pending(view);
  const queued = await queue(kit.call, session.id, 'run something else');
  const began = Date.now();
  await kit.call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  view = await kit.until(session.id, v => v.items.find(item => item.id === permission.id)?.status === 'cancelled' && v.items.some(item => item.id === queued.id && item.steered === 'restart'));
  assert.equal(view.items.find(item => item.id === queued.id).steered, 'restart');
  assert.ok(Date.now() - began < 3000, 'cancelled at once, not after Codex was given its four seconds to answer the interrupt and then killed');
});

// ---- the guards in hub.steer, one at a time ------------------------------------------------------------
test('steer refuses an idle session, a second request while the turn is being stopped, and a Stop in progress, each with its own words', async t => {
  const kit = await startApp(t);
  const log = join(tempDir(t), 'claude.log');
  await kit.call('PUT', 'settings', { agents: { claude: { command: process.execPath, args: [fake, 'claude', log, 'slowinterrupt'] } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'steerwait one', { agents: [{ provider: 'claude' }], isolate: false, mode: 'ask' });
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  await poll(() => entries().some(entry => entry.event === 'message'));
  const one = await queue(kit.call, session.id, 'first');
  const two = await queue(kit.call, session.id, 'second');
  const now = id => kit.call('POST', 'sessions/' + session.id + '/queue/' + id + '/now', {});
  await now(one.id);
  await assert.rejects(now(two.id), error => error.status === 409 && /already being stopped to send another message/.test(error.message), 'redirect');
  await kit.until(session.id, v => idle(v) && v.items.some(item => item.id === one.id && item.steered));
  await assert.rejects(now(one.id), error => error.status === 409 && /not working, so there is nothing to interrupt/.test(error.message), '!busy');

  // Plain Stop: while it is ending, Send now is refused with its own message, and the queued message is left alone.
  const view = await kit.call('GET', 'sessions/' + session.id);
  assert.equal(view.session.status, 'idle');
  await kit.call('POST', 'sessions/' + session.id + '/messages', { text: 'steerwait again' });
  await poll(async () => entries().filter(entry => entry.event === 'message').length === 3);
  await kit.call('POST', 'sessions/' + session.id + '/interrupt', {});
  await assert.rejects(now(two.id), error => error.status === 409 && /being stopped\. Send the message again/.test(error.message), 'stopping');
  await kit.until(session.id, idle);
});

test('steer refuses while files are being restored or a branch is published', async t => {
  const releases = [];
  const kit = await startApp(t, { checkpointLimits: { pause: () => new Promise(resolve => { releases.push(resolve); }) } });
  const repo = tempRepo(t);
  const bare = tempDir(t, 'sutra-remote-');
  execFileSync('git', ['init', '-q', '--bare'], { cwd: bare });
  execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: repo });
  const project = await kit.call('POST', 'projects', { path: repo });
  const [session] = await kit.start(project.id, 'hello', { isolate: true, mode: 'full' });
  const view = await kit.until(session.id, idle);
  const checkpoint = view.items.find(item => item.type === 'user').checkpoint;
  assert.ok(checkpoint, 'the first message has a checkpoint');
  const now = () => kit.call('POST', 'sessions/' + session.id + '/queue/u_x/now', {});
  const restoring = kit.call('POST', 'sessions/' + session.id + '/checkpoints/' + checkpoint + '/restore', {});
  await poll(() => releases.length === 1);
  await assert.rejects(now(), error => error.status === 409 && /Files are being restored/.test(error.message), 'restoring');
  releases[0]();
  await restoring;

  // A branch being published: a hook on the remote holds the push for a moment.
  if (process.platform !== 'win32') {
    const hook = join(bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nsleep 2\n');
    chmodSync(hook, 0o755);
    writeFileSync(join(session.worktree.path, 'new.txt'), 'x\n');
    const publishing = kit.call('POST', 'sessions/' + session.id + '/publish', { message: 'add a file' });
    await poll(async () => { try { await now(); return false; } catch (error) { return /being published/.test(error.message); } });
    await publishing;
  }
});

test('a message that quotes other people, or that the page says came from a review, is never one the person typed, so it cannot be sent now', async t => {
  const gate = holdable();
  const api = await mockApi(t, [{ ...claude('Working'), hold: gate.hold }, claude('Next'), claude('Next again'), claude('And again'), claude('Last')]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 1);
  const post = body => call('POST', 'sessions/' + session.id + '/messages', body);
  await post({ text: 'plain words' });
  await post({ text: 'Fix these.\n=== BEGIN QUOTED PULL REQUEST MATERIAL (pull request #3) ===\n> a stranger says so\n=== END QUOTED PULL REQUEST MATERIAL ===' });
  await post({ text: 'Look at this.\n=== BEGIN EXTERNAL MATERIAL: GitHub issue #4 ===\n> x\n=== END EXTERNAL MATERIAL ===' });
  await post({ text: 'sent by the review dialog', origin: 'review' });
  const items = (await call('GET', 'sessions/' + session.id)).items.filter(item => item.queued);
  assert.deepEqual(items.map(item => !!item.typed), [true, false, false, false]);
  for (const item of items.slice(1)) {
    await assert.rejects(call('POST', 'sessions/' + session.id + '/queue/' + item.id + '/now', {}), error => error.status === 403 && /typed/.test(error.message), item.text.slice(0, 20));
  }
  gate.release();
  await until(session.id, v => idle(v) && api.chats().length === 5);
});

test('the line comments a person sends to the agent are a message of the app, never one that can be sent now', async t => {
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'slow please', { isolate: false, mode: 'full' });
  await kit.until(session.id, view => view.items.some(item => item.type === 'assistant'));
  await assert.rejects(kit.call('POST', 'sessions/' + session.id + '/comments/send', {}), error => error.status >= 400, 'comments are not sent to a working agent at all');
  const queuedBefore = (await kit.call('GET', 'sessions/' + session.id)).items.filter(item => item.queued);
  assert.equal(queuedBefore.length, 0);
  await kit.call('POST', 'sessions/' + session.id + '/interrupt', {});
});

// ---- the demo agent and every ACP agent: the cancel timer belongs to the turn that was cancelled ---------------------
test('other agents: the message sent by Stop and send is not ended by the timer of the cancel before it', async t => {
  process.env.AGENTSUTRA_CANCEL_GRACE_MS = '300';
  t.after(() => { delete process.env.AGENTSUTRA_CANCEL_GRACE_MS; });
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'slow please', { isolate: false, mode: 'full' });
  await kit.until(session.id, view => view.items.some(item => item.type === 'assistant'));
  const queued = await queue(kit.call, session.id, 'slow second');   // this turn takes about ten seconds unless it is stopped
  await kit.call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  await kit.until(session.id, v => v.items.some(item => item.id === queued.id && item.steered === 'restart'));
  await new Promise(resolve => setTimeout(resolve, 1200));   // well past the cancel timer (300 ms here, 5 s in the app)
  const view = await kit.call('GET', 'sessions/' + session.id);
  assert.equal(view.session.status, 'running', 'the steered turn is still being worked on: ' + JSON.stringify(view.session.lastError));
  assert.ok(!view.items.some(item => item.type === 'error'), JSON.stringify(view.items.filter(item => item.type === 'error')));
  await kit.call('POST', 'sessions/' + session.id + '/interrupt', {});
  await kit.until(session.id, idle);
});

test('other agents: a plain Stop followed at once by a new message is not ended by the cancel timer either', async t => {
  process.env.AGENTSUTRA_CANCEL_GRACE_MS = '300';
  t.after(() => { delete process.env.AGENTSUTRA_CANCEL_GRACE_MS; });
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, 'slow please', { isolate: false, mode: 'full' });
  await kit.until(session.id, view => view.items.some(item => item.type === 'assistant'));
  await kit.call('POST', 'sessions/' + session.id + '/interrupt', {});
  await kit.until(session.id, idle);
  await kit.call('POST', 'sessions/' + session.id + '/messages', { text: 'slow again' });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const view = await kit.call('GET', 'sessions/' + session.id);
  assert.equal(view.session.status, 'running', JSON.stringify(view.session.lastError));
  assert.ok(!view.items.some(item => item.type === 'error'));
  await kit.call('POST', 'sessions/' + session.id + '/interrupt', {});
  await kit.until(session.id, idle);
});

// ---- the built-in agent: files travel with a message sent now; the last step takes nothing; an unread message goes back -----
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const upload = (call, session, name, bytes) => call('POST', 'sessions/' + session.id + '/attachments', { name, data: bytes.toString('base64') });
for (const format of formats) {
  test('built-in agent (' + format.api + '): the files of a message sent now reach the model, the same way as with an ordinary message', async t => {
    const gate = holdable();
    const api = await mockApi(t, [
      { ...format.reply('Looking.', { tools: [{ id: 'call_1', name: 'bash', input: { command: 'echo hi' } }] }), hold: gate.hold },
      format.reply('Saw your files.')
    ]);
    const { begin, call, until } = await sutraApp(t, format.config(api.url));
    const session = await begin('Start');
    await poll(() => api.chats().length === 1);
    const image = await upload(call, session, 'shot.png', PNG), note = await upload(call, session, 'notes.txt', Buffer.from('the attached words'));
    await call('POST', 'sessions/' + session.id + '/messages', { text: 'look at these', attachments: [image.id, note.id] });
    const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
    await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
    gate.release();
    const view = await until(session.id, idle);
    const sent = api.chats()[1].body.messages.filter(message => message.role === 'user').at(-1);
    const dump = JSON.stringify(sent);
    assert.match(dump, /look at these/);
    assert.match(dump, /the attached words/, 'the text file');
    assert.match(dump, format.api === 'anthropic' ? /"type":"image","source":\{"type":"base64","media_type":"image\/png"/ : /"image_url":\{"url":"data:image\/png;base64,/, 'the picture');
    pairsIntact(format.api, format.api === 'openai' ? api.chats()[1].body.messages.slice(1) : api.chats()[1].body.messages);
    assert.equal(view.items.find(item => item.id === queued.id).steered, 'inject');
  });
}

test('built-in agent: a message taken in at the last allowed step would never be answered, so it is not taken and runs as the next turn', async t => {
  const saved = STEP_LIMIT.steps;
  STEP_LIMIT.steps = 2;
  t.after(() => { STEP_LIMIT.steps = saved; });
  const gate = holdable();
  const api = await mockApi(t, [
    claude('step one', { tools: [{ id: 'c1', name: 'bash', input: { command: 'echo hi' } }] }),
    { ...claude('step two', { tools: [{ id: 'c2', name: 'bash', input: { command: 'echo again' } }] }), hold: gate.hold },
    claude('Answer to the late one')
  ]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 2);   // the second request is the last step allowed
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'too late for this turn' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  // The driver declines it (hub.steer's other branch): it stays queued, in place.
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  let view = await call('GET', 'sessions/' + session.id);
  assert.equal(view.items.find(item => item.id === queued.id).queued, true, 'declined: still waiting its turn');
  assert.ok(!view.items.find(item => item.id === queued.id).steering);
  gate.release();
  view = await until(session.id, v => idle(v) && api.chats().length === 3);
  const item = view.items.find(entry => entry.id === queued.id);
  assert.ok(!item.steered && !item.dropped, 'it ran as an ordinary next turn');
  assert.equal(view.session.usage.turns, 2);
  assert.match(JSON.stringify(api.chats()[2].body.messages), /too late for this turn/);
  assert.ok(!JSON.stringify(api.chats()[1].body.messages).includes('too late for this turn'));
});

for (const tools of [true, false]) test('built-in agent: a message accepted before the last step, when the limit then falls on its step, is not taken and goes back to the queue (' + (tools ? 'reply with a tool call' : 'reply without one') + ')', async t => {
  const saved = STEP_LIMIT.steps;
  STEP_LIMIT.steps = 5;
  t.after(() => { STEP_LIMIT.steps = saved; });
  const gate = holdable();
  const api = await mockApi(t, [{ ...claude('step one', tools ? { tools: [{ id: 'c1', name: 'bash', input: { command: 'echo hi' } }] } : {}), hold: gate.hold }, claude('Answer to the late one')]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 1);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'handed over early' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  assert.equal((await call('GET', 'sessions/' + session.id)).items.find(item => item.id === queued.id).steering, true, 'accepted');
  STEP_LIMIT.steps = 1;   // the step that is running is now the last one allowed
  gate.release();
  const view = await until(session.id, v => idle(v) && api.chats().length === 2);
  assert.ok(!JSON.stringify(api.chats()[0].body.messages).includes('handed over early'));
  assert.match(JSON.stringify(api.chats()[1].body.messages), /handed over early/, 'it was answered in the next turn');
  assert.equal(view.items.find(item => item.id === queued.id).notDelivered, true);
  assert.equal(view.session.usage.turns, 2);
});

test('built-in agent: a message handed over that the agent never read goes back to the front of the queue, says so, and is sent next', async t => {
  const gate = holdable();
  const refusal = claude('I cannot.');
  refusal.events = refusal.events.map(event => event.type === 'message_delta' ? { ...event, delta: { stop_reason: 'refusal' } } : event);
  const api = await mockApi(t, [{ ...refusal, hold: gate.hold }, claude('Answered the first'), claude('Answered the second')]);
  const { begin, call, until } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('Start');
  await poll(() => api.chats().length === 1);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'handed over' });
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'waiting behind' });
  const [handed] = (await call('GET', 'sessions/' + session.id)).items.filter(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + handed.id + '/now', {});
  assert.equal((await call('GET', 'sessions/' + session.id)).items.find(item => item.id === handed.id).steering, true);
  gate.release();   // the turn ends with an error before the message was read
  const view = await until(session.id, v => idle(v) && api.chats().length === 3);
  const users = view.items.filter(item => item.type === 'user').map(item => item.text);
  assert.deepEqual(users, ['Start', 'handed over', 'waiting behind'], 'it ran before the message that was queued after it');
  const item = view.items.find(entry => entry.id === handed.id);
  assert.equal(item.notDelivered, true, 'the transcript says it was not delivered mid-turn');
  assert.ok(!item.steered && !item.steering);
  assert.match(JSON.stringify(api.chats()[1].body.messages), /handed over/);
});
