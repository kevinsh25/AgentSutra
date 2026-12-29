// The built-in agent in long conversations: the older part is summarised, the recent part stays word for word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { idle, startApp, tempRepo } from './helpers.mjs';
import { mockApi } from './mock-api.mjs';
import { claude, openai, pairsIntact, sutraApp } from './sutra-kit.mjs';
import { PREFIX, chooseCut, isContextError, tokensIn, transcriptOf, windowOf } from '../core/sutra/compact.mjs';

const formats = [
  { api: 'anthropic', reply: claude, path: '/v1/messages', config: url => ({ api: 'anthropic', baseUrl: url, model: 'claude-opus-5-5' }),
    user: m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text || '').join(''), first: r => r.body.system[0].text },
  { api: 'openai', reply: openai, path: '/v1/chat/completions', config: url => ({ api: 'openai', baseUrl: url + '/v1', model: 'local-model' }),
    user: m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text || '').join(''), first: r => r.body.messages[0].content }
];
// Text of about this many tokens by the estimate the agent uses, so a history is big enough for a summary to help.
const pad = (text, tokens) => text + ' ' + 'filler words '.repeat(Math.ceil(tokens * 3.5 / 13));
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
    const { begin, say, home, until } = await sutraApp(t, format.config(api.url), { contextWindow: 4096 });
    const first = pad('First question', 2000), second = pad('Second question', 300);
    const session = await begin(first);
    await until(session.id, view => view.session.status === 'idle');   // the first turn is over before the second message, however long a checkpoint takes
    await say(session, second);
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
    assert.ok(format.user(sent[0]).endsWith(second), 'the recent turn stays word for word');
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
    assert.deepEqual(texts, [first, 'First answer', second, 'Second answer', 'Third question', 'Third answer']);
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
  const session = await begin(pad('Look around', 2000));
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
  const session = await begin(pad('First question', 1500));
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
  const session = await begin(pad('First question', 1500));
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
  const session = await begin(pad('First question', 2000));
  await say(session, pad('Second question', 300));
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

const wrap = (status, text) => new Error('The model API returned ' + status + ': ' + text);

test('only wording that names the context or the prompt is taken for "the conversation is too big"', () => {
  const full = [
    [400, 'prompt is too long: 250000 tokens > 200000 maximum'],
    [400, 'prompt is too long: 213460 tokens > 200000 maximum. Request too large for this model.'],
    [413, 'request_too_large: Request exceeds the maximum allowed number of bytes.'],
    [400, 'Input is too long for requested model.'],
    [400, "This model's maximum context length is 128000 tokens. However, your messages resulted in 140112 tokens. Please reduce the length of the messages."],
    [400, "Error code: 400 - {'error': {'message': 'Your input exceeds the context window of this model. Please adjust your input and try again.', 'code': 'context_length_exceeded'}}"],
    [400, 'The request exceeds the available context size. Try increasing the context window.'],
    [422, 'Too many tokens in the prompt: 40000 > 32768 context length']
  ];
  const other = [
    [400, 'messages.0.content.1.image.source.base64: image exceeds 5 MB maximum: 7340032 bytes > 5242880 bytes'],
    [400, 'max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-sonnet-4'],
    [400, "'max_tokens' is too large: 100000. This model supports at most 16384 completion tokens, whereas you provided 100000."],
    [413, 'The image is too large. Images can be up to 5 MB.'],
    [400, 'Invalid image: animated GIF images are not supported'],
    [400, 'file too large: attachments exceed the maximum size'],
    [400, 'messages: text content blocks must be non-empty'],
    [400, 'Invalid value for temperature: must be at most 1'],
    [401, 'prompt is too long'],   // not a request the service judged on its size
    [500, 'context window exceeded internally']
  ];
  for (const [status, text] of full) assert.equal(isContextError(wrap(status, text)), true, text);
  for (const [status, text] of other) assert.equal(isContextError(wrap(status, text)), false, text);
  assert.equal(isContextError(new Error('fetch failed')), false);
});

test('an image the service rejects as too big does not trigger a summary', async t => {
  const api = await mockApi(t, [claude('First answer'), { status: 400, message: 'messages.0.content.0.image.source.base64: image exceeds 5 MB maximum' }]);
  const { begin, say } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin(pad('First question', 1500));
  const view = await say(session, 'Second question');
  assert.equal(view.session.status, 'error');
  assert.equal(api.chats().length, 2, 'no summary request, no retry');
});

const summariesOf = api => api.chats().filter(request => /summaries of coding-assistant/.test(JSON.stringify(request.body)));

