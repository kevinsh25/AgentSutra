// Search across sessions, read from the transcripts on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { cleanup, startApp, tempDir } from './helpers.mjs';
import { LIMITS } from '../core/search.mjs';

let n = 0;
const item = (type, extra) => ({ id: type[0] + '_' + (++n), seq: n, ts: 1700000000000 + n, type, ...extra });
const user = text => item('user', { text });
const reply = text => item('assistant', { text });
const tool = (title, output) => item('tool', { name: 'read_file', kind: 'read', title, status: 'ok', output });

async function seeded(t, sessions) {
  const kit = await startApp(t);
  const folders = [tempDir(t, 'sutra-a-'), tempDir(t, 'sutra-b-')];
  const projects = [await kit.call('POST', 'projects', { path: folders[0] }), await kit.call('POST', 'projects', { path: folders[1] })];
  const ids = [];
  for (const spec of sessions) {
    const [made] = await kit.start(projects[spec.project || 0].id, undefined, { isolate: false, title: spec.title });
    mkdirSync(kit.app.store.sessionDir(made.id), { recursive: true });
    for (const entry of spec.items || []) appendFileSync(join(kit.app.store.sessionDir(made.id), 'items.jsonl'), JSON.stringify(entry) + '\n');
    if (spec.archived) await kit.call('PATCH', 'sessions/' + made.id, { archived: true });
    ids.push(made.id);
  }
  return { ...kit, ids, projects };
}
const find = (kit, q) => kit.call('GET', 'search?q=' + encodeURIComponent(q));

test('search finds titles, prompts, replies and tool titles, in every project, archived or not', async t => {
  const kit = await seeded(t, [
    { title: 'Fix the Login bug', items: [user('please look at the session cookie'), reply('The cookie is set without SameSite.'), tool('Read src/auth/login.mjs', 'SECRETOUTPUT in the body'), item('thinking', { text: 'pondering unicorns' })] },
    { title: 'Other work', project: 1, archived: true, items: [user('rename the config loader'), reply('Done, loader renamed.')] },
    { title: 'Unrelated', items: [user('nothing to see')] }
  ]);
  const [login, other] = kit.ids;
  let found = await find(kit, 'login');
  assert.deepEqual(found.results.map(result => result.id), [login], 'title and tool title');
  assert.equal(found.truncated, false);
  const hit = found.results[0];
  assert.deepEqual([hit.title, hit.project, hit.agent, hit.archived], ['Fix the Login bug', kit.projects[0].name, hit.agent, false]);
  assert.deepEqual(hit.titleMarks, [[8, 13]]);
  assert.ok(hit.snippets.some(snippet => snippet.kind === 'tool' && /login\.mjs/.test(snippet.text)));

  assert.deepEqual((await find(kit, 'COOKIE')).results.map(result => result.id), [login], 'case does not matter');
  assert.deepEqual((await find(kit, 'cookie samesite')).results.map(result => result.id), [login], 'words may be in different messages');
  assert.deepEqual((await find(kit, 'cookie loader')).results, [], 'every word must appear in the same session');
  found = await find(kit, 'loader');
  assert.deepEqual(found.results.map(result => [result.id, result.archived, result.project]), [[other, true, kit.projects[1].name]], 'archived sessions in another project');

  // What is not searched.
  assert.deepEqual((await find(kit, 'unicorns')).results, [], 'thinking');
  assert.deepEqual((await find(kit, 'SECRETOUTPUT')).results, [], 'tool output');

  // The marked positions point at the matched text in the snippet.
  const snippet = (await find(kit, 'samesite')).results[0].snippets[0];
  assert.deepEqual(snippet.marks.map(([from, to]) => snippet.text.slice(from, to)), ['SameSite']);
  assert.equal(snippet.kind, 'assistant');
  assert.ok(snippet.itemId);

  assert.equal((await find(kit, 'zzzz-not-there')).results.length, 0);
  await assert.rejects(find(kit, 'a'), /at least 2 characters/);
  await assert.rejects(find(kit, ' '), /at least 2 characters/);
  await assert.rejects(find(kit, 'x'.repeat(LIMITS.max + 1)), /longer than/);
  await assert.rejects(find(kit, 'a1 b2 c3 d4 e5 f6 g7 h8 i9'), /at most 8 words/);
  await assert.rejects(kit.call('GET', 'search'), /at least 2 characters/);
});

test('search shows at most three snippets, marks every word and hides saved keys', async t => {
  const long = 'x '.repeat(20);
  const kit = await seeded(t, [{ title: 'Many', items: [
    user('alpha one'), reply('alpha two ' + long + ' beta here'), reply('alpha three'), reply('alpha four'), reply('alpha five'),
    reply('the key is sk-live-SECRET-1234 and alpha again')] }]);
  writeFileSync(join(kit.home, 'secrets.json'), JSON.stringify({ 'm-x': 'sk-live-SECRET-1234' }));
  const found = await find(kit, 'alpha beta');
  const result = found.results[0];
  assert.equal(result.snippets.length, 3);
  assert.equal(result.snippets[0].text.length <= LIMITS.width, true);
  assert.ok(result.snippets.some(snippet => /beta/.test(snippet.text)), 'the message holding both words is preferred');
  const withKey = (await find(kit, 'again')).results[0].snippets[0];
  assert.doesNotMatch(JSON.stringify(withKey), /SECRET-1234/);
  assert.match(withKey.text, /\[key hidden\]/);
});

