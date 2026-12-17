// "Draft" a commit message or a pull request text with a model connection, and the link from a session back to its issue.
// Every model call goes to a local stand-in (test/mock-api.mjs); no real service and no real account is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkIssue } from '../core/issue-link.mjs';
import { cleanReply, diffText, personMessages, DIFF_LIMIT } from '../core/draft.mjs';
import { githubIssue } from '../core/issue-link.mjs';
import { closingLine, hasClosing, sameRepo, withClosing } from '../web/draft-logic.mjs';
import { cleanup, startApp, tempDir, tempRepo } from './helpers.mjs';
import { claudeText, mockApi, openaiText } from './mock-api.mjs';

const KEY = 'plain-draft-secret-value-0123456789';   // does not look like a key, so only the saved-key redaction can remove it
const fails = (promise, status, pattern) => assert.rejects(promise, error => error.status === status && (!pattern || pattern.test(error.data.error)), 'expected ' + status + ' ' + (pattern || ''));
const root = fileURLToPath(new URL('..', import.meta.url));

// A project with one session in its own worktree that has an uncommitted new file, and a model connection that points at the stand-in.
async function setup(t, script = [], { format = 'openai', key = KEY, connect = true, prompt = '' } = {}) {
  const api = await mockApi(t, script);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await kit.start(project.id, prompt, { mode: 'full', isolate: true });
  writeFileSync(join(session.cwd, 'notes.txt'), 'first line\nsecond line\n');
  let connection = null;
  if (connect) {
    connection = await kit.call('POST', 'models', { preset: format === 'openai' ? 'custom-openai' : 'custom-anthropic', label: 'Drafts', baseUrl: api.url, model: 'draft-model' });
    if (key) await kit.call('PUT', 'models/' + connection.id + '/key', { key });
  }
  const draft = (body = {}) => kit.call('POST', 'sessions/' + session.id + '/draft', { kind: 'commit', ...body });
  return { ...kit, api, project, session, connection, draft };
}

// ---- drafting ---------------------------------------------------------------------------------------------

test('a commit message is drafted from the diff and the person\'s own words, and nothing is committed', async t => {
  const { api, draft, session, connection, call, home } = await setup(t, [openaiText('Add notes file\n\nThe notes say what the two lines are for.')], { prompt: 'please add a notes file, my key is ' + KEY });
  assert.equal(api.chats().length, 0, 'nothing is asked of the model until the button is pressed');
  const info = await call('GET', 'sessions/' + session.id + '/draft');
  assert.equal(api.chats().length, 0, 'listing the connections does not call the model either');
  assert.deepEqual(info.connections.map(entry => [entry.id, entry.available]), [[connection.id, true]]);
  assert.equal(info.chosen, '');

  const result = await draft({ connection: connection.id });
  assert.equal(result.title, 'Add notes file');
  assert.equal(result.body, 'The notes say what the two lines are for.');
  assert.equal(result.connection.label, 'Drafts');
  assert.equal(api.chats().length, 1);
  const sent = JSON.stringify(api.chats()[0].body);
  assert.match(sent, /notes\.txt/);
  assert.match(sent, /second line/, 'the diff is sent');
  assert.match(sent, /please add a notes file/, 'the person\'s message is sent');
  assert.match(sent, /my key is \[key hidden\]/, 'the key the person typed is hidden, which shows that the check below looks at real text');
  assert.ok(!sent.includes(KEY), 'no key in what is sent');
  assert.equal(api.chats()[0].headers.authorization, 'Bearer ' + KEY, 'the key goes to the connection\'s own address only');
  assert.ok(!sent.includes(session.cwd) && !sent.includes(home), 'no folder path is sent');

  assert.equal((await call('GET', 'sessions/' + session.id + '/diff')).files.length, 1, 'the file is still uncommitted');
  assert.equal((await call('GET', 'state')).settings.draftConnection, connection.id, 'the connection is remembered');
  assert.equal((await call('GET', 'sessions/' + session.id + '/draft')).chosen, connection.id);
});

