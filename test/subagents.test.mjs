// Sub-agents of the built-in agent: the task tool, in both API formats. The service is a local stand-in
// that answers from the request itself (which agent is asking, and for how many times), so children
// that run side by side get the right replies whatever order their requests arrive in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, idle, texts, waiting } from './helpers.mjs';
import { claude, openai, pairsIntact, sutraApp } from './sutra-kit.mjs';
import { LIMITS } from '../core/sutra/subagents.mjs';

const formats = [
  { api: 'anthropic', reply: claude, config: url => ({ api: 'anthropic', baseUrl: url, model: 'claude-opus-5-5' }) },
  { api: 'openai', reply: openai, config: url => ({ api: 'openai', baseUrl: url + '/v1', model: 'local-model' }) }
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const asText = content => typeof content === 'string' ? content : (content || []).map(block => block.text || '').join('');
const messagesOf = (api, body) => api === 'openai' ? body.messages.slice(1) : body.messages;
const toolNames = (api, body) => (body.tools || []).map(tool => api === 'openai' ? tool.function.name : tool.name);
const resultsOf = (api, body) => {
  const messages = messagesOf(api, body), last = messages.at(-1);
  if (api === 'openai') {
    const tail = [];
    for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) tail.unshift({ id: messages[i].tool_call_id, text: messages[i].content });
    return tail;
  }
  return (Array.isArray(last?.content) ? last.content : []).filter(block => block.type === 'tool_result').map(block => ({ id: block.tool_use_id, text: block.content, error: !!block.is_error }));
};

// handler({ api, kind: 'parent' | 'child', label, nth, body, closed }) returns a reply, { status, message },
// or nothing to leave the request open until the caller gives up.
async function service(t, handler) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', async () => {
      const body = JSON.parse(raw), api = request.url.includes('chat/completions') ? 'openai' : 'anthropic';
      const first = asText(messagesOf(api, body)[0].content);
      const child = first.startsWith('You are a sub-agent');
      const label = child ? first.split('Your task:\n\n')[1].split(/\W/)[0] : 'parent';
      const entry = { api, body, label, kind: child ? 'child' : 'parent', headers: request.headers, aborted: false, nth: requests.filter(item => item.label === label).length };
      requests.push(entry);
      const closed = new Promise(resolve => response.on('close', () => { entry.aborted = !response.writableEnded; resolve(); }));
      let step;
      try { step = await handler({ ...entry, closed }); } catch (error) { step = { status: 500, message: error.message }; }
      if (!step || response.destroyed) return;
      if (step.status) { response.writeHead(step.status, { 'content-type': 'application/json' }); return response.end(JSON.stringify({ error: { message: step.message || 'failed' } })); }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of step.events) response.write((event?.type ? 'event: ' + event.type + '\n' : '') + 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n');
      response.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const of = label => requests.filter(item => item.label === label);
  return { url: 'http://127.0.0.1:' + server.address().port, requests, of, children: () => requests.filter(item => item.kind === 'child'), parents: () => of('parent') };
}

// Every request, parent's and child's, is a valid conversation, and the Anthropic ones keep the existing rules.
function assertValid(format, api) {
  for (const request of api.requests) {
    pairsIntact(format.api, messagesOf(format.api, request.body));
    if (format.api === 'anthropic') {
      assert.deepEqual(request.body.cache_control, { type: 'ephemeral' });
      assert.equal(request.headers['anthropic-version'], '2026-10-21');
      assert.deepEqual(request.body.system, api.requests[0].body.system, 'a child has the parent\'s system prompt');
    } else assert.equal(request.body.messages[0].content, api.requests[0].body.messages[0].content);
  }
}
const task = (id, label, extra = {}) => ({ id, name: 'task', input: { description: 'Look at ' + label, prompt: label + ': find the answer.', ...extra } });
const taskItems = view => view.items.filter(item => item.type === 'tool' && item.name === 'task');

