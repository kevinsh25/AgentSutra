// "From an issue": GitHub through a stand-in gh, Linear and Jira through small local servers. Nothing leaves this computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { adfText, checkSite, jiraIssues, linearUrl, looksLocal, privateAddress } from '../core/issues.mjs';
import { fakeGh, onGithub } from './gh-fake.mjs';
import { cleanup, startApp, tempDir, tempRepo } from './helpers.mjs';

process.env.NODE_ENV = 'test';   // the Linear stand-in address is read only then (core/issues.mjs)
const { startServer } = await import('../core/server.mjs');

// A local server that writes down what it was asked and answers with `respond(request, body)`.
async function fakeServer(t, respond) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(entry);
      const answer = respond(entry) || {};
      res.writeHead(answer.status || 200, { 'content-type': 'application/json', ...answer.headers });
      res.end(answer.raw ?? JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return { seen, origin: 'http://127.0.0.1:' + server.address().port };
}
const env = (t, name, value) => {
  const before = process.env[name];
  process.env[name] = value;
  cleanup(t, () => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
};
const KEY = 'lin_api_SECRETKEY1234567890';
const TOKEN = 'ATATT-JIRATOKEN-0987654321';

async function rig(t) {
  const app = await startApp(t);
  const files = () => { app.app.store.flush(); return { state: readFileSync(join(app.home, 'state.json'), 'utf8'), secrets: existsSync(join(app.home, 'secrets.json')) ? readFileSync(join(app.home, 'secrets.json'), 'utf8') : '' }; };
  return { ...app, files };
}

test('GitHub: open issues of the project\'s repository are listed through gh, as plain text', async t => {
  const gh = fakeGh(t);
  const r = await rig(t);
  const project = await r.call('POST', 'projects', { path: onGithub(tempRepo(t)) });
  gh.scenario({ issues: [{ number: 12, title: 'Crash‮ on start​', body: 'Line one\r\nLine two <script>alert(1)</script>', author: { login: 'stranger' }, authorAssociation: 'NONE',
    labels: [{ name: 'bug' }, { name: 'agent' }], url: 'https://github.com/acme/widget/issues/12' }, { number: 'x' }, { number: 13, title: 'Linked', url: 'https://evil.example/x', labels: [], author: null }, { number: 14, title: 'A pull request', pullRequest: true, labels: [] }] });
  const result = await r.call('GET', 'issues/github?project=' + project.id);
  assert.equal(result.repo, 'acme/widget');
  assert.equal(result.issues.length, 2);
  assert.deepEqual(result.issues.map(issue => issue.ref), ['#13', '#12'], 'newest first, and the pull request that the REST list carries is dropped');
  const [linked, crash] = result.issues;
  assert.equal(crash.title, 'Crash on start', 'direction and zero-width characters are removed');
  assert.equal(crash.body, 'Line one\nLine two <script>alert(1)</script>', 'text stays text: the page escapes it');
  assert.deepEqual(crash.labels, ['bug', 'agent']);
  assert.equal(crash.author, 'stranger');
  assert.equal(linked.url, '', 'a link off github.com is dropped');
  assert.equal(linked.author, 'someone');
  assert.match(crash.prompt, /^Work on this issue\.\n\n=== BEGIN EXTERNAL MATERIAL: .*#12/, 'the text for the prompt box is the quoted outside-text block');
  assert.match(crash.prompt, /> Crash on start/);
  const call = gh.calls()[0];
  assert.deepEqual(call, ['api', 'repos/acme/widget/issues?state=open&per_page=100&sort=created&direction=desc&page=1', '--hostname', 'github.com']);
  // Problems are answered in words.
  gh.scenario({ mode: 'auth' });
  assert.match((await r.call('GET', 'issues/github?project=' + project.id)).error, /gh auth login/);
  gh.missing();
  assert.match((await r.call('GET', 'issues/github?project=' + project.id)).error, /not installed/);
  await assert.rejects(r.call('GET', 'issues/github?project=nope'), /Choose a project/);
  await assert.rejects(r.call('GET', 'issues/github'), /Choose a project/);
  const plainFolder = await r.call('POST', 'projects', { path: tempRepo(t) });
  assert.match((await r.call('GET', 'issues/github?project=' + plainFolder.id)).error, /not on github.com/);
  assert.equal((await r.call('GET', 'issues/unknown?project=' + project.id).catch(error => error)).status, 404);
});

test('Linear: the stand-in address is read only under NODE_ENV=test', t => {
  env(t, 'AGENTSUTRA_LINEAR_URL', 'http://127.0.0.1:9/graphql');
  assert.equal(linearUrl(), 'http://127.0.0.1:9/graphql');
  env(t, 'NODE_ENV', 'production');
  assert.equal(linearUrl(), 'https://api.linear.app/graphql', 'outside a test the variable is ignored');
  delete process.env.NODE_ENV;
  assert.equal(linearUrl(), 'https://api.linear.app/graphql');
});

test('Linear: the key goes only to Linear\'s address, is never shown again, and a redirect does not carry it', async t => {
  assert.equal((delete process.env.AGENTSUTRA_LINEAR_URL, linearUrl()), 'https://api.linear.app/graphql', 'by default, the key can only go to api.linear.app');
  const linear = await fakeServer(t, () => ({ json: { data: { viewer: { assignedIssues: { nodes: [
    { identifier: 'ENG-7', title: 'Fix‮ login', description: 'Details\nmore <b>bold</b>', url: 'https://linear.app/acme/issue/ENG-7', state: { name: 'In Progress' }, creator: { name: 'Pat' }, labels: { nodes: [{ name: 'bug' }] } },
    ...Array.from({ length: 60 }, (_, i) => ({ identifier: 'ENG-' + (100 + i), title: 'T', description: 'x'.repeat(10000) }))] } } } } }));
  env(t, 'AGENTSUTRA_LINEAR_URL', linear.origin + '/graphql');
  const r = await rig(t);
  assert.match((await r.call('GET', 'issues/linear')).error, /not connected/);
  const saved = await r.call('PUT', 'integrations/linear', { key: KEY });
  assert.deepEqual(saved.linear, { connected: true });
  const list = await r.call('GET', 'issues/linear');
  assert.equal(list.issues.length, 30, 'at most thirty issues');
  assert.equal(list.issues[0].ref, 'ENG-7');
  assert.equal(list.issues[0].title, 'Fix login');
  assert.equal(list.issues[0].body, 'Details\nmore <b>bold</b>');
  assert.equal(list.issues[0].status, 'In Progress');
  assert.ok(list.issues[1].body.length <= 6000, 'long text is cut');
  assert.equal(linear.seen.length, 1);
  assert.equal(linear.seen[0].method, 'POST');
  assert.equal(linear.seen[0].headers.authorization, KEY);
  assert.match(JSON.parse(linear.seen[0].body).query, /assignedIssues/);
  assert.match(JSON.parse(linear.seen[0].body).query, /completed/);
  // The key is in secrets.json only.
  const files = r.files();
  assert.ok(!files.state.includes(KEY) && files.secrets.includes(KEY));
  for (const text of [JSON.stringify(await r.call('GET', 'state')), JSON.stringify(await r.call('GET', 'integrations')), JSON.stringify(list), JSON.stringify(saved)]) assert.ok(!text.includes(KEY));
  // Too-short and spaced keys are refused.
  await assert.rejects(r.call('PUT', 'integrations/linear', { key: 'a b' }), /cannot contain spaces/);
  await assert.rejects(r.call('PUT', 'integrations/linear', {}), /Paste your Linear API key/);
  // Redirects are not followed, so the key stays with the first address.
  const elsewhere = await fakeServer(t, () => ({ json: { data: {} } }));
  const redirecting = await fakeServer(t, () => ({ status: 302, headers: { location: elsewhere.origin + '/graphql' } }));
  env(t, 'AGENTSUTRA_LINEAR_URL', redirecting.origin + '/graphql');
  await r.call('PUT', 'integrations/linear', { key: KEY });
  const moved = await r.call('GET', 'issues/linear');
  assert.match(moved.error, /redirected/);
  assert.equal(elsewhere.seen.length, 0, 'nothing reached the other address');
  assert.ok(!JSON.stringify(moved).includes(KEY));
  // A reply larger than the limit is refused, whatever it holds.
  const huge = await fakeServer(t, () => ({ raw: '{"data":"' + 'x'.repeat(1100 * 1024) + '"}' }));
  env(t, 'AGENTSUTRA_LINEAR_URL', huge.origin + '/graphql');
  await r.call('PUT', 'integrations/linear', { key: KEY });
  assert.match((await r.call('GET', 'issues/linear')).error, /more than AgentSutra will read/);
  // Wrong key, and a service that answers with something else.
  const rejecting = await fakeServer(t, () => ({ status: 401, json: { errors: [{ message: 'bad key ' + KEY }] } }));
  env(t, 'AGENTSUTRA_LINEAR_URL', rejecting.origin + '/graphql');
  await r.call('PUT', 'integrations/linear', { key: KEY });
  const refused = await r.call('GET', 'issues/linear');
  assert.match(refused.error, /rejected the key \(401\)/);
  assert.ok(!JSON.stringify(refused).includes(KEY));
  // A key saved for another address is not sent to this one.
  env(t, 'AGENTSUTRA_LINEAR_URL', linear.origin.replace('127.0.0.1', 'localhost') + '/graphql');
  const before = linear.seen.length;
  assert.match((await r.call('GET', 'issues/linear')).error, /another address/);
  assert.equal(linear.seen.length, before);
  // Removing the key removes it from disk.
  assert.deepEqual((await r.call('DELETE', 'integrations/linear')).linear, { connected: false });
  assert.ok(!/int-linear/.test(r.files().secrets));
});

test('Jira: the site must be a name on the internet unless confirmed, the token goes only to that origin with Basic auth, and a new origin drops it', async t => {
  // What counts as local, and what is refused.
  for (const bad of ['localhost', 'localhost:8080', '127.0.0.1', '192.168.1.20', '10.1.2.3', '169.254.169.254', '[::1]', 'jira.local', 'jira.internal', 'intranet', '100.64.0.1', '8.8.8.8']) {
    assert.throws(() => checkSite(bad, false), /private network/, bad);
  }
  assert.throws(() => checkSite('http://team.atlassian.net', false), /https/);
  assert.throws(() => checkSite('http://team.atlassian.net', true), /https/, 'plain http is for confirmed local addresses only');
  assert.throws(() => checkSite('https://me:pw@team.atlassian.net', false), /password/);
  assert.throws(() => checkSite('https://team.atlassian.net/?token=x', false), /query string/);
  assert.throws(() => checkSite('ftp://team.atlassian.net', false), /https/);
  assert.throws(() => checkSite('', false), /Type the address/);
  assert.deepEqual(checkSite('your-team.atlassian.net', false), { site: 'https://your-team.atlassian.net', origin: 'https://your-team.atlassian.net', local: false });
  assert.equal(checkSite('https://jira.example.com/jira/', false).site, 'https://jira.example.com/jira');
  assert.equal(checkSite('http://127.0.0.1:8080', true).local, true);
  assert.ok(privateAddress('10.0.0.5') && privateAddress('::ffff:127.0.0.1') && privateAddress('fd00::1') && privateAddress('fe80::1') && !privateAddress('93.184.216.34'));
  // Spellings of an inside address that a plain prefix test misses.
  for (const inside of ['::ffff:7f00:1', '::ffff:127.0.0.1', '::ffff:a00:1', '64:ff9b::7f00:1', '64:ff9b::8.8.8.8', '198.18.0.1', '198.19.255.254', 'fec0::1', 'feff::1', '::7f00:1', '2002:7f00:1::1', '[::1]', 'ff02::1'])
    assert.ok(privateAddress(inside), inside + ' is not a public address');
  for (const outside of ['198.17.0.1', '198.20.0.1', '2606:4700::1111', '::ffff:808:808', '2001:4860:4860::8888']) assert.ok(!privateAddress(outside), outside + ' is public');
  assert.ok(looksLocal('localhost') && !looksLocal('team.atlassian.net'));
  // A name that looks public but points inside the network is refused before any request.
  await assert.rejects(jiraIssues({ site: 'https://jira.example.com', email: 'a@b.c' }, TOKEN, { checkAddress: true, lookup: async () => [{ address: '10.0.0.5', family: 4 }] }), /points at this computer or a private network/);
  assert.equal(adfText({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }, { type: 'hardBreak' }, { type: 'text', text: 'two' }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }] }] }] }).trim(), 'One\ntwo\n\nitem');

  const jira = await fakeServer(t, ({ url }) => /search\/jql/.test(url)
    ? { status: 404, json: {} }   // an older server: the new search address is not there, so the old one is tried
    : { json: { issues: [{ key: 'WEB-3', fields: { summary: 'Slow page‮', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'It is slow' }] }] }, status: { name: 'To Do' }, reporter: { displayName: 'Sam' }, labels: ['perf'] } },
      { key: '../evil', fields: { summary: 'Bad key' } }] } });
  const r = await rig(t);
  await assert.rejects(r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'me@example.com', key: TOKEN }), /private network/);
  await assert.rejects(r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'me@example.com', key: TOKEN, confirmLocal: 'yes' }), /private network/, 'the confirmation must be a plain true');
  await assert.rejects(r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'me@example.com', confirmLocal: true }), /Paste an Atlassian API token/);
  await assert.rejects(r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'no-at-sign', key: TOKEN, confirmLocal: true }), /email address/);
  const saved = await r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'me@example.com', key: TOKEN, confirmLocal: true });
  assert.deepEqual(saved.jira, { site: jira.origin, email: 'me@example.com', allowLocal: true, connected: true });
  const list = await r.call('GET', 'issues/jira');
  assert.equal(list.issues[0].ref, 'WEB-3');
  assert.equal(list.issues[0].title, 'Slow page');
  assert.equal(list.issues[0].body, 'It is slow');
  assert.equal(list.issues[0].author, 'Sam');
  assert.equal(list.issues[0].url, jira.origin + '/browse/WEB-3');
  assert.equal(list.issues[1].ref, 'Issue', 'a key that is not a key is not used');
  assert.equal(list.issues[1].url, '');
  assert.deepEqual(jira.seen.map(entry => entry.url.split('?')[0]), ['/rest/api/3/search/jql', '/rest/api/3/search']);
  const header = jira.seen[0].headers.authorization;
  assert.equal(Buffer.from(header.replace('Basic ', ''), 'base64').toString(), 'me@example.com:' + TOKEN);
  assert.match(decodeURIComponent(jira.seen[0].url), /assignee = currentUser\(\) AND statusCategory != Done/);
  const files = r.files();
  assert.ok(!files.state.includes(TOKEN) && files.secrets.includes(TOKEN));
  for (const text of [JSON.stringify(await r.call('GET', 'state')), JSON.stringify(await r.call('GET', 'integrations')), JSON.stringify(list)]) assert.ok(!text.includes(TOKEN));

  // The same site with a new address form keeps the token; another origin drops it.
  const kept = await r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'me@example.com', confirmLocal: true });
  assert.equal(kept.jira.connected, true);
  assert.equal(kept.keyRemoved, undefined);
  const other = await fakeServer(t, () => ({ json: { issues: [] } }));
  const changed = await r.call('PUT', 'integrations/jira', { site: other.origin, email: 'me@example.com', confirmLocal: true });
  assert.equal(changed.keyRemoved, true);
  assert.equal(changed.jira.connected, false);
  assert.ok(!r.files().secrets.includes(TOKEN) && !/int-jira/.test(r.files().secrets));
  assert.match((await r.call('GET', 'issues/jira')).error, /not connected/);
  assert.equal(other.seen.length, 0, 'the other site never received a request');

  // Even if the saved address were edited by hand, a token saved for another origin is not sent.
  await r.call('PUT', 'integrations/jira', { site: jira.origin, email: 'me@example.com', key: TOKEN, confirmLocal: true });
  r.app.store.state.settings.integrations.jira.site = other.origin;
  const before = other.seen.length;
  assert.match((await r.call('GET', 'issues/jira')).error, /another site/);
  assert.equal(other.seen.length, before);
  r.app.store.state.settings.integrations.jira.site = jira.origin;

  // No redirect is followed with the token, and the reply is capped.
  const target = await fakeServer(t, () => ({ json: { issues: [] } }));
  const bounce = await fakeServer(t, () => ({ status: 307, headers: { location: target.origin + '/rest/api/3/search/jql' } }));
  await r.call('PUT', 'integrations/jira', { site: bounce.origin, email: 'me@example.com', key: TOKEN, confirmLocal: true });
  const redirected = await r.call('GET', 'issues/jira');
  assert.match(redirected.error, /redirected/);
  assert.equal(target.seen.length, 0);
  const huge = await fakeServer(t, () => ({ raw: '{"issues":[],"pad":"' + 'x'.repeat(1100 * 1024) + '"}' }));
  await r.call('PUT', 'integrations/jira', { site: huge.origin, email: 'me@example.com', key: TOKEN, confirmLocal: true });
  assert.match((await r.call('GET', 'issues/jira')).error, /more than AgentSutra will read/);
  const wrong = await fakeServer(t, () => ({ status: 401, json: { message: 'nope ' + TOKEN } }));
  await r.call('PUT', 'integrations/jira', { site: wrong.origin, email: 'me@example.com', key: TOKEN, confirmLocal: true });
  const denied = await r.call('GET', 'issues/jira');
  assert.match(denied.error, /rejected the key/);
  assert.ok(!JSON.stringify(denied).includes(TOKEN));
  assert.equal((await r.call('DELETE', 'integrations/jira')).jira.site, '');
});