for (const format of formats) {
  test('a window mostly taken by the fixed part is summarised only a few times in 20 tool steps (' + format.api + ')', async t => {
    // The service reports about 2,100 tokens for the system prompt and tools, in a 4,096 window. Every reply is a
    // step with a tool call, and a summary comes back about as long as what it replaces, so it frees almost nothing.
    let api;
    const script = new Proxy([], { get(target, key) {
      if (typeof key !== 'string' || !/^\d+$/.test(key)) return Reflect.get(target, key);
      if (summariesOf(api).includes(api.requests.at(-1))) return format.reply('A summary that is nearly as long as the part it replaces. '.repeat(70), { input: 800 });
      const step = api.chats().length - summariesOf(api).length;
      const input = 3200 + 37 * step;   // grows with the messages, as a real service's count does
      return step > 22 ? format.reply('All done.', { input }) : format.reply('', { input, tools: [{ id: 'call_' + step, name: 'list_files', input: {} }] });
    } });
    api = await mockApi(t, script);
    const { begin, until } = await sutraApp(t, format.config(api.url), { contextWindow: 4096 });
    const session = await begin(pad('Please do the work', 1100));
    const view = await until(session.id, v => v.session.status === 'idle' && v.items.some(entry => entry.text === 'All done.'));
    const steps = api.chats().length - summariesOf(api).length;
    assert.ok(steps > 20, 'the turn ran ' + steps + ' steps');
    assert.equal(summariesOf(api).length, 1, 'one summary request, which did not free enough, and no more');
    const notes = view.items.filter(entry => entry.type === 'info' && /use most of this model's context window \(about \d+ of 4096 tokens\)/.test(entry.text));
    assert.equal(notes.length, 1);
    assert.match(notes[0].text, /Earlier messages cannot be summarised further; choose a model with a larger window or reduce MCP servers and memory\./);
    assert.equal(view.items.some(entry => /were summarised/.test(entry.text || '')), false, 'a summary that frees little is not used');
  });
}

test('the summary of a very large conversation is cut by a cautious token count, CJK text included', () => {
  assert.equal(tokensIn('abcdef'), 2);
  assert.equal(tokensIn('日本語'), 3);
  for (const text of ['あ'.repeat(5000), '日本語のテスト '.repeat(1000), 'eyJhbGciOiJIUzI1NiJ9'.repeat(1000)]) {
    const shown = transcriptOf('anthropic', Array.from({ length: 8 }, () => ({ role: 'user', content: text })), 4096);
    assert.ok(tokensIn(shown) <= 2048, 'about ' + tokensIn(shown) + ' tokens');
    assert.match(shown, /omitted/);
  }
  assert.ok(!/omitted/.test(transcriptOf('anthropic', [{ role: 'user', content: 'short' }], 4096)));
});

test('a summary request that is itself too big is sent once more with half the conversation', async t => {
  const api = await mockApi(t, [
    claude('First answer', { input: 100 }), claude('Second answer', { input: 3500 }),
    { status: 400, message: 'prompt is too long: 9000 tokens > 8000 maximum' },
    claude('THE SUMMARY'), claude('Third answer', { input: 400 })
  ]);
  const { begin, say } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' }, { contextWindow: 4096 });
  const session = await begin(pad('First question', 2000));
  await say(session, pad('Second question', 300));
  const view = await say(session, 'Third question');
  const [one, two] = summariesOf(api);
  assert.equal(summariesOf(api).length, 2);
  assert.ok(JSON.stringify(two.body).length < JSON.stringify(one.body).length * 0.9, 'the second request holds less');
  assert.equal(view.session.status, 'idle');
  assert.equal(view.items.filter(entry => /were summarised/.test(entry.text || '')).length, 1);
  assert.equal(view.items.some(entry => /Could not summarise/.test(entry.text || '')), false);
});

test('when a reply is cut off by the context window the half reply leaves the transcript and the turn is retried', async t => {
  const cut = claude('Half a rep');
  cut.events.find(event => event.type === 'message_delta').delta.stop_reason = 'model_context_window_exceeded';
  const api = await mockApi(t, [claude('First answer', { input: 100 }), cut, claude('SUMMARY'), claude('Whole reply', { input: 300 })]);
  const { begin, say } = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await begin(pad('First question', 1500));
  const view = await say(session, 'Second question');
  assert.equal(view.session.status, 'idle');
  assert.deepEqual(view.items.filter(entry => entry.type === 'assistant' && entry.text).map(entry => entry.text), ['First answer', 'Whole reply']);
  assert.equal(JSON.stringify(view.items).includes('Half a rep'), false);
});

test('after a summary the connection is looked up again before the request is sent a second time', async t => {
  const api = await mockApi(t, [openai('First answer'), { status: 400, message: () => { off(); return 'This model\'s maximum context length is 8192 tokens.'; } }, openai('SUMMARY'), openai('Never sent')]);
  const kit = await startApp(t);
  const connection = await kit.call('POST', 'models', { preset: 'deepseek', model: 'm', baseUrl: api.url + '/v1' });
  await kit.call('PUT', 'models/' + connection.id + '/key', { key: 'sk-test-KEY-123456' });
  const off = () => { kit.app.store.state.settings.models.find(entry => entry.id === connection.id).enabled = false; };
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, pad('First question', 1500), { agents: [{ provider: connection.id }], mode: 'full', isolate: false });
  await kit.until(session.id, idle);
  await kit.call('POST', 'sessions/' + session.id + '/messages', { text: 'Second question' });
  const view = await kit.until(session.id, v => v.session.status === 'error');
  assert.match(view.items.at(-1).text, /turned off under Models/);
  assert.equal(api.chats().length, 3, 'the summary was made, the request was not repeated');
});