for (const format of formats) {
  const { reply } = format;
  const start = async (t, handler, options = {}) => {
    const api = await service(t, handler);
    const app = await sutraApp(t, format.config(api.url));
    return { api, ...app, session: await app.begin(options.prompt || 'Work on it', { mode: options.mode || 'full' }) };
  };

  test(`${format.api}: a read-only sub-agent works alone and only its answer reaches the parent`, async t => {
    const { api, until, session } = await start(t, ({ kind, nth, body }) => kind === 'parent'
      ? nth === 0 ? reply('Delegating.', { input: 200, tools: [task('call_1', 'ALPHA')] }) : reply('The answer is 42.', { input: 300 })
      : nth === 0 ? reply('', { input: 150, tools: [{ id: 'inner_1', name: 'list_files', input: {} }] }) : reply('Found it: 42 in README.md.', { input: 180 }));
    const view = await until(session.id, idle);
    assert.match(texts(view), /The answer is 42/);
    assert.equal(api.requests.length, 4);

    const one = api.parents()[0], child = api.of('ALPHA')[0], last = api.parents()[1];
    // The child starts empty: the prompt, nothing of the parent's conversation, and only the tools that read.
    assert.equal(messagesOf(format.api, child.body).length, 1);
    assert.doesNotMatch(JSON.stringify(child.body.messages), /Work on it/);
    assert.match(asText(messagesOf(format.api, child.body)[0].content), /ALPHA: find the answer/);
    assert.deepEqual(toolNames(format.api, child.body).sort(), ['list_files', 'read_file', 'search']);
    assert.ok(toolNames(format.api, one.body).includes('task') && toolNames(format.api, one.body).includes('write_file'));
    assert.match(format.api === 'anthropic' ? one.body.system[0].text : one.body.messages[0].content, /task tool hands a self-contained piece of work/);
    // The parent got the answer as the tool result, and nothing of the child's steps.
    const sent = resultsOf(format.api, last.body);
    assert.deepEqual(sent.map(result => result.id), ['call_1']);
    assert.equal(sent[0].text.replace(/^Error: /, ''), 'Found it: 42 in README.md.');
    assert.doesNotMatch(JSON.stringify(last.body.messages), /inner_1|list_files/);
    assertValid(format, api);

    // One tool item for the call, with the steps, the counts and the answer; the child's own steps are not items.
    const items = taskItems(view);
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'ok');
    assert.equal(items[0].title, 'Look at ALPHA');
    assert.equal(items[0].requests, 2);
    assert.equal(items[0].output, 'Found it: 42 in README.md.');
    assert.deepEqual(items[0].steps.map(step => [step.title, step.status]), [['.', 'ok']]);
    assert.equal(items[0].inputTokens, 150 + 180);
    assert.equal(items[0].outputTokens, 40);
    assert.ok(items[0].ms >= 0);
    assert.equal(view.items.filter(item => item.type === 'tool').length, 1);
    // The child's tokens are in the session's totals, and the turn counts once.
    assert.equal(view.session.usage.inputTokens, 200 + 300 + 150 + 180);
    assert.equal(view.session.usage.outputTokens, 4 * 20);
    assert.equal(view.session.usage.turns, 1);
  });

  test(`${format.api}: two sub-agents in one reply run at the same time and their results come back in order`, async t => {
    let arrived = 0, gate;
    const both = new Promise(resolve => { gate = resolve; });
    const { api, until, session } = await start(t, async ({ kind, label, nth }) => {
      if (kind === 'parent') return nth === 0 ? reply('', { tools: [task('same_id', 'ALPHA'), task('other_id', 'BETA')] }) : reply('Both done.');
      if (++arrived === 2) gate();
      await Promise.race([both, sleep(5000)]);
      if (arrived < 2) return { status: 400, message: 'the children did not overlap' };
      return reply(label + ' DONE');
    });
    const view = await until(session.id, idle);
    assert.match(texts(view), /Both done/);
    const results = resultsOf(format.api, api.parents()[1].body);
    assert.deepEqual(results.map(result => result.id), ['same_id', 'other_id']);
    assert.deepEqual(results.map(result => result.text), ['ALPHA DONE', 'BETA DONE']);
    assertValid(format, api);
    assert.deepEqual(taskItems(view).map(item => item.status), ['ok', 'ok']);
  });

  test(`${format.api}: at most three sub-agents run at once and the rest wait`, async t => {
    let running = 0, peak = 0, release;
    const open = new Promise(resolve => { release = resolve; });
    const labels = ['AA', 'BB', 'CC', 'DD', 'EE'];
    const { api, until, session } = await start(t, async ({ kind, label, nth }) => {
      if (kind === 'parent') return nth === 0 ? reply('', { tools: labels.map((name, index) => task('c' + index, name)) }) : reply('All five came back.');
      running++; peak = Math.max(peak, running);
      await open;
      running--;
      return reply(label + ' DONE');
    });
    for (let i = 0; i < 200 && api.children().length < LIMITS.parallel; i++) await sleep(25);
    await sleep(250);
    assert.equal(api.children().length, 3, 'a fourth did not start');
    const view = await until(session.id, v => taskItems(v).length === 5);
    assert.equal(taskItems(view).filter(item => item.queued).length, 2, 'the others show as waiting');
    release();
    await until(session.id, idle);
    assert.equal(peak, 3);
    assert.equal(api.children().length, 5);
    assert.deepEqual(resultsOf(format.api, api.parents()[1].body).map(result => result.text), labels.map(name => name + ' DONE'));
    assertValid(format, api);
  });

  test(`${format.api}: a sub-agent cannot start sub-agents`, async t => {
    const { api, until, session } = await start(t, ({ kind, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'ALPHA', { tools: 'all' })] }) : reply('Fine.')
      : nth === 0 ? reply('', { tools: [{ id: 'k1', name: 'task', input: { description: 'deeper', prompt: 'again' } }] }) : reply('Could not nest.'));
    const view = await until(session.id, idle);
    assert.ok(!toolNames(format.api, api.of('ALPHA')[0].body).includes('task'));
    assert.match(resultsOf(format.api, api.of('ALPHA')[1].body)[0].text, /cannot start other sub-agents/);
    assert.equal(api.children().length, 2, 'no grandchild');
    assert.deepEqual(taskItems(view).map(item => item.status), ['ok']);
    assertValid(format, api);
  });

  test(`${format.api}: in Ask mode a sub-agent with all tools asks before each edit and command, naming itself`, async t => {
    const { api, until, session, pending, decide } = await start(t, ({ kind, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'WRITER', { tools: 'all' })] }) : reply('Parent done.')
      : [
        () => reply('', { tools: [{ id: 'w1', name: 'write_file', input: { path: 'a.txt', content: 'a' } }] }),
        () => reply('', { tools: [{ id: 'w2', name: 'write_file', input: { path: 'b.txt', content: 'b' } }] }),
        () => reply('', { tools: [{ id: 'b1', name: 'bash', input: { command: 'echo hi > c.txt' } }] }),
        () => reply('Wrote two files; the command was declined.')][nth](), { mode: 'ask' });
    // The sub-agent itself is approved like a command, with its prompt shown.
    let view = await until(session.id, waiting);
    let request = pending(view);
    assert.equal(request.toolName, 'task');
    assert.equal(request.kind, 'task');
    assert.match(JSON.stringify(request.input), /WRITER: find the answer/);
    await decide(session.id, request, 'allow');
    // Each edit asks, says which sub-agent is asking, and "always" covers only that tool.
    view = await until(session.id, v => waiting(v) && pending(v).toolName === 'write_file');
    request = pending(view);
    assert.match(request.detail, /sub-agent: Look at WRITER/);
    assert.equal(request.diffs[0].path, 'a.txt');
    await decide(session.id, request, 'always');
    view = await until(session.id, v => waiting(v) && pending(v).toolName === 'bash');
    assert.match(pending(view).detail, /sub-agent: Look at WRITER/);
    await decide(session.id, pending(view), 'deny', { message: 'No shell, please.' });
    view = await until(session.id, idle);
    const edited = view.items.find(item => item.type === 'tool' && item.name === 'task');
    assert.equal(edited.status, 'ok');
    assert.deepEqual(edited.steps.map(step => [step.kind, step.status]), [['edit', 'ok'], ['edit', 'ok'], ['bash', 'error']]);
    const denied = resultsOf(format.api, api.of('WRITER')[3].body)[0];
    assert.match(denied.text, /No shell, please/, 'a denial reaches the child as it does for the parent');
    assert.ok(existsSync(join(session.cwd, 'a.txt')) && existsSync(join(session.cwd, 'b.txt')));
    assert.ok(!existsSync(join(session.cwd, 'c.txt')));
    assert.equal(view.items.filter(item => item.type === 'permission').length, 3);
    assertValid(format, api);
  });

  test(`${format.api}: a read-only sub-agent asks for nothing, and one that reads outside the folder asks as the parent would`, async t => {
    const outside = join(process.cwd(), 'package.json');
    const { api, until, session, pending, decide } = await start(t, ({ kind, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'READER')] }) : reply('Fine.')
      : nth === 0 ? reply('', { tools: [{ id: 'r1', name: 'list_files', input: {} }, { id: 'r2', name: 'read_file', input: { path: outside } }] }) : reply('Read both.'), { mode: 'ask' });
    const view = await until(session.id, waiting);
    assert.equal(pending(view).toolName, 'read_file', 'only the read outside the folder asks; the sub-agent itself did not');
    assert.match(pending(view).detail, /sub-agent: Look at READER\. Outside the working folder/);
    assert.equal(pending(view).canAlways, false);
    await decide(session.id, pending(view), 'allow');
    await until(session.id, idle);
    assertValid(format, api);
  });

  test(`${format.api}: in Plan mode a sub-agent can only read`, async t => {
    const { api, until, session } = await start(t, ({ kind, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'PLANNER', { tools: 'all' })] }) : reply('Plan ready.')
      : nth === 0 ? reply('', { tools: [{ id: 'w1', name: 'write_file', input: { path: 'x.txt', content: 'x' } }, { id: 'l1', name: 'list_files', input: {} }, { id: 'b1', name: 'bash', input: { command: 'echo no' } }] }) : reply('Only read.'), { mode: 'plan' });
    const view = await until(session.id, idle);
    assert.equal(view.items.filter(item => item.type === 'permission').length, 0, 'nothing asked');
    const results = resultsOf(format.api, api.of('PLANNER')[1].body);
    assert.match(results[0].text, /read-only/i);
    assert.doesNotMatch(results[1].text, /read-only/);
    assert.match(results[2].text, /read-only/i);
    assert.ok(!existsSync(join(session.cwd, 'x.txt')));
    assert.deepEqual(taskItems(view).map(item => item.steps.map(step => step.status)), [['error', 'ok', 'error']]);
    assertValid(format, api);
  });

  test(`${format.api}: Stop ends the parent and every sub-agent, and nothing is sent afterwards`, async t => {
    const { api, until, session, call } = await start(t, ({ kind }) => kind === 'parent' ? reply('', { tools: [task('p1', 'HANG1'), task('p2', 'HANG2')] }) : undefined);
    await until(session.id, () => api.children().length === 2);
    await call('POST', 'sessions/' + session.id + '/interrupt', {});
    const view = await until(session.id, idle);
    const count = api.requests.length;
    await sleep(300);
    assert.equal(api.requests.length, count, 'no request after Stop');
    assert.ok(api.children().every(request => request.aborted), 'the open requests were cut off');
    assert.deepEqual(taskItems(view).map(item => item.status), ['cancelled', 'cancelled']);
  });

  test(`${format.api}: Stop while a sub-agent waits for approval cancels the approval and sends nothing more`, async t => {
    const { api, until, session, call, pending } = await start(t, ({ kind, nth }) => kind === 'parent'
      ? reply('', { tools: [task('p1', 'ASKER', { tools: 'all' })] })
      : reply('', { tools: [{ id: 'b1', name: 'bash', input: { command: 'echo hi' } }] }), { mode: 'ask' });
    let view = await until(session.id, waiting);
    await call('POST', 'sessions/' + session.id + '/permissions/' + pending(view).id, { decision: 'allow' });   // the task itself
    view = await until(session.id, v => waiting(v) && pending(v).toolName === 'bash');
    const count = api.requests.length;
    assert.equal(count, 2);
    await call('POST', 'sessions/' + session.id + '/interrupt', {});
    view = await until(session.id, idle);
    await sleep(300);
    assert.equal(api.requests.length, count);
    assert.equal(view.items.filter(item => item.type === 'permission' && item.status === 'pending').length, 0);
    assert.equal(taskItems(view)[0].status, 'cancelled');
  });

  test(`${format.api}: deleting a session stops its sub-agents`, async t => {
    const { api, until, session, call } = await start(t, ({ kind }) => kind === 'parent' ? reply('', { tools: [task('p1', 'HANG1'), task('p2', 'HANG2')] }) : undefined);
    await until(session.id, () => api.children().length === 2);
    await call('DELETE', 'sessions/' + session.id);
    for (let i = 0; i < 100 && !api.children().every(request => request.aborted); i++) await sleep(25);
    assert.ok(api.children().every(request => request.aborted), 'both requests were cut off');
    const count = api.requests.length;
    await sleep(300);
    assert.equal(api.requests.length, count);
  });

  test(`${format.api}: a sub-agent stops after ${LIMITS.requests} model requests`, async t => {
    let n = 0;
    const { api, until, session } = await start(t, ({ kind, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'LOOPER')] }) : reply('Gave up on it.')
      : reply('', { tools: [{ id: 'loop' + (++n), name: 'list_files', input: {} }] }));
    const view = await until(session.id, idle);
    assert.equal(api.of('LOOPER').length, LIMITS.requests);
    const [item] = taskItems(view);
    assert.equal(item.status, 'error');
    assert.match(item.output, new RegExp(LIMITS.requests + ' model requests'));
    assert.equal(item.requests, LIMITS.requests);
    assert.equal(item.stepsTotal, LIMITS.requests);
    assert.ok(item.steps.length <= LIMITS.steps);
    const result = resultsOf(format.api, api.parents()[1].body)[0];
    assert.match(result.text, /model requests without finishing/);
    assert.match(texts(view), /Gave up/);
    assertValid(format, api);
  });

  test(`${format.api}: at most ${LIMITS.perTurn} sub-agents per turn, and the count starts again next turn`, async t => {
    const labels = Array.from({ length: LIMITS.perTurn + 1 }, (_, index) => 'W' + index);
    const { api, until, say, session } = await start(t, ({ kind, label, nth }) => {
      if (kind === 'child') return reply(label + ' DONE');
      if (nth === 0) return reply('', { tools: labels.map((name, index) => task('t' + index, name)) });
      if (nth === 1) return reply('First turn over.');
      return nth === 2 ? reply('', { tools: [task('again', 'NEXT')] }) : reply('Second turn over.');
    });
    let view = await until(session.id, idle);
    assert.equal(api.children().length, LIMITS.perTurn);
    const results = resultsOf(format.api, api.parents()[1].body);
    assert.equal(results.length, LIMITS.perTurn + 1);
    assert.match(results.at(-1).text, new RegExp('at most ' + LIMITS.perTurn + ' sub-agents'));
    assert.equal(taskItems(view).at(-1).status, 'error');
    view = await say(session, 'Go again');
    assert.equal(api.of('NEXT').length, 1, 'the next turn may start sub-agents again');
    assertValid(format, api);
  });

  test(`${format.api}: a sub-agent whose model request fails gives an error result and the parent carries on`, async t => {
    const { api, until, session } = await start(t, ({ kind, label, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'BROKEN'), task('p2', 'FINE')] }) : reply('One of two worked.')
      : label === 'BROKEN' ? { status: 400, message: 'invalid request from the stand-in' } : reply('FINE DONE'));
    const view = await until(session.id, idle);
    assert.match(texts(view), /One of two worked/);
    const [broken, fine] = taskItems(view);
    assert.equal(broken.status, 'error');
    assert.match(broken.output, /^The sub-agent failed: .*invalid request from the stand-in/);
    assert.equal(fine.status, 'ok');
    const results = resultsOf(format.api, api.parents()[1].body);
    assert.match(results[0].text, /sub-agent failed/);
    assert.equal(results[1].text, 'FINE DONE');
    assert.equal(view.session.status, 'idle');
    assertValid(format, api);
  });

  test(`${format.api}: a long answer is cut with a note, and bad input is refused without starting anything`, async t => {
    const { api, until, session } = await start(t, ({ kind, label, nth }) => kind === 'parent'
      ? nth === 0 ? reply('', { tools: [task('p1', 'LONG'), task('p2', 'ODD', { tools: 'everything' }), { id: 'p3', name: 'task', input: { description: 'no prompt' } }] }) : reply('Done.')
      : reply('x'.repeat(LIMITS.result + 500)));
    const view = await until(session.id, idle);
    assert.equal(api.children().length, 1);
    const [long, odd, missing] = resultsOf(format.api, api.parents()[1].body).map(result => result.text);
    assert.ok(long.length < LIMITS.result + 300);
    assert.match(long, /\[Cut: 500 more characters/);
    assert.match(odd, /"read" or "all"/);
    assert.match(missing, /Missing required field "prompt"/);
    assert.deepEqual(taskItems(view).map(item => item.status), ['ok', 'error', 'error']);
    assertValid(format, api);
  });
}

