import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git, seedDemo } from '../studio/git.mjs';
import { Studio } from '../studio/engine.mjs';
import { serve, reviewPatch } from '../studio/server.mjs';
import { configure } from '../studio/providers.mjs';

const node = (code, extra = {}) => ({ command: process.execPath, args: ['-e', code], ...extra });
const write = (file, value) => 'require("node:fs").writeFileSync(' + JSON.stringify(file) + ',' + JSON.stringify(value) + ')';
function fixture(t, agents, check, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'studio test '));
  const settings = { project: join(root, 'repo'), home: join(root, 'state'), config: join(root, 'config.json'), ...options };
  mkdirSync(settings.project);
  seedDemo(settings.project);
  writeFileSync(settings.config, JSON.stringify({ agents, check }));
  const engine = new Studio(settings);
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { engine, settings };
}
async function drain(engine) {
  while (engine.slots.size) await Promise.all([...engine.slots.values()].map(s => s.promise));
}

test('offline demo compares actual worktrees, discovers tools and enforces private session access', async t => {
  const server = await serve({ demo: true });
  const { engine } = server;
  t.after(() => server.close());
  const url = new URL(server.url);
  const headers = { 'content-type': 'application/json', origin: url.origin, authorization: 'Bearer ' + url.hash.slice(1) };
  const post = (path, body = {}, override = {}) => fetch(url.origin + '/' + path, {
    method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify(body)
  });
  assert.equal(url.hostname, '127.0.0.1');
  const index = await fetch(url.origin);
  assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.ok(!(await index.text()).includes(url.hash.slice(1)));
  assert.equal((await post('state', {}, { authorization: '' })).status, 403);
  assert.equal((await post('state', {}, { origin: 'https://example.org' })).status, 403);
  assert.equal((await post('start', { agents: ['claude'] })).status, 400);
  assert.equal((await post('detail', { id: '../../outside' })).status, 400);
  assert.equal((await post('unknown')).status, 404);
  const { ids } = await (await post('start', { agents: ['clamp', 'guard'] })).json();
  assert.equal(ids.length, 2);
  await drain(engine);
  const [a,b] = ids.map(id => engine.detail(id));
  assert.equal(a.group, b.group);
  assert.equal(a.base, b.base);
  assert.notEqual(a.worktree, b.worktree);
  assert.notEqual(a.patch, b.patch);
  for (const j of [a,b]) {
    assert.equal(j.status, 'ready', j.error || j.log);
    assert.equal(j.check, 'passed');
    assert.equal(j.changes[0].path, 'price.mjs');
    assert.match(j.log, /large discount/);
  }
  assert.equal((await post('choose', { id: a.id, selected: true })).status, 200);
  const state = await (await post('state')).json();
  assert.equal(state.jobs.filter(j => j.chosen).length, 1);
  assert.ok(state.jobs.every(j => !('patch' in j || 'log' in j)));
  const { config } = await (await post('export', { target: 'hermes' })).json();
  assert.ok(JSON.parse(config).mcp_servers.text);
  const { results } = await (await post('probe')).json();
  assert.deepEqual(results.flatMap(s => s.tools), ['word_count', 'uppercase', 'sha256']);
  assert.equal(git(engine.root, ['status', '--porcelain']), '');
  await server.close();
  assert.ok(!existsSync(engine.scratch));
});

test('original staged work stays private, choices persist, handoff carries tracked and new files across restarts', async t => {
  const { engine, settings } = fixture(t, {
    one: node(write('price.mjs', 'one\n') + ';' + write('a new file.txt', 'keep\n')),
    two: node(write('price.mjs', 'two\n')),
    next: node('const fs=require("node:fs"); if(fs.readFileSync("price.mjs","utf8")!=="one\\n"||fs.readFileSync("a new file.txt","utf8")!=="keep\\n")process.exit(3);' + write('result', 'ok'))
  });
  writeFileSync(join(engine.root, 'price.mjs'), 'unstaged personal edits\n');
  git(engine.root, ['add', 'price.mjs']);
  const before = git(engine.root, ['diff', '--cached']);
  engine.remember('Preserve the test suite.');
  const [a,b] = engine.start({ agents: ['one','two'], prompt: 'Try two changes' });
  await drain(engine);
  assert.equal(engine.detail(a).status, 'ready', engine.detail(a).error);
  assert.equal(git(engine.detail(a).worktree, ['diff', '--cached']), '');
  engine.choose(b, true);
  engine.choose(a, true);
  await engine.close();
  const fresh = new Studio(settings);
  t.after(() => fresh.close());
  assert.equal(fresh.notes, 'Preserve the test suite.');
  assert.deepEqual(fresh.list().jobs.filter(j => j.chosen).map(j => j.id), [a]);
  fresh.choose(a, false);
  assert.ok(!fresh.list().jobs.some(j => j.chosen));
  const [id] = fresh.start({ parent: a, agents: ['next'], prompt: 'Continue' });
  await drain(fresh);
  const j = fresh.detail(id);
  assert.equal(j.status, 'ready', j.error || j.log);
  assert.deepEqual(j.changes.map(f => f.path), ['a new file.txt', 'price.mjs', 'result']);
  assert.equal(j.base, fresh.detail(a).base);
  assert.equal(git(engine.root, ['diff', '--cached']), before);
  assert.equal(existsSync(join(engine.path(a), 'result')), false);
});

