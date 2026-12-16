import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkForUpdate, compareVersions, dueForQuietCheck, MAX_BODY, newestRelease, parseBody, parseVersion, releaseUrl } from '../desktop/updates.mjs';

const page = tag => 'https://github.com/kevinsh25/AgentSutra/releases/tag/' + tag;
const rel = (tag, extra = {}) => ({ tag_name: tag, html_url: page(tag), draft: false, prerelease: /-/.test(tag), ...extra });

test('versions are ordered by semantic versioning, prerelease parts included', () => {
  const ascending = ['1.9.0', '2.0.0-alpha', '2.0.0-alpha.1', '2.0.0-alpha.2', '2.0.0-alpha.10', '2.0.0-alpha.beta', '2.0.0-beta', '2.0.0-beta.2', '2.0.0-beta.11', '2.0.0-rc.1', '2.0.0', '2.0.1', '2.1.0', '10.0.0'];
  for (let i = 0; i < ascending.length; i++) for (let j = 0; j < ascending.length; j++)
    assert.equal(compareVersions(ascending[i], ascending[j]), Math.sign(i - j), ascending[i] + ' vs ' + ascending[j]);
  assert.equal(compareVersions('v2.0.0-alpha.2', '2.0.0-alpha.1'), 1);
  assert.equal(compareVersions('2.0.0', '2.0.0-beta.3'), 1);
  assert.equal(compareVersions('2.0.0+build5', '2.0.0'), 0);
  assert.equal(compareVersions('2.0.0-alpha.99999999999999999999', '2.0.0-alpha.100000000000000000000'), -1);
});

test('malformed tags are rejected', () => {
  for (const bad of ['', 'latest', '2', '2.0', '2.0.0.1', 'v', 'vv2.0.0', '01.0.0', '2.0.0-', '2.0.0-01', '2.0.0-a..b', '2.0.0 beta', null, undefined, 5, {}, 'x'.repeat(500)])
    assert.equal(parseVersion(bad), null, String(bad));
  assert.throws(() => compareVersions('nope', '1.0.0'), TypeError);
  assert.deepEqual(parseVersion('v1.2.3-rc.1'), { major: 1, minor: 2, patch: 3, pre: ['rc', '1'] });
});

test('only release pages of this repository are accepted', () => {
  assert.ok(releaseUrl(page('v2.0.0')));
  for (const bad of ['http://github.com/kevinsh25/AgentSutra/releases/tag/v1', 'https://evil.example/kevinsh25/AgentSutra/releases/tag/v1',
    'https://github.com.evil.example/kevinsh25/AgentSutra/releases/tag/v1', 'https://user@github.com/kevinsh25/AgentSutra/releases/tag/v1',
    'https://github.com:8443/kevinsh25/AgentSutra/releases/tag/v1', 'https://github.com/other/AgentSutra/releases/tag/v1', 'https://github.com/kevinsh25/AgentSutra/releases',
    'https://github.com/kevinsh25/AgentSutra/releases/tag/v1?x=1', 'https://github.com/kevinsh25/AgentSutra/releases/download/v9/setup.exe',
    'https://github.com/kevinsh25/AgentSutra/releases/tag/v1/assets', 'https://github.com/kevinsh25/AgentSutra/releases/tag/', 'https://github.com/kevinsh25/AgentSutra/releases/../../evil', 'javascript:alert(1)', 'file:///etc/passwd', '', null, 7])
    assert.equal(releaseUrl(bad), null, String(bad));
});

test('the newest usable release wins; drafts, odd tags and foreign links are ignored', () => {
  const list = [rel('v2.0.0-alpha.1'), rel('v2.0.0-alpha.3', { draft: true }), rel('nightly'), rel('v2.0.0-alpha.2'),
    { ...rel('v9.0.0'), html_url: 'https://evil.example/kevinsh25/AgentSutra/releases/tag/v9.0.0' }, null, 'x'];
  assert.deepEqual(newestRelease(list), { version: '2.0.0-alpha.2', url: page('v2.0.0-alpha.2'), prerelease: true });
  assert.equal(newestRelease(rel('v2.0.0')).version, '2.0.0');
  assert.equal(newestRelease([rel('v1.0.0', { draft: true })]), null);
  assert.equal(newestRelease({ message: 'Not Found' }), null);
  assert.equal(newestRelease([]), null);
});

