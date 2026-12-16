// A session exported as Markdown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { cleanup, startApp, tempDir } from './helpers.mjs';
import { credentialValues } from '../core/secrets.mjs';
import { fence, inline, plain } from '../core/export.mjs';

let n = 0;
const item = (type, extra) => ({ id: type[0] + '_' + (++n), seq: n, ts: 1700000000000 + n * 1000, type, ...extra });

// Writes a transcript, then opens the same data folder in a second app, which reads it back from disk.
async function exported(t, { title = 'Fix the bug', items, usage, keys }) {
  const first = await startApp(t);
  const dir = tempDir(t, 'sutra-export-');
  const project = await first.call('POST', 'projects', { path: dir });
  const [made] = await first.start(project.id, undefined, { isolate: false, title });
  const meta = first.app.hub.sessions().find(entry => entry.id === made.id);
  if (usage) meta.usage = usage;
  first.app.store.saveMeta(meta);
  mkdirSync(first.app.store.sessionDir(made.id), { recursive: true });
  appendFileSync(join(first.app.store.sessionDir(made.id), 'items.jsonl'), items.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  if (keys) writeFileSync(join(first.home, 'secrets.json'), JSON.stringify(keys));
  first.app.store.flush();
  await first.app.close();   // one server at a time on a data folder
  const kit = await startApp(t, { home: first.home });
  return { ...kit, id: made.id, project };
}

// A rough CommonMark fence reader: which lines are inside a code fence.
function outside(markdown) {
  const kept = [];
  let open = null;
  for (const line of markdown.split('\n')) {
    if (!open) {
      const start = /^ {0,3}(`{3,})[^`]*$/.exec(line);
      if (start) open = start[1].length; else kept.push(line);
    } else if (new RegExp('^ {0,3}`{' + open + ',}\\s*$').test(line)) open = null;
  }
  assert.equal(open, null, 'every fence is closed');
  return kept;
}

const items = () => [
  item('user', { text: 'Fix it.\n```\n# NOT A HEADING\n```\n````js\nmore\n' }),
  item('thinking', { text: 'private musings' }),
  item('assistant', { text: 'I will look.\n\n## Fake heading\n\n```diff\n- a\n+ b\n```\n' }),
  item('tool', { name: 'read_file', kind: 'read', title: 'Read src/`weird`.mjs', status: 'ok', output: 'TOOL OUTPUT BODY ' + 'z'.repeat(9000) }),
  item('tool', { name: 'bash', kind: 'bash', title: 'npm test\nsecond line', status: 'error', output: 'failed' }),
  item('permission', { toolName: 'write_file', kind: 'edit', title: 'Write a.txt', status: 'denied' }),
  item('permission', { toolName: 'bash', kind: 'bash', title: 'npm run build', status: 'allowed', always: true }),
  item('permission', { toolName: 'plan', kind: 'plan', title: 'Plan', plan: '1. do it\n```\nx\n```', status: 'allowed' }),
  item('plan', { id: 'plan', entries: [{ text: 'Step one', status: 'completed' }, { text: 'Step *two*', status: 'pending' }] }),
  item('error', { text: 'It broke: ```boom```' }),
  item('info', { text: 'Stopped.' }),
  item('user', { text: 'Thanks', attachments: [{ id: 'a_000000000001', name: 'shot.png', kind: 'image', size: 2048 }] }),
  item('assistant', { text: 'You are welcome.' })
];

test('an export holds the conversation, tool lines, approvals, plans, errors and usage', async t => {
  const kit = await exported(t, { items: items(), usage: { inputTokens: 12400, outputTokens: 800, costUsd: 0.0421, turns: 2 } });
  const response = await kit.raw('GET', '/api/sessions/' + kit.id + '/export');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="agentsutra-fix-the-bug.md"');
  const text = await response.text();

  assert.match(text, /^# Fix the bug\n/);
  assert.match(text, /- Project: sutra-export-/);
  assert.match(text, /- Agent: /);
  assert.match(text, /- Mode: ask/);
  assert.match(text, /- Started: \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  assert.ok(text.indexOf('Fix it.') < text.indexOf('I will look.') && text.indexOf('I will look.') < text.indexOf('You are welcome.'), 'in order');
  assert.match(text, /- Read ``Read src\/`weird`\.mjs`` — ok/);
  assert.match(text, /- Run `npm test` — error/);
  assert.match(text, /- Approval for `Write a\.txt` — declined/);
  assert.match(text, /- Approval for `npm run build` — always allowed/);
  assert.match(text, /\*\*Plan proposed\*\*/);
  assert.match(text, /- \[x\] Step one\n- \[ \] Step \\\*two\\\*/);
  assert.match(text, /\*\*Error\*\*/);
  assert.match(text, /\*Stopped\.\*/);
  assert.match(text, /- Attached: `shot\.png` \(image, 2 KB\)/);
  assert.match(text, /Usage: 12k tokens in, 800 out, \$0\.042, 2 turns\.\n$/);
  assert.ok(!text.includes('private musings'), 'thinking is left out');
  assert.ok(!text.includes('TOOL OUTPUT BODY') && !text.includes('failed\n'), 'tool output is left out');

  // Nothing from the conversation can end its block and write headings of its own.
  const headings = outside(text).filter(line => /^#{1,6} /.test(line));
  assert.deepEqual(headings.map(line => line.replace(/ · .*/, '')), ['# Fix the bug', '## You', '## Agent', '## You', '## Agent']);
  assert.ok(!outside(text).some(line => /NOT A HEADING|Fake heading/.test(line)));
  assert.match(text, /^`````text\nFix it\.\n```\n# NOT A HEADING\n```\n````js\nmore\n`````$/m, 'the fence is longer than any run inside');
});

test('thinking and tool output come back on request, and tool output is capped', async t => {
  const kit = await exported(t, { items: items() });
  const text = await (await kit.raw('GET', '/api/sessions/' + kit.id + '/export?thinking=1&output=1')).text();
  assert.match(text, /\*\*Thinking\*\*\n\n```text\nprivate musings\n```/);
  const body = /TOOL OUTPUT BODY z+(?:\n… \d+ characters hidden …\nz+)?/.exec(text)[0];
  assert.ok(body.length < 6500 && /characters hidden/.test(text), 'capped per tool');
  assert.match(text, /```text\nfailed\n```/);
  assert.equal(outside(text).filter(line => /^#{1,6} /.test(line)).length, 5);
});

test('an export never holds a saved key, and the file name is plain ASCII', async t => {
  const key = 'sk-ant-api03-SECRETKEYVALUE-9999';
  const kit = await exported(t, { title: 'Déploiement "prod" \\ ../../etc/passwd — 日本語', keys: { 'm-a': key },
    items: [item('user', { text: 'my key is ' + key }), item('assistant', { text: 'echo ' + encodeURIComponent(key) + ' and ' + JSON.stringify(key).slice(1, -1) }),
      item('tool', { name: 'bash', kind: 'bash', title: 'curl -H "x-api-key: ' + key + '"', status: 'ok', output: 'header ' + key })] });
  const response = await kit.raw('GET', '/api/sessions/' + kit.id + '/export?output=1&thinking=1');
  const text = await response.text();
  assert.ok(!text.includes('SECRETKEYVALUE'), text);
  assert.match(text, /\[key hidden\]/);
  const disposition = response.headers.get('content-disposition');
  assert.match(disposition, /^attachment; filename="[A-Za-z0-9._-]+\.md"$/);
  assert.ok(!disposition.includes('..'));
});

test('keys with _, - and ~ are hidden before escaping, in titles, notes, plans and tool titles', async t => {
  const key = 'sk-ab_cd~ef-GH_ij~klmn-1234';
  const kit = await exported(t, { title: 'Deploy with ' + key, keys: { 'm-a': key }, items: [
    item('info', { text: 'Using ' + key + ' now' }),
    item('plan', { id: 'plan', entries: [{ text: 'Rotate ' + key, status: 'pending' }] }),
    item('tool', { name: 'bash', kind: 'bash', title: 'curl -H "x-api-key: ' + key + '"', status: 'ok', output: 'ok' }),
    item('permission', { toolName: 'bash', kind: 'bash', title: 'echo ' + key, status: 'allowed' })] });
  const text = await (await kit.raw('GET', '/api/sessions/' + kit.id + '/export')).text();
  for (const part of ['ab_cd', 'ab\\_cd', 'ef-GH', 'ij~klmn', 'ij\\~klmn', 'GH_ij', 'GH\\_ij']) assert.ok(!text.includes(part), part + ' is left in: ' + text);
  assert.equal(text.split('key hidden').length, 6, 'title, note, plan, tool and approval each show it');
});

test('a key that tool output would have cut in two is hidden whole', async t => {
  const key = 'sk-ab_cd~ef-GH_ij~klmn-1234';
  // The cut keeps the first 4,200 characters, and the key straddles that point.
  const output = 'a'.repeat(4195) + key + 'b'.repeat(9000);
  const kit = await exported(t, { keys: { 'm-a': key }, items: [item('tool', { name: 'bash', kind: 'bash', title: 'cat log', status: 'ok', output })] });
  const text = await (await kit.raw('GET', '/api/sessions/' + kit.id + '/export?output=1')).text();
  assert.match(text, /characters hidden/);
  assert.ok(!text.includes('sk-ab'), 'the start of the key is not left at the cut');
  assert.ok(text.includes('a'.repeat(4000) + '[key '), 'the key was replaced before the cut');
});

test('the keys the app falls back to are hidden too', async t => {
  const saved = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].map(name => [name, process.env[name]]);
  cleanup(t, () => { for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  process.env.ANTHROPIC_API_KEY = 'ant-default-KEY-1111';
  process.env.OPENAI_API_KEY = 'oai-default-KEY-2222';
  process.env.ANTHROPIC_AUTH_TOKEN = 'ant-signin-TOKEN-3333';
  const kit = await exported(t, { items: [item('user', { text: 'ant-default-KEY-1111 oai-default-KEY-2222 ant-signin-TOKEN-3333' })] });
  const text = await (await kit.raw('GET', '/api/sessions/' + kit.id + '/export')).text();
  assert.ok(!/default-KEY|signin-TOKEN/.test(text), text);
  assert.equal(text.split('[key hidden]').length, 4);
  assert.deepEqual(credentialValues({ sutra: { keyVar: 'MY_VAR' }, models: [{ keyVar: 'OTHER_VAR' }] }, { all: () => ['saved'] }, { MY_VAR: 'one', OTHER_VAR: 'two', ANTHROPIC_API_KEY: 'three', X: 'no' }), ['saved', 'three', 'one', 'two']);
});

test('fences and code spans grow to hold whatever is inside them', () => {
  assert.equal(fence('a'), '```text\na\n```');
  assert.equal(fence('```\nx\n```'), '````text\n```\nx\n```\n````');
  assert.equal(fence('``````'), '```````text\n``````\n```````');
  assert.equal(fence('x\r\ny\0z\n\n'), '```text\nx\nyz\n```');
  assert.equal(inline('a'), '`a`');
  assert.equal(inline('a`b'), '``a`b``');
  assert.equal(inline('`a`'), '`` `a` ``');
  assert.equal(inline('two\nlines'), '`two lines`');
  assert.equal(plain('# *x* [y](z) <b>'), '\\# \\*x\\* \\[y\\](z) \\<b\\>');
});

test('the export route is closed without the token, to other hosts and to other sites', async t => {
  const kit = await exported(t, { items: items() });
  const path = '/api/sessions/' + kit.id + '/export';
  assert.equal((await fetch(kit.base + path)).status, 401);
  assert.equal((await fetch(kit.base + path, { headers: { cookie: 'agentsutra_session=wrong' } })).status, 401);
  assert.equal((await kit.raw('GET', path, undefined, { origin: 'https://evil.example' })).status, 403);
  const rebound = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: kit.app.port, path, headers: { cookie: kit.cookie, host: 'evil.example:' + kit.app.port } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
  });
  assert.equal(rebound, 403);
  assert.equal((await kit.raw('GET', '/api/sessions/s_nope0000/export')).status, 404);
  assert.equal((await kit.raw('GET', path)).status, 200);
});
