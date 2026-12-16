// The built-in agent in long conversations: the older part is summarised, the recent part stays word for word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockApi } from './mock-api.mjs';
import { claude, openai, pairsIntact, sutraApp } from './sutra-kit.mjs';
import { PREFIX, chooseCut, windowOf } from '../core/sutra/compact.mjs';

const formats = [
  { api: 'anthropic', reply: claude, path: '/v1/messages', config: url => ({ api: 'anthropic', baseUrl: url, model: 'claude-opus-5-5' }),
    user: m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text || '').join(''), first: r => r.body.system[0].text },
  { api: 'openai', reply: openai, path: '/v1/chat/completions', config: url => ({ api: 'openai', baseUrl: url + '/v1', model: 'local-model' }),
    user: m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text || '').join(''), first: r => r.body.messages[0].content }
];
const history = (home, id) => JSON.parse(readFileSync(join(home, 'sessions', id, 'sutra-history.json'), 'utf8'));
const messagesOf = (format, request) => format.api === 'openai' ? request.body.messages.slice(1) : request.body.messages;

for (const format of formats) {
  test('compaction on the ' + format.api + ' format: at the threshold the older turns become a summary and the recent turns stay', async t => {
    const api = await mockApi(t, [
      format.reply('First answer', { input: 100 }),
      format.reply('Second answer', { input: 3500 }),
      format.reply('THE SUMMARY: they asked two things, the files are untouched.'),   // the summary request
      format.reply('Third answer', { input: 400 })
    ]);
    const { begin, say, home } = await sutraApp(t, format.config(api.url), { contextWindow: 4096 });
    const session = await begin('First question');
    await say(session, 'Second question');
    let view = await say(session, 'Third question');
    assert.equal(api.chats().length, 4);

    const [one, two, summary, three] = api.chats();
    // The summary request is its own call: no tools, the summarising instructions, the older turns as text.
    assert.ok(!('tools' in summary.body) || summary.body.tools === undefined);
    assert.match(format.api === 'anthropic' ? summary.body.system[0].text : summary.body.messages[0].content, /summaries of coding-assistant conversations/);
    const asked = messagesOf(format, summary);
    assert.equal(asked.length, 1);
    assert.match(format.user(asked[0]), /First question[\s\S]*First answer/);
    assert.doesNotMatch(format.user(asked[0]), /Second question/, 'only the older part is summarised');

    // The next request: system prompt and tools exactly as before, the summary, then the recent turns.
    assert.deepEqual(format.first(three), format.first(one));
    assert.deepEqual(three.body.tools, one.body.tools);
    const sent = messagesOf(format, three);
    assert.deepEqual(sent.map(message => message.role), ['user', 'assistant', 'user']);
    assert.ok(format.user(sent[0]).startsWith(PREFIX + 'THE SUMMARY'));
    assert.match(format.user(sent[0]), /Second question/);
    assert.match(JSON.stringify(sent[1]), /Second answer/);
    assert.match(format.user(sent[2]), /Third question/);
    assert.doesNotMatch(JSON.stringify(sent), /First answer/, 'the model no longer sees the first turn');
    if (format.api === 'anthropic') {
      assert.equal(three.headers['anthropic-version'], '2026-10-21');
      assert.deepEqual(three.body.cache_control, { type: 'ephemeral' });
      assert.ok(!three.headers['anthropic-beta']);
    }
    pairsIntact(format.api, sent);

    // The person still sees everything, and is told.
    const texts = view.items.filter(item => item.type === 'user' || item.type === 'assistant').map(item => item.text);
    assert.deepEqual(texts, ['First question', 'First answer', 'Second question', 'Second answer', 'Third question', 'Third answer']);
    assert.equal(view.items.filter(item => item.type === 'info' && /summarised/.test(item.text)).length, 1);
    assert.equal(view.items.some(item => /THE SUMMARY/.test(item.text || '')), false, 'the summary is not a chat message');
    assert.equal(history(home, session.id).messages.length, 4);
    // The summary request's tokens are counted.
    assert.ok(view.session.usage.inputTokens >= 100 + 3500 + 400);
  });
}