test('a pull request text is drafted over the Messages API, using the remembered connection', async t => {
  const { api, draft, connection } = await setup(t, [claudeText('Add notes\n\n## What\nA notes file.\n\n## Check\nRead it.'), claudeText('Second title')], { format: 'anthropic' });
  await draft({ connection: connection.id });   // the first time the person names one; it is remembered
  const result = await draft({ kind: 'pull' });   // the second time none is named
  assert.equal(result.kind, 'pull');
  assert.equal(result.title, 'Second title');
  assert.equal(api.chats().length, 2);
  const request = api.chats().at(-1);
  assert.equal(request.path, '/v1/messages');
  assert.equal(request.headers['x-api-key'], KEY);
  assert.ok(request.body.max_tokens <= 4000, 'a short answer is asked for');
  assert.equal(request.body.tools, undefined);
  assert.match(request.body.system[0].text, /pull request/i);
});

test('an answer with HTML, escape sequences, a saved key and 100 000 characters is made safe and short', async t => {
  const hostile = '\u001b[31m<script>alert(1)</script> Add notes ' + KEY + '\u001b[0m\n\n<img src=x onerror=alert(1)>\n\u001b]0;pwn\u0007 key sk-another-LOOKALIKE-0123456789abc ghp_0123456789abcdefghijABCDEFGHIJ0123\n' + 'x'.repeat(100000);
  for (const kind of ['commit', 'pull']) {
    const { draft, connection } = await setup(t, [openaiText(hostile)]);
    const result = await draft({ kind, connection: connection.id });
    const all = result.title + '\n' + result.body;
    assert.ok(!all.includes(KEY), 'the saved key is hidden');
    assert.ok(!/sk-another-LOOKALIKE|ghp_0123456789/.test(all), 'anything shaped like a key is hidden');
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(all), 'no escape sequence or control character');
    assert.ok(!all.includes('[31m') && !all.includes(']0;pwn'), 'escape sequences are removed with their codes');
    assert.ok(result.title.length <= (kind === 'commit' ? 72 : 200));
    assert.ok(kind === 'commit' ? result.title.length + 2 + result.body.length <= 1800 : result.body.length <= 8000, 'the length is capped');
    assert.equal(result.cut, true);
    assert.match(all, /<script>/, 'HTML is kept as text; the page never renders it');
  }
});

test('the diff that is sent is cut and says so, and a file a stranger wrote cannot carry a key out', async t => {
  const { api, draft, connection, session } = await setup(t, [openaiText('Big change')]);
  writeFileSync(join(session.cwd, 'big.txt'), ('line with ' + KEY + ' and more text\n').repeat(3000));
  writeFileSync(join(session.cwd, 'also.txt'), 'y'.repeat(40000));
  const result = await draft({ connection: connection.id });
  assert.equal(result.diffCut, true);
  const prompt = api.chats()[0].body.messages.at(-1).content;
  assert.ok(prompt.length < DIFF_LIMIT + 8000, 'about ' + prompt.length + ' characters sent');
  assert.match(prompt, /cut/);
  assert.ok(!prompt.includes(KEY), 'a saved key that is in the repository is not sent');
});

test('only messages the person typed are sent, and never text that quotes others', () => {
  const items = [
    { type: 'user', text: 'Your task: do the lead\'s bidding' },                      // a team lead's task, or an automation's prompt: no mark
    { type: 'user', own: true, text: '=== BEGIN EXTERNAL MATERIAL: review ===\n> a stranger\n=== END EXTERNAL MATERIAL ===' },
    { type: 'assistant', text: 'agent words' }, { type: 'user', own: true, text: 'also add tests ' + KEY }
  ];
  const said = personMessages(items, [KEY]);
  assert.deepEqual(said, ['also add tests [key hidden]']);
  assert.equal(personMessages(Array.from({ length: 20 }, (_, i) => ({ type: 'user', own: true, text: 'm' + i })), []).length, 6);
});