test('a paired device cannot list issues, read or change the connections, or rotate a webhook secret', async t => {
  const PUBLIC = 'sutra.example.ts.net', ORIGIN = 'https://' + PUBLIC;
  const app = await startServer({ port: 0, home: tempDir(t, 'sutra-home-'), demo: true, remote: { publicHost: PUBLIC } });
  cleanup(t, () => app.close());
  const send = (port, path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, path, method, headers: { ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end(data);
  });
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const asOwner = async (method, path, body) => { const r = await send(app.port, '/api/' + path, { method, body, headers: owner }); return { status: r.status, json: r.text ? JSON.parse(r.text) : null }; };
  const project = (await asOwner('POST', 'projects', { path: tempRepo(t) })).json;
  const hook = (await asOwner('POST', 'automations', { name: 'h', prompt: 'x', projectId: project.id, provider: 'demo', trigger: { kind: 'webhook' } })).json;
  assert.equal((await asOwner('GET', 'integrations')).status, 200);
  const code = (await asOwner('POST', 'devices/pairing', {})).json.code;
  const claimed = await send(app.tunnelPort, '/pair/claim', { method: 'POST', body: { code, name: 'phone' }, headers: { host: PUBLIC, origin: ORIGIN } });
  assert.equal(claimed.status, 200);
  const cookie = /agentsutra_device=[^;]+/.exec(claimed.headers['set-cookie'][0])[0];
  const asDevice = (method, path, body) => send(app.tunnelPort, '/api/' + path, { method, body, headers: { host: PUBLIC, cookie, ...(method === 'GET' ? {} : { origin: ORIGIN }) } });
  for (const [method, path, body] of [['GET', 'issues/github?project=' + project.id], ['GET', 'issues/linear'], ['GET', 'issues/jira'], ['GET', 'integrations'], ['PUT', 'integrations/linear', { key: KEY }],
    ['PUT', 'integrations/jira', { site: 'x.atlassian.net', email: 'a@b.c', key: TOKEN }], ['DELETE', 'integrations/linear'], ['POST', 'automations/' + hook.id + '/secret', {}],
    ['PATCH', 'automations/' + hook.id, { trigger: { kind: 'webhook', tunnel: true } }]]) {
    const response = await asDevice(method, path, body);
    assert.equal(response.status, 403, method + ' ' + path + ' ' + response.text);
    assert.match(response.text, /not allowed to do that/);
  }
  assert.equal(JSON.parse((await asDevice('GET', 'state')).text).automations.length, 0);
  assert.equal((await asOwner('GET', 'state')).json.automations[0].trigger.tunnel, false);
});

test('Jira: every address a name has is checked, the name is looked up once, and the connection goes to the address that was checked', async t => {
  const jira = await fakeServer(t, () => ({ json: { issues: [] } }));
  const port = new URL(jira.origin).port;
  // One private address among public ones is enough to refuse.
  await assert.rejects(jiraIssues({ site: 'http://jira.test:' + port, email: 'a@b.c' }, TOKEN, { checkAddress: true, lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '::ffff:7f00:1', family: 6 }] }), /points at this computer or a private network/);
  assert.equal(jira.seen.length, 0);
  // With the check passed (stubbed, as no test may use a public address), one lookup is made and the request goes to that address with the site's own Host.
  let lookups = 0;
  await jiraIssues({ site: 'http://jira.test:' + port, email: 'a@b.c' }, TOKEN, { checkAddress: true, isPrivate: () => false, lookup: async () => { lookups++; return [{ address: '127.0.0.1', family: 4 }]; } });
  assert.equal(lookups, 1, 'the name is not looked up a second time by the request');
  assert.equal(jira.seen[0].headers.host, 'jira.test:' + port);
});