test('compaction in the middle of a tool conversation keeps every call with its result', async t => {
  const api = await mockApi(t, [
    claude('Looking.', { input: 100, tools: [{ id: 'toolu_1', name: 'list_files', input: {} }] }),
    claude('Found them.', { input: 150 }),
    claude('Looking again.', { input: 3600, tools: [{ id: 'toolu_2', name: 'list_files', input: {} }] }),
    claude('SUMMARY'),
    claude('Done.', { input: 3700 }),
    claude('Fine.', { input: 500 })
  ]);
  const { begin, say } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' }, { contextWindow: 4096 });
  const session = await begin('Look around');
  await say(session, 'Second question');
  await say(session, 'Third question');
  const chats = api.chats();
  assert.equal(chats.length, 6);
  const summaries = chats.filter(request => /summaries of coding/.test(JSON.stringify(request.body.system)));
  assert.equal(summaries.length, 1, 'one summary, not one per step');
  for (const request of chats) if (!summaries.includes(request)) pairsIntact('anthropic', request.body.messages);
  const after = chats[4].body.messages;
  assert.deepEqual(after.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.match(after[0].content, /^Earlier messages/);
  assert.equal(after.at(-1).content[0].tool_use_id, 'toolu_2');
  assert.equal(chats[5].body.messages.length, 7, 'later requests carry on from the shortened history');
});

test('compaction cuts only where nothing is left open', () => {
  // Histories with calls of every shape, cut at every window size: the kept part never starts on a result.
  const make = api => {
    const messages = [];
    for (let turn = 0; turn < 6; turn++) {
      messages.push({ role: 'user', content: 'question ' + turn + ' ' + 'x'.repeat(300) });
      for (let step = 0; step < 1 + (turn % 3); step++) {
        const ids = ['c' + turn + step + 'a', 'c' + turn + step + 'b'].slice(0, 1 + (step % 2));
        if (api === 'anthropic') {
          messages.push({ role: 'assistant', content: [{ type: 'text', text: 'working ' + 'y'.repeat(200) }, ...ids.map(id => ({ type: 'tool_use', id, name: 't', input: {} }))] });
          messages.push({ role: 'user', content: ids.map(id => ({ type: 'tool_result', tool_use_id: id, content: 'out '.repeat(100) })) });
        } else {
          messages.push({ role: 'assistant', content: 'working', tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 't', arguments: '{}' } })) });
          for (const id of ids) messages.push({ role: 'tool', tool_call_id: id, content: 'out '.repeat(100) });
        }
      }
      messages.push({ role: 'assistant', content: 'answer ' + turn });
    }
    return messages;
  };
  const valid = (api, messages) => { try { pairsIntact(api, messages); return true; } catch { return false; } };
  for (const api of ['anthropic', 'openai']) {
    const messages = make(api);
    let cuts = 0;
    for (const window of [4096, 5000, 8000, 20000, 100000]) {
      for (let length = 3; length <= messages.length; length++) {
        const part = messages.slice(0, length);
        if (!valid(api, part)) continue;   // a history is never sent with a call still open
        const cut = chooseCut(api, part, window);
        if (cut === null) continue;
        cuts++;
        assert.ok(cut >= 2 && cut < part.length);
        assert.ok(valid(api, part.slice(0, cut)), 'the summarised part holds whole calls');
        assert.ok(valid(api, [{ role: 'user', content: 'summary' }, ...part.slice(cut)]), 'the kept part holds whole calls');
      }
    }
    assert.ok(cuts > 20, api + ' cuts: ' + cuts);
  }
  assert.equal(chooseCut('anthropic', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [] }], 4096), null, 'nothing to summarise');
  assert.equal(windowOf({}, 'anthropic'), 100000);
  assert.equal(windowOf({}, 'openai'), 32000);
  assert.equal(windowOf({ contextWindow: 50000 }, 'openai'), 50000);
  assert.equal(windowOf({ contextWindow: 12 }, 'openai'), 32000, 'a silly size is ignored');
});