test('bodies that are too large or not JSON are refused', () => {
  assert.deepEqual(parseBody('[1]'), [1]);
  assert.throws(() => parseBody('<html>'), /not JSON/);
  assert.throws(() => parseBody(''), /not JSON/);
  assert.throws(() => parseBody(' '.repeat(MAX_BODY + 1)), /too large/);
});

test('quiet checks run at most once a day', () => {
  const now = 1e12;
  assert.equal(dueForQuietCheck(undefined, now), true);
  assert.equal(dueForQuietCheck(now - 3600e3, now), false);
  assert.equal(dueForQuietCheck(now - 25 * 3600e3, now), true);
  assert.equal(dueForQuietCheck(now + 5e6, now), true);
});

// A fake fetch that records requests and answers from a table.
function fake(answers) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const answer = answers[url];
    if (answer instanceof Error) throw answer;
    return answer ? new Response(answer.body, { status: answer.status ?? 200, headers: answer.headers }) : new Response('', { status: 404 });
  };
  return { impl, calls };
}
const API = 'https://api.github.com/repos/kevinsh25/AgentSutra/releases';

test('a stable build asks for the latest release and sends nothing about the user', async () => {
  const { impl, calls } = fake({ [API + '/latest']: { body: JSON.stringify(rel('v2.1.0')) } });
  const result = await checkForUpdate('2.0.0', impl);
  assert.equal(result.newer, true);
  assert.equal(result.release.version, '2.1.0');
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.ok(url.startsWith('https://api.github.com/'));
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(init.headers).sort(), ['Accept', 'User-Agent']);
  assert.equal(init.headers['User-Agent'], 'AgentSutra-desktop');
});

test('a prerelease build reads the list, and a stable build falls back to it on 404', async () => {
  const list = JSON.stringify([rel('v2.0.0-alpha.1'), rel('v2.0.0-alpha.2')]);
  const listUrl = API + '?per_page=30';
  let { impl, calls } = fake({ [listUrl]: { body: list } });
  let result = await checkForUpdate('2.0.0-alpha.1', impl);
  assert.equal(result.newer, true);
  assert.equal(result.release.version, '2.0.0-alpha.2');
  assert.equal(calls.length, 1);
  result = await checkForUpdate('2.0.0-alpha.2', impl);
  assert.equal(result.newer, false);
  ({ impl, calls } = fake({ [listUrl]: { body: list } }));
  result = await checkForUpdate('1.2.0', impl);
  assert.deepEqual(calls.map(c => c.url), [API + '/latest', listUrl]);
  assert.equal(result.newer, true);
  ({ impl } = fake({}));
  assert.deepEqual(await checkForUpdate('1.2.0', impl), { current: '1.2.0', release: null, newer: false });
});

test('failures come back as plain sentences', async () => {
  const url = API + '/latest';
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: new TypeError('fetch failed') }).impl), /network was not reachable/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: Object.assign(new Error('x'), { name: 'TimeoutError' }) }).impl), /did not answer within 10 seconds/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: new TypeError('fetch failed', { cause: new Error('unexpected redirect') }) }).impl), /unexpected redirect/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: { status: 403, body: '{}' } }).impl), /limiting requests/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: { status: 500, body: '{}' } }).impl), /status 500/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: { body: 'nope' } }).impl), /not JSON/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: { body: '{}', headers: { 'content-length': String(MAX_BODY + 1) } } }).impl), /too large/);
  await assert.rejects(checkForUpdate('2.0.0', fake({ [url]: { body: 'x'.repeat(MAX_BODY + 1) } }).impl), /too large/);
  await assert.rejects(checkForUpdate('dev', fake({}).impl), /valid version/);
});