test('only specified variables reach agents, literal input is passed on stdin and failed checks stay distinct', async t => {
  process.env.SUTRA_TEST_ONLY = 'fake-value-123';
  process.env.SUTRA_OMIT = 'omit-me';
  t.after(() => { delete process.env.SUTRA_TEST_ONLY; delete process.env.SUTRA_OMIT; });
  const agent = node('process.stdin.pipe(process.stdout); console.log(process.env.SUTRA_TEST_ONLY,process.env.SUTRA_OMIT);' +
    write('sample.txt', 'ok\n'), { envVars: ['SUTRA_TEST_ONLY'] });
  const { engine } = fixture(t, { trial: agent }, node('process.exit(6)'));
  engine.remember('Keep this rule.');
  const [id] = engine.start({ agents: ['trial'], prompt: 'test "$(echo literal)"' });
  await drain(engine);
  const j = engine.detail(id);
  assert.match(j.log, /\[redacted\] undefined/);
  assert.match(j.log, /Keep this rule/);
  assert.ok(j.log.includes('$(echo literal)'));
  assert.doesNotMatch(j.log, /fake-value|omit-me/);
  assert.equal(j.status, 'check failed', j.error);
  assert.match(j.patch, /sample.txt/);
  assert.throws(() => engine.choose(id, true));
});

test('blocks private file previews, duplicate agents and arbitrary commands from tasks', async t => {
  const { engine } = fixture(t, { trial: node(write('demo.pem', 'marker\n')) });
  for (const agents of [[], ['trial','trial'], ['other'], [{command:'node'}]]) {
    assert.throws(() => engine.start({ agents, prompt: 'test' }));
  }
  const [id] = engine.start({ agents: ['trial'], prompt: 'temporary key' });
  await drain(engine);
  assert.match(engine.detail(id).error, /private-looking/);
  assert.equal(engine.detail(id).patch, '');
  assert.throws(() => engine.start({ agents: ['trial'], prompt: 'retry', parent: id }));
});

test('queue caps concurrency and cancellation stops waiting and running work', async t => {
  const slow = node('setInterval(()=>{},1000)');
  const { engine } = fixture(t, { a: slow, b: slow, c: node('process.exit(4)') }, null, { parallel: 1 });
  const [a,b,c] = engine.start({ agents: ['a','b','c'], prompt: 'test' });
  assert.equal(engine.slots.size, 1);
  assert.equal(engine.detail(b).status, 'queued');
  engine.cancel(b);
  engine.cancel(a);
  await drain(engine);
  assert.deepEqual([a,b,c].map(id => engine.detail(id).status), ['cancelled','cancelled','failed']);
  assert.equal(engine.detail(c).exit, 4);
  assert.equal(existsSync(engine.path(b)), false);
});

test('timeouts terminate an unresponsive executable', async t => {
  const { engine } = fixture(t, { slow: node('setInterval(()=>{},1000)') }, null, { timeout: 1 });
  const [id] = engine.start({ agents: ['slow'], prompt: 'stop' });
  await drain(engine);
  assert.equal(engine.detail(id).error, 'Timed out');
});

test('only trusted fixed profiles can be used and offline mode rejects provider options', async t => {
  assert.throws(() => new Studio({ demo: true, parallel: 0 }));
  assert.throws(() => new Studio({ demo: true, timeout: -1 }));
  await assert.rejects(serve({ demo: true, ollama: 'cloud' }));
  const { settings } = fixture(t, {});
  for (const doc of [
    { agents: { codex: node('') } }, { agents: { agent: { command: 'echo a' } } },
    { check: { command: process.execPath, args: ['{prompt}'] } }, { unrecognized: true }
  ]) {
    writeFileSync(settings.config, JSON.stringify(doc));
    assert.throws(() => configure(settings));
  }
  assert.deepEqual(configure({}).agents.map(a => a.id), ['codex','claude','gemini','opencode','hermes']);
});

test('Ollama review sends only the selected diff and fixed review instructions, with redirects disabled', async () => {
  const job = { patch: 'diff --git a/example b/example', status: 'ready', changes: [], log: 'private log', prompt: 'secret' };
  const answer = await reviewPatch(job, 'local-model', async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(opts.redirect, 'error');
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'local-model');
    assert.equal(body.messages[1].content, job.patch);
    assert.doesNotMatch(opts.body, /secret|private log/);
    return { ok: true, json: async () => ({ message: { content: 'Test the empty case.' } }) };
  });
  assert.equal(answer, 'Test the empty case.');
  await assert.rejects(reviewPatch({ ...job, changes: [{ binary: true }] }, 'local-model'), /text patches/);
  await assert.rejects(reviewPatch(job, ''), /configure/);
  await assert.rejects(reviewPatch(job, 'local-model', async () => ({ ok: false })), /unavailable/);
});