test('a context-full error summarises once and sends the request again', async t => {
  const full = { status: 400, message: 'prompt is too long: 250000 tokens > 200000 maximum' };
  const api = await mockApi(t, [claude('First answer', { input: 100 }), full, claude('SUMMARY'), claude('Second answer', { input: 300 })]);
  const { begin, say } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('First question');
  const view = await say(session, 'Second question');
  assert.equal(view.session.status, 'idle');
  assert.equal(api.chats().length, 4);
  assert.match(api.chats()[2].body.system[0].text, /summaries/);
  assert.match(JSON.stringify(api.chats()[3].body.messages[0]), /SUMMARY/);
  assert.match(JSON.stringify(api.chats()[3].body.messages.at(-1)), /Second question/);
  assert.equal(view.items.at(-1).text, 'Second answer');
});

test('a context-full error after a summary is reported, with no second summary', async t => {
  const full = { status: 400, message: 'prompt is too long: 250000 tokens > 200000 maximum' };
  const api = await mockApi(t, [claude('First answer'), full, claude('SUMMARY'), full]);
  const { begin, say } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin('First question');
  const view = await say(session, 'Second question');
  assert.equal(view.session.status, 'error');
  assert.equal(api.chats().length, 4);
  assert.equal(api.chats().filter(request => /summaries of coding/.test(JSON.stringify(request.body.system))).length, 1);
  assert.match(view.items.at(-1).text, /prompt is too long/);
});

test('when the summary fails the history stays exactly as it was and the turn goes on', async t => {
  const api = await mockApi(t, [
    claude('First answer', { input: 100 }), claude('Second answer', { input: 3500 }),
    { status: 400, message: 'the summary service is unhappy' },
    claude('Third answer', { input: 400 })
  ]);
  const { begin, say, home } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' }, { contextWindow: 4096 });
  const session = await begin('First question');
  await say(session, 'Second question');
  const before = history(home, session.id).messages;
  const view = await say(session, 'Third question');
  assert.equal(view.session.status, 'idle');
  const sent = api.chats()[3].body.messages;
  assert.deepEqual(sent, [...before, { role: 'user', content: 'Third question' }]);
  const note = view.items.find(item => item.type === 'info' && /Could not summarise/.test(item.text));
  assert.match(note.text, /left as it was/);
  assert.match(note.text, /unhappy/);
  assert.equal(view.items.some(item => item.type === 'info' && /were summarised/.test(item.text)), false);
});

test('the context window can be set per connection and for the built-in agent, and only in range', async t => {
  const api = await mockApi(t, [claude('Hi')]);
  const { call } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  assert.equal((await call('PUT', 'sutra/context-window', { contextWindow: 64000 })).contextWindow, 64000);
  const connection = await call('POST', 'models', { preset: 'openai', model: 'm' });
  await call('PUT', 'models/' + connection.id + '/context-window', { contextWindow: 16000 });
  const listed = (await call('GET', 'models')).connections.find(entry => entry.id === connection.id);
  assert.equal(listed.contextWindow, 16000);
  const edited = await call('PATCH', 'models/' + connection.id, { model: 'other' });
  assert.equal(edited.contextWindow, 16000, 'editing the connection keeps it');
  await assert.rejects(call('PUT', 'models/' + connection.id + '/context-window', { contextWindow: 10 }), /whole number of tokens/);
  await assert.rejects(call('PUT', 'models/' + connection.id + '/context-window', { contextWindow: '9000' }), /whole number of tokens/);
  await assert.rejects(call('PUT', 'models/m-nothing-00000000/context-window', { contextWindow: 9000 }), /no longer exists/);
  assert.equal((await call('PUT', 'models/' + connection.id + '/context-window', { contextWindow: null })).contextWindow, null);
});