// The existing rule for the built-in agent on a saved connection: it is looked up again before every request.
for (const format of formats) {
  test(`${format.api}: a connection turned off while a sub-agent works stops everything before another request`, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const api = await service(t, async ({ kind, label, nth }) => {
      if (kind === 'parent') return nth === 0 ? format.reply('', { tools: [task('p1', 'ALPHA'), task('p2', 'BETA')] }) : format.reply('Should not be asked.');
      await gate;
      return nth === 0 ? format.reply('', { tools: [{ id: 'l1', name: 'list_files', input: {} }] }) : format.reply(label + ' DONE');
    });
    const kit = await sutraApp(t, format.config(api.url));
    const created = await kit.call('POST', 'models', { preset: format.api === 'openai' ? 'custom-openai' : 'custom-anthropic', label: 'Service', model: 'the-model', api: format.api, baseUrl: format.config(api.url).baseUrl });
    await kit.call('PUT', 'models/' + created.id + '/key', { key: 'sk-test-connection-key' });
    const session = await kit.begin('Go', { agents: [{ provider: created.id }] });
    await kit.until(session.id, () => api.children().length === 2);
    await kit.call('PATCH', 'models/' + created.id, { enabled: false });
    release();
    const view = await kit.until(session.id, v => v.session.status === 'error');
    assert.match(view.items.at(-1).text, /turned off under Models/);
    await sleep(300);
    assert.equal(api.requests.length, 3, 'the parent and the two first requests of the children, and nothing else');
    assert.deepEqual(taskItems(view).map(item => item.status), ['error', 'error']);
    assert.match(taskItems(view)[0].output, /turned off under Models/);
  });
}