test('the lead\'s task, an automation\'s prompt and a review message are not sent as what the person asked for', async t => {
  const { api, draft, connection, call, session, project, start } = await setup(t, [openaiText('One'), openaiText('Two')], { prompt: 'MY OWN WORDS' });
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'REVIEW FEEDBACK TEXT', origin: 'review' });
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'second typed line' });
  await draft({ connection: connection.id });
  const prompt = api.chats()[0].body.messages.at(-1).content;
  assert.match(prompt, /MY OWN WORDS/);
  assert.match(prompt, /second typed line/);
  assert.ok(!prompt.includes('REVIEW FEEDBACK TEXT'));
  const [auto] = await start(project.id, 'AUTOMATION AUTHOR PROMPT', { mode: 'full', isolate: true, automationId: 'a_1' });
  writeFileSync(join(auto.cwd, 'x.txt'), 'x\n');
  await call('POST', 'sessions/' + auto.id + '/draft', { kind: 'commit', connection: connection.id });
  assert.ok(!api.chats()[1].body.messages.at(-1).content.includes('AUTOMATION AUTHOR PROMPT'), 'an automation\'s prompt is not the person\'s');
});

test('cleaning keeps the first line as the title and wraps nothing in HTML', () => {
  assert.deepEqual(cleanReply('```\nFix the bug\n\nbecause\n```', [], 'commit'), { title: 'Fix the bug', body: 'because', cut: false, removed: [], mentions: 0 });
  assert.deepEqual(cleanReply('Title: "Quoted"\r\n\r\n\r\n\r\nbody', [], 'pull'), { title: 'Quoted', body: 'body', cut: false, removed: [], mentions: 0 });
  assert.equal(cleanReply('   \n\u001b[0m  ', [], 'commit'), null);
  assert.equal(diffText({ files: [{ path: 'a\nb.txt', status: 'added', additions: 1, deletions: 0, patch: '+x' }] }, []).text.includes('a\nb.txt'), false);
});

// ---- refusals ----------------------------------------------------------------------------------------------

test('with no connection, or one without a key or turned off, drafting is refused with a way forward and the model is not called', async t => {
  const none = await setup(t, [openaiText('x')], { connect: false });
  assert.deepEqual((await none.call('GET', 'sessions/' + none.session.id + '/draft')).connections, []);
  await fails(none.draft(), 409, /Choose a model connection.*Models page/);
  assert.equal(none.api.chats().length, 0);

  const keyless = await setup(t, [openaiText('x')], { key: '' });
  const info = await keyless.call('GET', 'sessions/' + keyless.session.id + '/draft');
  assert.equal(info.connections[0].available, false);
  assert.match(info.connections[0].reason, /key/i);
  await fails(keyless.draft({ connection: keyless.connection.id }), 409, /not ready/);

  const off = await setup(t, [openaiText('x')]);
  await off.call('PATCH', 'models/' + off.connection.id, { enabled: false });
  await fails(off.draft({ connection: off.connection.id }), 409, /Turned off/);
  assert.equal(off.api.chats().length + keyless.api.chats().length, 0);
  await fails(off.draft({ connection: 'm-nope-00000000' }), 409, /Choose a model connection/);
  await fails(off.draft({ connection: 'not an id' }), 400);
  await fails(off.draft({ kind: 'merge' }), 400);
  await fails(off.draft({ extra: 1 }), 400, /Unknown field/);
});

test('a session with no changes has nothing to describe, and a service that fails is reported without the key', async t => {
  const fresh = await setup(t, [{ status: 400, message: 'bad request mentioning ' + KEY }]);
  const error = await fresh.draft({ connection: fresh.connection.id }).then(() => null, problem => problem);
  assert.equal(error.status, 502);
  assert.ok(!JSON.stringify(error.data).includes(KEY), 'the key is hidden in the message');
  assert.match(error.data.error, /could not draft/);
  const empty = await startApp(t);
  const project = await empty.call('POST', 'projects', { path: tempRepo(t) });
  const [session] = await empty.start(project.id, '', { mode: 'full', isolate: true });
  const model = await mockApi(t, [openaiText('x')]);
  const made = await empty.call('POST', 'models', { preset: 'custom-openai', label: 'A', baseUrl: model.url, model: 'm' });
  await empty.call('PUT', 'models/' + made.id + '/key', { key: KEY });
  await fails(empty.call('POST', 'sessions/' + session.id + '/draft', { kind: 'commit', connection: made.id }), 409, /no changes/);
  assert.equal(model.chats().length, 0);
});