test('a key at the edge of an excerpt is not shown in part, and a search cannot be used to find a key', async t => {
  const key = 'sk-live-SECRET-1234-abcdef';
  const padding = 'x '.repeat(60);
  const kit = await seeded(t, [{ title: 'Keys', items: [
    // the key starts a few characters inside the 170-character excerpt that begins 60 characters before "needle"
    reply(padding.slice(0, 50) + ' needle ' + 'y'.repeat(100) + ' ' + key + ' end'),
    user('the title and prompt hold ' + key)] }]);
  writeFileSync(join(kit.home, 'secrets.json'), JSON.stringify({ 'm-x': key }));
  const found = await find(kit, 'needle');
  for (const snippet of found.results[0].snippets) assert.doesNotMatch(snippet.text, /sk-live|SECRET|1234|abcdef/, snippet.text);
  // Words of 6 or more characters that are part of a key match nothing, whole or in pieces.
  for (const word of ['sk-live', 'SECRET', 'secret-1234', 'abcdef', key.toUpperCase()]) assert.deepEqual((await find(kit, word)).results, [], word);
  assert.equal((await find(kit, 'needle secret')).results.length, 0, 'in a search with other words too');
  // Short pieces and other words search as before.
  assert.equal((await find(kit, 'sk-l')).results.length, 0, 'it is no longer in the text that is searched');
  assert.equal((await find(kit, 'needle end')).results.length, 1);
  assert.equal((await find(kit, 'hidden')).results.length, 1, 'the replacement text itself can be found');
});

test('the keys the app falls back to are hidden in search as well', async t => {
  const before = process.env.OPENAI_API_KEY;
  cleanup(t, () => { if (before === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = before; });
  process.env.OPENAI_API_KEY = 'oai-default-KEY-2222';
  const kit = await seeded(t, [{ title: 'Default', items: [reply('here is oai-default-KEY-2222 and more words')] }]);
  const found = await find(kit, 'more words');
  assert.doesNotMatch(JSON.stringify(found), /oai-default/);
  assert.deepEqual((await find(kit, 'default-key')).results, []);
});

test('search stays bounded: results are capped and big transcripts are read in part', async t => {
  const specs = [];
  for (let i = 0; i < LIMITS.results + 3; i++) specs.push({ title: 'Needle ' + i, items: [user('a needle in session ' + i)] });
  const kit = await seeded(t, specs);
  const found = await find(kit, 'needle');
  assert.equal(found.results.length, LIMITS.results);
  assert.equal(found.truncated, true);
  assert.equal(found.reason, 'results');

  // A transcript bigger than the per-file cap is read from its start only, and the result says so.
  const big = await seeded(t, [{ title: 'Big one', items: [user('first needle')] }, { title: 'Small', items: [user('needle')] }]);
  const filler = JSON.stringify(reply('filler '.repeat(500))) + '\n';
  appendFileSync(join(big.app.store.sessionDir(big.ids[0]), 'items.jsonl'), filler.repeat(Math.ceil(LIMITS.file / filler.length) + 2));
  appendFileSync(join(big.app.store.sessionDir(big.ids[0]), 'items.jsonl'), JSON.stringify(reply('late needle')) + '\n');
  const partial = await find(big, 'needle');
  const bigResult = partial.results.find(result => result.id === big.ids[0]);
  assert.equal(bigResult.partial, true);
  assert.ok(!bigResult.snippets.some(snippet => /late needle/.test(snippet.text)), 'the end of a huge transcript is not read');
  assert.equal(partial.scanned, 2);
});

test('search does not hold up other requests', async t => {
  const kit = await seeded(t, [{ title: 'One', items: [user('needle')] }, { title: 'Two', items: [user('needle')] }]);
  const slow = find(kit, 'needle');
  const started = Date.now();
  await kit.call('GET', 'state');
  await slow;
  assert.ok(Date.now() - started < 2000);
});

test('the search route is closed without the token, to other hosts and to other sites', async t => {
  const { app, base, raw, cookie } = await startApp(t);
  assert.equal((await fetch(base + '/api/search?q=hello')).status, 401);
  assert.equal((await fetch(base + '/api/search?q=hello', { headers: { cookie: 'agentsutra_session=wrong' } })).status, 401);
  assert.equal((await raw('GET', '/api/search?q=hello', undefined, { origin: 'https://evil.example' })).status, 403);
  const rebound = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: app.port, path: '/api/search?q=hello', headers: { cookie, host: 'evil.example:' + app.port } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
  });
  assert.equal(rebound, 403);
  assert.equal((await raw('GET', '/api/search?q=hello')).status, 200);
});
