// "Send now" on a queued message: injected at the next step (built-in agent, Claude Code) or the turn is stopped and the
// message goes next (every other agent). No account and no network: the model is a local stand-in, the agents are stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { idle, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';
import { mockApi } from './mock-api.mjs';
import { claude, openai, pairsIntact, sutraApp } from './sutra-kit.mjs';
import { DEVICE_ROUTES } from '../core/remote.mjs';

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

test('Send now is open to a paired device because it gives it nothing beyond send and stop', () => {
  assert.equal(DEVICE_ROUTES['POST sessions/:id/queue/:id/now'], true);
  assert.equal(DEVICE_ROUTES['POST sessions/:id/messages'], true);
  assert.equal(DEVICE_ROUTES['POST sessions/:id/interrupt'], true);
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

test('Claude Code: the message is written to the running process mid-turn, in the same process, and the turn ends once', async t => {
  const { begin, call, until, entries } = await claudeApp(t);
  const provider = (await call('GET', 'state')).providers.find(entry => entry.id === 'claude');
  assert.equal(provider.steer, 'inject');
  const session = await begin('steerwait first');
  await poll(() => entries().some(entry => entry.event === 'message'));
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'second thought' });
  const queued = (await call('GET', 'sessions/' + session.id)).items.find(item => item.queued);
  await call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  const view = await until(session.id, idle);
  const log = entries();
  assert.equal(log.filter(entry => entry.event === 'start').length, 1, 'the same process took it: no restart');
  assert.deepEqual(log.filter(entry => entry.event === 'message').map(entry => [entry.text, !!entry.midTurn]), [['steerwait first', false], ['second thought', true]]);
  assert.match(view.items.filter(item => item.type === 'assistant').at(-1).text, /heard mid-turn: second thought/);
  assert.equal(view.items.find(item => item.id === queued.id).steered, 'inject');
  assert.ok(view.items.every(item => !item.queued && !item.steering));
});

test('Claude Code: when the turn ended just before, the message simply stays queued and goes out as the next turn', async t => {
  const { begin, call, until, entries } = await claudeApp(t);
  const session = await begin('plain first message');
  await until(session.id, idle);
  // Nothing is running: there is no queue entry to steer, and a later message is an ordinary one.
  await assert.rejects(call('POST', 'sessions/' + session.id + '/queue/u_gone/now', {}), error => error.status === 409);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'plain second' });
  await until(session.id, view => idle(view) && entries().filter(entry => entry.event === 'message').length === 2);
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

test('other agents: Stop after Stop and send sends nothing more', async t => {
  const { call, until, session } = await demoApp(t);
  await until(session.id, view => view.items.some(item => item.type === 'assistant'));
  const queued = await queue(call, session.id, 'never mind');
  const stopping = call('POST', 'sessions/' + session.id + '/queue/' + queued.id + '/now', {});
  await call('POST', 'sessions/' + session.id + '/interrupt', {}).catch(() => {});
  await stopping.catch(() => {});
  const view = await until(session.id, idle);
  assert.equal(view.items.filter(item => item.type === 'user').length, 2);
  const item = view.items.find(entry => entry.id === queued.id);
  assert.ok(item.dropped || item.steered, 'either the stop came first (not sent) or the message was already on its way');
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