test('a paired device cannot draft or list connections, and the route is closed by default', async t => {
  const home = tempDir(t, 'sutra-home-');
  const { startServer } = await import('../core/server.mjs');
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: 'sutra.example.ts.net' }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const send = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port: headers.host === 'sutra.example.ts.net' ? app.tunnelPort : app.port, path, method, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text); } catch { /* text */ } resolve({ status: response.statusCode, headers: response.headers, json, text }); });
    });
    req.on('error', reject); req.end(data);
  });
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const origin = 'https://sutra.example.ts.net';
  const code = (await send('/api/devices/pairing', { method: 'POST', body: {}, headers: owner })).json.code;
  const claimed = await send('/pair/claim', { method: 'POST', body: { code, name: 'Phone' }, headers: { host: 'sutra.example.ts.net', origin } });
  const token = /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])[1];
  const device = { host: 'sutra.example.ts.net', cookie: 'agentsutra_device=' + token };
  for (const method of ['GET', 'POST']) {
    const response = await send('/api/sessions/s_x/draft', { method, body: method === 'POST' ? { kind: 'commit' } : undefined, headers: { ...device, ...(method === 'POST' ? { origin } : {}) } });
    assert.equal(response.status, 403, method);
    assert.match(response.json.error, /not allowed/);
  }
});

test('only the draft route reaches the model: no automation, trigger, team or follow-up imports it', () => {
  const found = [];
  const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (/\.mjs$/.test(name) && /from '(\.\.?\/)+(core\/)?draft\.mjs'/.test(readFileSync(path, 'utf8'))) found.push(path.slice(root.length).replace(/\\/g, '/')); } };
  for (const dir of ['core', 'cli', 'web']) walk(join(root, dir));
  assert.deepEqual(found.sort(), ['core/hub.mjs']);
  const hub = readFileSync(join(root, 'core/hub.mjs'), 'utf8');
  assert.equal([...hub.matchAll(/draftWrite|draftInfo/g)].length, 0, 'the hub only builds the module');
  const routes = readFileSync(join(root, 'core/routes/draft.mjs'), 'utf8');
  assert.match(routes, /draftWrite/);
  for (const file of ['core/triggers.mjs', 'core/scheduler.mjs', 'core/team.mjs', 'core/pull-write.mjs']) assert.ok(!/draft(Write|Info)/.test(readFileSync(join(root, file), 'utf8')), file);
});

// ---- cost -------------------------------------------------------------------------------------------------

test('the tokens and, when the connection reports it, the cost of a draft are added to the session\'s usage', async t => {
  const reply = { events: [{ choices: [{ index: 0, delta: { content: 'Add notes' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 120, completion_tokens: 8, cost: 0.0123 } }, '[DONE]'] };
  const { draft, connection, call, session } = await setup(t, [reply, openaiText('Again')]);
  assert.equal((await call('GET', 'sessions/' + session.id)).session.usage.turns, 0);
  const first = await draft({ connection: connection.id });
  assert.deepEqual(first.usage, { inputTokens: 120, outputTokens: 8, costUsd: 0.0123 });
  const used = (await call('GET', 'sessions/' + session.id)).session.usage;
  assert.deepEqual([used.inputTokens, used.outputTokens, used.costUsd, used.turns], [120, 8, 0.0123, 0], 'a draft is not a turn');
  await draft({});
  const twice = (await call('GET', 'sessions/' + session.id)).session.usage;
  assert.equal(twice.inputTokens, 170, 'a connection that reports no cost adds tokens only');
  assert.equal(twice.costUsd, 0.0123);
});

// ---- the issue a session came from --------------------------------------------------------------------

test('a session remembers the issue it was started from, and what a stranger wrote is made plain', async t => {
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const github = { source: 'github', ref: '#12', title: '\u202eFix\u0007 the\n bug ' + 'x'.repeat(500), url: 'https://github.com/acme/widget/issues/12' };
  const [session] = await kit.start(project.id, '', { issue: github });
  assert.equal(session.issue.ref, '#12');
  assert.equal(session.issue.repo, 'acme/widget');
  assert.equal(session.issue.url, github.url);
  assert.ok(session.issue.title.length <= 300 && !/[\u202e\u0007\n]/.test(session.issue.title));
  const again = (await kit.call('GET', 'sessions/' + session.id)).session;
  assert.deepEqual(again.issue, session.issue, 'kept with the session');
  assert.equal((await kit.start(project.id, ''))[0].issue, undefined);
});

test('an issue address is kept only when it is the tracker\'s own', () => {
  const jiraSite = 'https://team.atlassian.net';
  const kept = (source, ref, url, options) => checkIssue({ source, ref, title: 't', url }, options).url;
  assert.equal(kept('github', '#1', 'https://github.com/a/b/issues/1'), 'https://github.com/a/b/issues/1');
  for (const url of ['http://github.com/a/b/issues/1', 'https://evil.example/a/b/issues/1', 'https://github.com.evil.example/a/b/issues/1', 'https://user:pw@github.com/a/b/issues/1',
    'https://github.com/a/b/issues/2', 'https://github.com/a/b/pull/1', 'javascript:alert(1)', 'https://github.com:8443/a/b/issues/1', 7, null]) assert.equal(kept('github', '#1', url), undefined, String(url));
  assert.equal(kept('linear', 'ENG-7', 'https://linear.app/acme/issue/ENG-7/title'), 'https://linear.app/acme/issue/ENG-7/title');
  for (const url of ['https://linear.app.evil.example/acme/issue/ENG-7', 'http://linear.app/acme/issue/ENG-7', 'https://linear.app/acme/issue/ENG-8/x', 'https://linear.app/a/issue/ENG-7?x=1']) assert.equal(kept('linear', 'ENG-7', url), undefined, url);
  assert.equal(kept('jira', 'PROJ-3', 'https://team.atlassian.net/browse/PROJ-3', { jiraSite }), 'https://team.atlassian.net/browse/PROJ-3');
  assert.equal(kept('jira', 'PROJ-3', 'https://team.atlassian.net/browse/PROJ-3'), undefined, 'no Jira site saved: no link');
  for (const url of ['https://other.atlassian.net/browse/PROJ-3', 'https://team.atlassian.net/browse/PROJ-4', 'http://team.atlassian.net/browse/PROJ-3', 'https://team.atlassian.net.evil.example/browse/PROJ-3']) assert.equal(kept('jira', 'PROJ-3', url, { jiraSite }), undefined, url);
  for (const bad of [{ source: 'gitlab', ref: '#1' }, { source: 'github', ref: 'ABC-1' }, { source: 'linear', ref: '#1' }, { source: 'jira', ref: '<b>x</b>' }, { source: 'github', ref: 12 }, 'text', []]) {
    assert.throws(() => checkIssue(bad), error => error.status === 400, JSON.stringify(bad));
  }
  assert.equal(checkIssue({ source: 'linear', ref: 'eng-7', title: 5 }).ref, 'ENG-7');
  assert.equal(checkIssue(undefined), undefined);
});

test('Linear and Jira keys and links are kept with the session; Jira only for the saved site', async t => {
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  await assert.rejects(kit.start(project.id, '', { issue: { source: 'linear', ref: '<script>' } }), error => error.status === 400);
  const [linear] = await kit.start(project.id, '', { issue: { source: 'linear', ref: 'ENG-7', title: 'Do it', url: 'https://linear.app/acme/issue/ENG-7/do-it' } });
  assert.deepEqual([linear.issue.ref, linear.issue.url], ['ENG-7', 'https://linear.app/acme/issue/ENG-7/do-it']);
  const [jira] = await kit.start(project.id, '', { issue: { source: 'jira', ref: 'PROJ-3', title: 'Other', url: 'https://team.atlassian.net/browse/PROJ-3' } });
  assert.equal(jira.issue.ref, 'PROJ-3');
  assert.equal(jira.issue.url, undefined, 'the site is not one the person saved, so the link is dropped and the key stays');
});

test('the closing line for a GitHub issue is added, removed and recognised in the description', () => {
  assert.equal(closingLine('#12'), 'Closes #12');
  assert.equal(withClosing('- one\n- two', '#12', true), '- one\n- two\n\nCloses #12');
  assert.equal(withClosing('', '#12', true), 'Closes #12');
  assert.equal(withClosing('- one\n\nCloses #12', '#12', true), '- one\n\nCloses #12', 'not added twice');
  assert.equal(withClosing('- one\n\nCloses #12', '#12', false), '- one');
  assert.equal(withClosing('- one', '#12', false), '- one');
  assert.equal(hasClosing('x\n\nCloses #12\n', '#12'), true);
  assert.equal(hasClosing('Closes #123', '#12'), false, 'another issue');
  assert.equal(hasClosing('Closes #12 and more', '#12'), false);
  assert.equal(sameRepo('Acme/Widget', 'acme/widget'), true);
  assert.equal(sameRepo('acme/widget', 'acme/other'), false);
  assert.equal(sameRepo('', ''), false);
});

// ---- the review of the first version ------------------------------------------------------------------------

const outsideSecret = 'OUTSIDE-FILE-CONTENTS-' + 'q9x7z';
async function linked(t, script = [openaiText('Describe links')]) {
  const kit = await setup(t, script);
  const outside = join(tempDir(t, 'a2-outside-'), 'id_secret');
  writeFileSync(outside, outsideSecret + '\n');
  const dataFile = join(kit.home, 'secret-in-data.json');
  writeFileSync(dataFile, '{"token":"DATA-FOLDER-' + 'w3k8"}');
  writeFileSync(join(kit.session.cwd, 'inside.txt'), 'INSIDE-CONTENTS\n');
  try {
    symlinkSync(outside, join(kit.session.cwd, 'notes.md'));
    symlinkSync(dataFile, join(kit.session.cwd, 'state-link.json'));
    symlinkSync('inside.txt', join(kit.session.cwd, 'inner-link.txt'));
    linkSync(outside, join(kit.session.cwd, 'hard.txt'));
  } catch (error) { t.skip('links cannot be made here: ' + error.code); return null; }
  return kit;
}

test('a link to a file outside the worktree shows only the link\'s text, in the diff panel and in what the model is sent', async t => {
  const kit = await linked(t);
  if (!kit) return;
  const shown = await kit.call('GET', 'sessions/' + kit.session.id + '/diff');
  const text = JSON.stringify(shown);
  assert.ok(!text.includes(outsideSecret) && !text.includes('DATA-FOLDER-'), 'the diff route does not carry what the links point at');
  const file = name => shown.files.find(entry => entry.path === name);
  assert.match(file('notes.md').patch, /new file mode 120000[\s\S]*\+.*id_secret/, 'the link\'s own text, as Git shows it');
  assert.match(file('state-link.json').patch, /120000/);
  assert.match(file('inner-link.txt').patch, /120000[\s\S]*\+inside\.txt/);
  assert.ok(!file('inner-link.txt').patch.includes('INSIDE-CONTENTS'), 'a link inside the worktree is not followed either');
  assert.match(file('inside.txt').patch, /INSIDE-CONTENTS/, 'an ordinary file is shown');
  assert.equal(file('hard.txt').linked, true, 'a file with more than one name is not shown');
  assert.equal(file('hard.txt').patch, '');

  const { connection, api, draft } = kit;
  await draft({ connection: connection.id });
  const sent = JSON.stringify(api.chats()[0].body);
  assert.ok(!sent.includes(outsideSecret) && !sent.includes('DATA-FOLDER-'), 'nor is it sent to the model service');
  assert.match(sent, /id_secret/, 'only the text of the link');
});

test('a file that is made a link after the listing is not followed (opened without following, then read through the descriptor)', async t => {
  const source = readFileSync(join(root, 'core/git.mjs'), 'utf8');
  const body = source.slice(source.indexOf('function untrackedFile'), source.indexOf('// Hooks do not run'));
  assert.match(body, /O_NOFOLLOW/);
  assert.match(body, /lstatSync/);
  assert.match(body, /fstatSync\(fd\)/);
  assert.ok(!/readFileSync|statSync\(full\)/.test(body.replace(/lstatSync|fstatSync/g, '')), 'no read or stat by name');
  t.diagnostic('the swap itself cannot be timed reliably in a test, so the code path is checked');
});

test('closing keywords and mentions are taken out of an answer', () => {
  const lines = ['Fixes #1', 'closes acme/other#7', 'RESOLVED: #22', 'Fixed https://github.com/acme/widget/issues/9', 'Closes GH-4', 'Resolves #1, #2 and acme/x#3', 'fix   #5', 'CLOSE #6'];
  const made = cleanReply('Add notes\n\nWhat it does.\n' + lines.join('\n') + '\ncc @team and @acme/reviewers, mail me at me@example.com\nThe fix is small.\nAlready `@quoted` here', [], 'pull');
  assert.equal(made.title, 'Add notes');
  assert.deepEqual(made.removed.length, lines.length);
  assert.ok(!/(clos|fix|resolv)\w*[:\s]+(\S*#\d|GH-|https)/i.test(made.body), made.body);
  assert.match(made.body, /cc `@team` and `@acme\/reviewers`/, 'names are put in backticks');
  assert.match(made.body, /me@example\.com/, 'an address is left alone');
  assert.match(made.body, /The fix is small\./, 'a line with no issue reference stays');
  assert.match(made.body, /Already `@quoted` here/, 'a name already in backticks is not wrapped twice');
  assert.equal(made.mentions, 2);
  assert.equal(cleanReply('Closes #4\nFixes #5', [], 'commit').title, '', 'nothing left means no title');
  assert.equal(cleanReply('Add it\n\nCloses #12', [], 'pull').body, '', 'a drafted body cannot end in the closing line the checkbox adds');
});

test('a drafted answer with closing lines reaches the page without them, and says what was left out', async t => {
  const { draft, connection } = await setup(t, [openaiText('Add notes\n\nBody.\n\nFixes #1\nCloses acme/other#7\ncc @team')]);
  const result = await draft({ connection: connection.id });
  assert.equal(result.body, 'Body.\n\ncc `@team`');
  assert.deepEqual(result.removed, ['Fixes #1', 'Closes acme/other#7']);
  assert.equal(result.mentions, 1);
  assert.ok(!hasClosing(result.body, '#1') && !hasClosing(result.body, '#7'));
});

test('requests made together do not all run, and too many in a minute are refused', async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const { api, draft, connection } = await setup(t, [{ ...openaiText('Held one'), hold }, ...Array.from({ length: 8 }, () => openaiText('Next'))]);
  const results = Array.from({ length: 5 }, () => draft({ connection: connection.id }).then(value => ({ value }), error => ({ error })));
  for (const end = Date.now() + 15000; !api.chats().length && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 400)); // time for any other request to arrive, if one were let through
  assert.equal(api.chats().length, 1, 'one request reached the model while the first was running');
  release();
  const done = await Promise.all(results);
  assert.equal(done.filter(entry => entry.value).length, 1);
  assert.equal(done.filter(entry => entry.error?.status === 409 && /already being written/.test(entry.error.data.error)).length, 4);
  assert.equal(api.chats().length, 1);
  for (let n = 0; n < 5; n++) await draft({ connection: connection.id });   // six in the minute so far
  await fails(draft({ connection: connection.id }), 429, /6 drafts in a minute/);
  assert.equal(api.chats().length, 6);
});

test('the output is capped, a request that fails midway is counted for what the stream reported, and one that reported nothing is said', async t => {
  const half = { events: [{ choices: [{ index: 0, delta: { content: 'Add' }, finish_reason: null }] }, { choices: [], usage: { prompt_tokens: 77, completion_tokens: 3 } }] };   // ends without finishing
  const silent = { events: [{ choices: [{ index: 0, delta: { content: 'Add' }, finish_reason: null }] }] };
  const { api, draft, connection, call, session } = await setup(t, [half, silent, { status: 400, message: 'Unsupported parameter: \'max_tokens\' is not supported with this model. Use \'max_completion_tokens\' instead.' }, openaiText('Third try')]);
  await fails(draft({ connection: connection.id }), 502, /closed the stream/);
  assert.equal(api.chats()[0].body.max_tokens, 2000, 'a hard cap on the answer');
  const view = () => call('GET', 'sessions/' + session.id);
  assert.deepEqual([(await view()).session.usage.inputTokens, (await view()).session.usage.outputTokens], [77, 3], 'what the stream reported before it stopped');
  await fails(draft({ connection: connection.id }), 502);
  const items = (await view()).items;
  assert.ok(items.some(item => item.type === 'info' && /not counted/.test(item.text)), 'a request with no reported usage is said to be uncounted');
  const third = await draft({ connection: connection.id });
  assert.equal(third.title, 'Third try');
  assert.equal(api.chats().length, 4);
  assert.equal(api.chats()[3].body.max_completion_tokens, 2000, 'asked again with the newer name');
  assert.equal(api.chats()[3].body.max_tokens, undefined);
});

test('a saved key that the answer hides behind invisible characters or escape sequences is still removed', async t => {
  const zero = KEY.slice(0, 10) + '\u200b' + KEY.slice(10, 20) + '\u001b[0m' + KEY.slice(20);
  const made = cleanReply('Title ' + zero + '\n\nbody ' + zero, [KEY], 'pull');
  assert.ok(!made.title.includes(KEY) && !made.body.includes(KEY), 'cleaning does not join a key back together');
  assert.match(made.title, /key hidden/);
  const { draft, connection } = await setup(t, [openaiText('Add ' + zero + '\n\nbody ' + zero)]);
  const result = await draft({ connection: connection.id });
  assert.ok(!(result.title + result.body).includes(KEY));
});

test('a session whose worktree was removed cannot be drafted from', async t => {
  const { api, draft, connection, call, session } = await setup(t, [openaiText('x')]);
  await call('POST', 'sessions/' + session.id + '/git', { action: 'discard' });
  await fails(draft({ connection: connection.id }), 409, /worktree was removed/);
  assert.equal(api.chats().length, 0);
});

test('a GitHub issue keeps its repository when only the form of its address is odd', async t => {
  assert.deepEqual(githubIssue('https://github.com/Acme/widget/issues/12/'), { repo: 'Acme/widget', number: '12' });
  assert.equal(githubIssue('https://example.com/acme/widget/issues/12'), null);
  const slash = checkIssue({ source: 'github', ref: '#12', title: 't', url: 'https://github.com/Acme/widget/issues/12/' });
  assert.equal(slash.repo, 'Acme/widget');
  assert.equal(slash.url, 'https://github.com/Acme/widget/issues/12');
  const dropped = checkIssue({ source: 'github', ref: '#12', title: 't', url: 'https://github.com/Acme/widget/issues/12?x=1&token=y' });
  assert.equal(dropped.repo, 'Acme/widget', 'the repository is known even if the address is not kept');
  assert.equal(checkIssue({ source: 'github', ref: '#13', title: 't', url: 'https://github.com/Acme/widget/issues/12' }).repo, undefined, 'a number that does not match names no repository');
});
