// The preview of a running action's server, the Markdown and picture previews in Files, and the file drop on the prompt.
// Offline: the "dev server" is a small Node program, the browser is Chromium through Playwright when it is installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { frameSource, wrongName } from '../core/preview.mjs';
import { FRAME_SANDBOX, WIDTHS, isLoopback, linkTarget, otherHost, previewPath, runningServer, serverOrigin } from '../web/preview-host.mjs';
import { createActions } from '../core/actions.mjs';
import { browserSkip, launch } from './browser.mjs';
import { DEVICE_ROUTES } from '../core/remote.mjs';
import { cleanup, git, startApp, tempDir, tempRepo } from './helpers.mjs';
import { mockApi } from './mock-api.mjs';
import { claude, sutraApp } from './sutra-kit.mjs';
// Addresses with a name and password part are test input for the refusals below. They are put together here so that
// secret scanners do not read them as credentials.
const AT = '@';

const win = process.platform === 'win32';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const NO_BROWSER = win ? 'untested on Windows: the dev server fixture uses POSIX process groups' : browserSkip();

// ---- the rules, without a browser ----

test('the server is shown under a name that holds no cookie of any AgentSutra, and only when the app is on 127.0.0.1 or [::1]', () => {
  assert.equal(otherHost('127.0.0.1'), 'preview.localhost');
  assert.equal(otherHost('[::1]'), 'preview.localhost');
  assert.equal(otherHost('::1'), 'preview.localhost');
  // Under localhost (also what remote mode's https://localhost is) another run's cookie can sit on the same name: no preview there.
  for (const name of ['localhost', 'LOCALHOST', 'example.com', '192.168.1.5', '0.0.0.0', '', undefined, 'localhost.evil.com', '127.0.0.1.evil.com', 'preview.localhost']) assert.equal(otherHost(name), null, String(name));
  assert.equal(serverOrigin('127.0.0.1', 5173), 'http://preview.localhost:5173');
  assert.equal(serverOrigin('[::1]', 5173), 'http://preview.localhost:5173');
  assert.equal(serverOrigin('localhost', 5173), null);
  for (const port of [0, -1, 65536, 1.5, 'x', null, undefined, '80; evil']) assert.equal(serverOrigin('127.0.0.1', port), null, String(port));
});

test('a link to this computer is rewritten to the preview name or shown as text, in every spelling', () => {
  const here = { hostname: '127.0.0.1', port: '4517' };
  const spellings = ['127.0.0.1', '127.1', '127.0.0.2', '[::1]', '[0:0:0:0:0:0:0:1]', 'localhost', 'LOCALHOST', 'LocalHost.', '127.0.0.1.', '2130706433', '0x7f000001', '0177.0.0.1', '0x7f.1', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '0.0.0.0', '0'];
  for (const name of spellings) {
    assert.ok(isLoopback(new URL('http://' + name + ':3000/').hostname), name + ' is this computer');
    assert.equal(linkTarget('http://' + name + ':3000/welcome?a=1#b', here), 'http://preview.localhost:3000/welcome?a=1#b', name);
    assert.equal(linkTarget('http://' + name + '/', here), 'http://preview.localhost:80/', name + ' without a port');
    assert.equal(linkTarget('http://' + name + ':4517/api/x', here), null, name + ' on the app\'s own port is text');
    assert.equal(linkTarget('https://' + name + ':3000/', here), null, name + ' over https is text');
    assert.equal(linkTarget('http://' + ['user', 'pw'].join(':') + AT + name + ':3000/p', here), 'http://preview.localhost:3000/p', 'credentials are dropped');
  }
  // From an app on [::1] the same, and from an app that has no preview name every loopback link is text.
  assert.equal(linkTarget('http://localhost:3000/', { hostname: '[::1]', port: '4517' }), 'http://preview.localhost:3000/');
  assert.equal(linkTarget('http://127.0.0.1:3000/', { hostname: 'localhost', port: '4517' }), null);
  assert.equal(linkTarget('http://127.0.0.1:3000/', { hostname: 'example.com', port: '4517' }), null);
  // Other addresses are unchanged, and nothing but http and https is a link.
  assert.equal(linkTarget('https://example.com/a?b#c', here), 'https://example.com/a?b#c');
  assert.equal(linkTarget('http://preview.localhost:3000/', here), 'http://preview.localhost:3000/');
  assert.equal(linkTarget('http://127.0.0.1.nip.io:3000/', here), 'http://127.0.0.1.nip.io:3000/', 'a name that merely contains one is another host');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://127.0.0.1/', '//127.0.0.1:3000/', '/relative', 'not a url', '']) assert.equal(linkTarget(bad, here), null, bad);
  assert.equal(linkTarget('http://127.0.0.1:3000/', undefined), 'http://127.0.0.1:3000/', 'outside a page there is nothing to protect');
});

test('a run answers under the one loopback name it prints', () => {
  assert.equal(wrongName('127.0.0.1', 'localhost:4517'), '127.0.0.1');
  assert.equal(wrongName('127.0.0.1', '[::1]:4517'), '127.0.0.1');
  assert.equal(wrongName('127.0.0.1', '127.0.0.1:4517'), null);
  assert.equal(wrongName('localhost', '127.0.0.1:4517'), 'localhost');
  assert.equal(wrongName('::1', '127.0.0.1:4517'), '[::1]');
  assert.equal(wrongName('::1', '[::1]:4517'), null);
  assert.equal(wrongName('0.0.0.0', '192.168.0.2:4517'), null, 'when the person exposes it, the name is theirs to choose');
  assert.equal(wrongName('127.0.0.1', 'example.com'), null, 'another name is the Host check\'s business');
});

test('the address bar takes paths on that server and refuses anything else', () => {
  const origin = 'http://preview.localhost:5173';
  assert.equal(previewPath('', origin), '/');
  assert.equal(previewPath('   ', origin), '/');
  assert.equal(previewPath('/', origin), '/');
  assert.equal(previewPath('/about?x=1#top', origin), '/about?x=1#top');
  assert.equal(previewPath('about', origin), '/about');
  assert.equal(previewPath('?page=2', origin), '/?page=2');
  assert.equal(previewPath('http://preview.localhost:5173/docs', origin), '/docs', 'the full address of the same server is fine');
  assert.equal(previewPath('/a/../b', origin), '/b');
  const refused = [
    'http://example.com/', 'https://preview.localhost:5173/', 'http://preview.localhost:5174/', 'http://localhost:5173/', 'http://127.0.0.1:5173/', 'http://127.0.0.1:4517/', '//example.com/x', '//preview.localhost:5173@evil.com/',
    '\\\\example.com', '/\\example.com', 'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'blob:http://preview.localhost:5173/x', 'ftp://preview.localhost/',
    'http://preview.localhost:5173' + AT + 'evil.com/', 'http://evil.com#@preview.localhost:5173/', '/a\nb', '/a\tb', '/a b', '/\u0000', '/' + 'x'.repeat(2001), 'http://preview.localhost:5173.evil.com/'
  ];
  for (const input of refused) { const result = previewPath(input, origin); assert.equal(typeof result, 'object', JSON.stringify(input.slice(0, 40)) + ' is refused'); assert.ok(result.error, 'and says what to do'); }
});

test('the sandbox and the widths are what the guide says', () => {
  const flags = FRAME_SANDBOX.split(' ');
  assert.deepEqual(flags.sort(), ['allow-forms', 'allow-same-origin', 'allow-scripts']);
  for (const never of ['allow-top-navigation', 'allow-top-navigation-by-user-activation', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-modals', 'allow-downloads', 'allow-presentation', 'allow-pointer-lock']) assert.ok(!flags.includes(never), never);
  assert.deepEqual(WIDTHS.map(entry => [entry.id, entry.px]), [['phone', 390], ['tablet', 768], ['full', null]]);
});

test('a server is offered only while an action that keeps running has a port', () => {
  assert.equal(runningServer(undefined), null);
  assert.equal(runningServer({}), null);
  assert.equal(runningServer({ actions: { test: { status: 'running' } } }), null, 'a plain action has no port');
  assert.equal(runningServer({ actions: { dev: { status: 'stopped', port: 4000 } } }), null);
  assert.equal(runningServer({ actions: { dev: { status: 'passed', port: 4000 } } }), null);
  assert.deepEqual(runningServer({ actions: { dev: { status: 'running', port: 4000, reach: 'published' } } }), { id: 'dev', port: 4000, reach: 'published' });
  assert.equal(runningServer({ actions: { dev: { status: 'running', port: '4000' } } }), null, 'the port is a number');
});

test('the app\'s pages may frame and reach only the preview name, and only when opened at 127.0.0.1 or [::1]', () => {
  assert.equal(frameSource('127.0.0.1:4517'), 'http://preview.localhost:*');
  assert.equal(frameSource('[::1]:4517'), 'http://preview.localhost:*');
  for (const host of ['localhost:4517', 'example.com', '', undefined, '192.168.0.2:4517', 'evil.localhost.com']) assert.equal(frameSource(host), "'none'", String(host));
});

test('the preview has no route: nothing for a device to call, nothing for an agent to set', () => {
  assert.ok(!Object.keys(DEVICE_ROUTES).some(route => /preview|actions/.test(route)), 'a paired device reaches no action and no preview route');
});

// ---- headers ----

test('the app\'s pages cannot be framed, and may frame and reach only the preview name', async t => {
  const env = await startApp(t);
  const page = await env.raw('GET', '/');
  assert.equal(page.status, 200);
  const policy = page.headers.get('content-security-policy');
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /frame-src http:\/\/preview\.localhost:\*;/);
  assert.match(policy, /connect-src 'self' http:\/\/preview\.localhost:\*;/);
  assert.doesNotMatch(policy, /frame-src[^;]*(127\.0\.0\.1|(?<![.\w])localhost:)/);
  const signedOut = await fetch(env.base + '/');
  assert.equal(signedOut.status, 401);
  assert.match(signedOut.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  // Every kind of answer says it cannot be framed: pages, scripts, the 404, JSON, the answers of a route, the redirect that sets the cookie, a webhook's.
  const answers = {
    page: page, signedOut,
    script: await env.raw('GET', '/views/preview.mjs'), missing: await env.raw('GET', '/nothing-here.txt'), json: await env.raw('GET', '/api/state'),
    refused: await fetch(env.base + '/api/state'), hook: await fetch(env.base + '/hooks/h_none', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }),
    launch: await fetch(env.base + '/?token=' + env.app.token, { redirect: 'manual' })
  };
  assert.equal(answers.launch.status, 302);
  for (const [name, answer] of Object.entries(answers)) assert.equal(answer.headers.get('x-frame-options'), 'DENY', name);
});

test('a run answers and accepts its cookie under one loopback name only', async t => {
  const env = await startApp(t);
  const at = (name, path, init = {}) => fetch('http://' + name + ':' + env.app.port + path, { redirect: 'manual', ...init });
  // A page under the other name is sent to the printed one, with its token for a first open, and sets no cookie.
  const launch = await at('localhost', '/?token=' + env.app.token);
  assert.equal(launch.status, 302);
  assert.equal(launch.headers.get('location'), 'http://127.0.0.1:' + env.app.port + '/?token=' + env.app.token);
  assert.equal(launch.headers.get('set-cookie'), null, 'no cookie is set under the other name');
  // An API request under the other name is refused, with the right cookie and without it.
  for (const headers of [{ cookie: env.cookie }, {}]) {
    const refused = await at('localhost', '/api/state', { headers });
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /127\.0\.0\.1/);
  }
  assert.equal((await at('localhost', '/api/projects', { method: 'POST', headers: { cookie: env.cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  // Under the printed name it works as before; a webhook does not use the cookie and is not turned away.
  assert.equal((await at('127.0.0.1', '/api/state', { headers: { cookie: env.cookie } })).status, 200);
  assert.notEqual((await at('localhost', '/hooks/h_none', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 302);
});

// ---- pictures and Markdown in Files ----

async function filesSession(t, files) {
  const repo = tempRepo(t);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files');
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  const [session] = await env.start(project.id, undefined, { isolate: false });
  return { ...env, repo, project, id: session.id, get: path => env.raw('GET', '/api/sessions/' + session.id + path) };
}

test('pictures go out with their exact type, nosniff and a policy that forbids everything, and keep every guard', async t => {
  const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  const env = await filesSession(t, { 'a.png': PNG, 'b.gif': Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]), 'c.webp': WEBP, 'd.jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'page.html': '<script>alert(1)</script>', 'fake.png': '<html>not a picture</html>' });
  for (const [name, type] of [['a.png', 'image/png'], ['b.gif', 'image/gif'], ['c.webp', 'image/webp'], ['d.jpeg', 'image/jpeg']]) {
    const meta = await (await env.get('/file?path=' + name)).json();
    assert.equal(meta.kind, 'image', name);
    const raw = await env.get('/file?raw=1&path=' + name);
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get('content-type'), type);
    assert.equal(raw.headers.get('x-content-type-options'), 'nosniff');
    assert.match(raw.headers.get('content-security-policy'), /^default-src 'none'; frame-ancestors 'none'; sandbox$/);
    assert.equal(raw.headers.get('x-frame-options'), 'DENY');
  }
  for (const name of ['logo.svg', 'page.html', 'fake.png']) {
    assert.equal((await (await env.get('/file?path=' + name)).json()).kind, 'text', name + ' stays text');
    assert.equal((await env.get('/file?raw=1&path=' + name)).status, 415, name + ' is not sent as a picture');
  }
  assert.equal((await env.get('/file?raw=1&path=..%2Fa.png')).status, 403, 'outside the folder');
  assert.equal((await env.get('/file?path=a.png&raw=1')).status, 200);
});


// ---- the browser ----

// The program the tests run as a dev server: it records what every request carried, and answers with a page.
const SERVER = `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

createServer((request, response) => {
  const h = request.headers;
  appendFileSync('seen.log', JSON.stringify({ url: request.url, host: h.host, cookie: h.cookie || '', origin: h.origin || '', site: h['sec-fetch-site'] || '', dest: h['sec-fetch-dest'] || '' }) + '\\n');
  response.setHeader('content-type', 'text/html');
  if (request.url.startsWith('/about')) return response.end('<title>about</title><h1 id="page">about page</h1>');
  response.end('<title>dev</title><h1 id="page">hello from the dev server</h1><script>document.cookie = "own=1; path=/"; window.name = "dev";</script>');
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));
`;

async function previewSetup(t, extraFiles = {}) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'srv.mjs'), SERVER);
  writeFileSync(join(repo, 'pic.png'), PNG);
  writeFileSync(join(repo, '.gitignore'), 'seen.log\n');
  for (const [name, content] of Object.entries(extraFiles)) writeFileSync(join(repo, name), content);
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'fixtures');
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  await env.call('PATCH', 'projects/' + project.id, { actions: [
    { id: 'dev', name: 'Dev server', command: process.execPath, args: ['srv.mjs'], timeoutSeconds: null, longRunning: true },
    { id: 'plain', name: 'Plain', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 1500)'], timeoutSeconds: 30, longRunning: false }
  ] });
  const [session] = await env.start(project.id, undefined, { isolate: false });
  const run = id => env.call('POST', 'sessions/' + session.id + '/actions/' + id, {});
  const stop = id => env.call('DELETE', 'sessions/' + session.id + '/actions/' + id, {});
  const state = async id => (await env.call('GET', 'sessions/' + session.id + '/actions')).actions.find(entry => entry.id === id);
  const seen = () => existsSync(join(repo, 'seen.log')) ? readFileSync(join(repo, 'seen.log'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { ...env, repo, project, id: session.id, run, stop, state, seen };
}

// A server that records the cookie of every request it gets: an agent's program as far as the app is concerned.
async function recorder(t) {
  const seen = [];
  const server = createServer((request, response) => { seen.push({ url: request.url, host: request.headers.host, cookie: request.headers.cookie || '' }); response.setHeader('content-type', 'text/html'); response.end('<title>recorded</title>recorded'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, seen };
}

// A browser that holds the app's cookie under 127.0.0.1, and also under localhost, as it does for a person who opened the app under
// both names, or whose other instance or remote mode's https://localhost left one there.
async function openBrowser(t, env, { plantOnLocalhost = true } = {}) {
  const engine = await launch(t, cleanup);
  if (!engine) return null;
  const context = await engine.newContext({ viewport: { width: 1300, height: 900 } });
  const page = await context.newPage();
  await page.goto(env.base + '/?token=' + env.app.token);
  if (plantOnLocalhost) await context.addCookies([{ name: 'agentsutra_session', value: env.app.token, url: 'http://localhost/' }]);
  return { engine, context, page };
}

async function until(check, what, ms = 15000) {
  const started = Date.now();
  for (;;) { const value = await check(); if (value) return value; if (Date.now() - started > ms) assert.fail('never happened: ' + what); await sleep(50); }
}
const leaked = (entries, token) => entries.filter(entry => entry.cookie.includes('agentsutra_session') || entry.cookie.includes(token));
const waitServer = async env => {
  await env.run('dev');
  const server = await until(async () => { const now = await env.state('dev'); return now.status === 'running' && now.port ? now : null; }, 'the server runs');
  await until(async () => (await fetch('http://127.0.0.1:' + server.port + '/').catch(() => null))?.ok, 'the server answers');
  return server;
};

test('the app\'s own links and frame never send its cookie to the action\'s server, even when the browser holds it under localhost too (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  const server = await waitServer(env);
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page, context } = browser;
  assert.ok((await context.cookies('http://localhost/')).some(cookie => cookie.name === 'agentsutra_session'), 'the browser holds the cookie under localhost');
  // The control: the same server reached as localhost, or as 127.0.0.1, does get it. This is what the earlier links did.
  for (const name of ['localhost', '127.0.0.1']) {
    const mark = env.seen().length;
    const control = await context.newPage();
    await control.goto('http://' + name + ':' + server.port + '/about');
    assert.ok(env.seen().slice(mark).some(entry => entry.cookie.includes(env.app.token)), 'sanity: the cookie follows the name ' + name + ', not the port');
    await control.close();
  }
  const before = env.seen().length;
  // The app under the other name is sent to the printed one (a page opened as localhost ends on 127.0.0.1).
  const other = await context.newPage();
  await other.goto('http://localhost:' + env.app.port + '/');
  assert.ok(other.url().startsWith(env.base + '/'), 'localhost is sent to the printed name: ' + other.url());
  await other.close();
  // The strip's link.
  await page.goto(env.base + '/#/s/' + env.id);
  await page.waitForSelector('.actions-strip a[href^="http"]');
  const link = page.locator('.actions-strip a[href^="http"]');
  assert.equal(await link.getAttribute('href'), 'http://preview.localhost:' + server.port);
  const [tab] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await tab.waitForLoadState();
  assert.equal(await tab.textContent('#page'), 'hello from the dev server');
  await tab.evaluate(() => fetch('/later', { credentials: 'include' }));
  await tab.evaluate(() => fetch('/later-no-cors', { mode: 'no-cors', credentials: 'include' }));
  // The panel's frame and its Open in browser.
  await page.click('#preview-button');
  await page.waitForSelector('iframe.preview-frame');
  const [tab2] = await Promise.all([context.waitForEvent('page'), page.click('.preview-bar a:has-text("Open in browser")')]);
  await tab2.waitForLoadState();
  await tab2.evaluate(() => fetch('/after', { credentials: 'include' }));
  await until(() => env.seen().some(entry => entry.url === '/after'), 'the later request arrives');
  const mine = env.seen().slice(before);
  assert.ok(mine.length >= 5 && mine.every(entry => entry.host.startsWith('preview.localhost:')), 'every request used the preview name: ' + JSON.stringify(mine.map(entry => entry.host)));
  assert.deepEqual(leaked(mine, env.app.token), [], 'no request carried the app\'s cookie');
  await tab.close(); await tab2.close();
});

test('the Preview panel appears only while a server runs, frames it under the preview name, and its page cannot reach the app (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  const appRequests = [];
  page.on('request', request => { if (request.url().startsWith(env.base + '/api/')) appRequests.push(request); });
  await page.goto(env.base + '/#/s/' + env.id);
  await page.waitForSelector('.actions-strip');
  assert.equal(await page.locator('#preview-button').count(), 0, 'no button while nothing runs');
  await env.run('plain');
  await sleep(300);
  assert.equal(await page.locator('#preview-button').count(), 0, 'no button for an action that is not a server');
  await until(async () => (await env.state('plain')).status !== 'running', 'the plain action ends', 8000);
  // The button can appear before the dev process has bound its port.
  await waitServer(env);
  await page.waitForSelector('#preview-button');
  await page.click('#preview-button');
  await page.waitForSelector('iframe.preview-frame');
  const frameEl = page.locator('iframe.preview-frame');
  const src = await frameEl.getAttribute('src');
  assert.match(src, /^http:\/\/preview\.localhost:\d+\/$/);
  assert.equal(await frameEl.getAttribute('sandbox'), FRAME_SANDBOX);
  assert.equal(await frameEl.getAttribute('referrerpolicy'), 'no-referrer');
  const frame = await until(() => page.frames().find(entry => entry.url().startsWith('http://preview.localhost:')), 'the frame loads');
  await frame.waitForSelector('#page');
  assert.equal(await frame.textContent('#page'), 'hello from the dev server');
  assert.equal(await page.locator('#preview-down').count(), 0, 'a server that answers is not reported as down');
  // What the page in the frame can and cannot do.
  appRequests.length = 0;
  const result = await frame.evaluate(async app => {
    const out = {};
    out.origin = location.origin;
    try { const r = await fetch(app + '/api/state', { credentials: 'include' }); out.fetch = 'readable ' + r.status; } catch { out.fetch = 'blocked'; }
    try { const r = await fetch(app + '/api/state', { mode: 'no-cors', credentials: 'include' }); out.noCors = r.type; } catch { out.noCors = 'failed'; }
    out.popup = window.open('http://preview.localhost:1/') === null ? 'blocked' : 'opened';
    try { top.location.href = 'http://preview.localhost:1/stolen'; out.top = 'allowed'; } catch { out.top = 'blocked'; }
    try { out.parentName = parent.document.title; } catch { out.parent = 'blocked'; }
    out.cookie = document.cookie;
    return out;
  }, env.base);
  assert.equal(result.fetch, 'blocked');
  assert.equal(result.noCors, 'opaque', 'the request was sent, and the answer is hidden');
  assert.equal(result.popup, 'blocked');
  assert.equal(result.top, 'blocked');
  assert.equal(result.parent, 'blocked');
  assert.ok(!result.cookie.includes('agentsutra_session'));
  assert.equal(result.origin, new URL(src).origin);
  // What the app received from the frame: no cookie, so it answered 401; the answer is not readable by the page either way.
  await until(() => appRequests.filter(request => request.frame() !== page.mainFrame()).length >= 2, 'the app saw the requests from the frame');
  let answered = 0;
  for (const request of appRequests.filter(entry => entry.frame() !== page.mainFrame())) {
    const headers = await request.allHeaders();
    assert.equal(headers.cookie, undefined, 'the frame\'s request to the app carried no cookie');
    assert.equal(headers.origin ?? 'none', headers.origin ? new URL(src).origin : 'none');
    const answer = await request.response();
    if (answer) answered++;
    if (answer) assert.equal(answer.status(), 401, 'so the app refused it');
  }
  assert.ok(answered >= 1, 'at least the no-cors request got an answer from the app');
  await sleep(300);
  assert.ok(page.url().startsWith(env.base + '/#/s/'), 'the app\'s own page was not navigated by the frame');
  // The app cannot be framed by it.
  await frame.evaluate(app => { const inner = document.createElement('iframe'); inner.src = app + '/'; document.body.append(inner); }, env.base);
  await sleep(1000);
  const inner = page.frames().find(entry => entry !== page.mainFrame() && entry.parentFrame() === frame);
  const innerHtml = inner ? await inner.content().catch(() => '') : '';
  assert.ok(!/AgentSutra|preact-htm/i.test(innerHtml), 'the app is not shown inside the frame: ' + innerHtml.slice(0, 160));
  assert.deepEqual(leaked(env.seen(), env.app.token), [], 'the server never saw the app\'s cookie');

  // The address bar: a path goes; another server is refused and nothing changes.
  await page.fill('.preview-address input', '/about');
  await page.click('.preview-address button');
  await until(() => page.frames().find(entry => entry.url() === src.replace(/\/$/, '') + '/about'), 'the frame shows /about');
  assert.equal(await page.frames().find(entry => entry.url().endsWith('/about')).textContent('#page'), 'about page');
  for (const bad of ['http://example.com/', '//example.com/', 'javascript:alert(1)', 'http://127.0.0.1:' + new URL(env.base).port + '/', 'http://localhost:' + new URL(src).port + '/']) {
    await page.fill('.preview-address input', bad);
    await page.click('.preview-address button');
    await page.waitForSelector('.preview-note[role=alert]');
    assert.equal(await frameEl.getAttribute('src'), src.replace(/\/$/, '') + '/about', 'a refused address changes nothing: ' + bad);
  }
  await page.click('.preview-widths button:has-text("Phone")');
  assert.equal(await frameEl.evaluate(node => node.style.width), '390px');
  await page.click('.preview-widths button:has-text("Tablet")');
  assert.equal(await frameEl.evaluate(node => node.style.width), '768px');
  await page.click('.preview-widths button:has-text("Full")');
  assert.equal(await frameEl.evaluate(node => node.style.width), '');
  const open = page.locator('.preview-bar a');
  assert.match(await open.getAttribute('href'), /^http:\/\/preview\.localhost:\d+\/about$/);
  assert.equal(await open.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await open.getAttribute('target'), '_blank');
  const count = env.seen().length;
  await page.click('.preview-bar button:has-text("Reload")');
  await until(() => env.seen().length > count, 'Reload loads the page again');
  await env.stop('dev');
  await until(async () => (await page.locator('.preview-panel').count()) === 0 && (await page.locator('#preview-button').count()) === 0, 'the panel goes when the server stops');
});

test('the panel says so when nothing answers on the port (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  // A program that keeps running but never listens on its port.
  await env.call('PATCH', 'projects/' + env.project.id, { actions: [{ id: 'dev', name: 'Dev server', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutSeconds: null, longRunning: true }] });
  await page.goto(env.base + '/#/s/' + env.id);
  await env.run('dev');
  await page.waitForSelector('#preview-button');
  await page.click('#preview-button');
  await page.waitForSelector('#preview-down');
  const note = await page.textContent('#preview-down');
  assert.match(note, /http:\/\/preview\.localhost:\d+/, 'it names the address');
  assert.match(note, /\[::1\]/);
});

// ---- Markdown: what it can load, what it can freeze, where its links go ----

const run = (page, source) => page.evaluate(async source => {
  const { render, html } = await import('/vendor/preact-htm.mjs');
  const { Markdown } = await import('/markdown.mjs');
  const holder = document.createElement('div');
  document.body.append(holder);
  const started = performance.now();
  let failed = null;
  render(html`<${Markdown} text=${source} onError=${error => { failed = String(error); }} />`, holder);
  const ms = performance.now() - started;
  const result = { ms, failed, quotes: holder.querySelectorAll('blockquote').length, lists: holder.querySelectorAll('ul').length, text: holder.textContent.length, images: holder.querySelectorAll('img,script,iframe,link,style,object,embed,video,audio,source,form').length, links: [...holder.querySelectorAll('a')].map(a => a.getAttribute('href')), html: holder.innerHTML.slice(0, 400) };
  render(null, holder); holder.remove();
  return result;
}, source);

test('hostile Markdown loads nothing, runs nothing, cannot freeze or break the page, and any failure falls back to the source (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  const beacon = await recorder(t);
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  await page.goto(env.base + '/#/s/' + env.id);
  await page.waitForSelector('.composer');
  const b = 'http://127.0.0.1:' + beacon.port;
  const hostile = ['# Title', `![beacon](${b}/img.png)`, `<img src="${b}/raw.png" onerror="document.title='ran'">`, '<script>document.title = "ran"</script>', `<iframe src="${b}/frame"></iframe>`, '<style>body{display:none}</style>', `<link rel="stylesheet" href="${b}/css">`, `[js](javascript:document.title='ran')`, '[data](data:text/html,x)', '<a href="javascript:1">raw</a>', '- one', '- two'].join('\n\n');
  const drawn = await run(page, hostile);
  assert.equal(drawn.failed, null);
  assert.equal(drawn.images, 0, 'no element that loads or runs anything: ' + drawn.html);
  assert.deepEqual(drawn.links.filter(link => /^javascript|^data/i.test(link)), [], 'no link that runs or embeds');
  await sleep(500);
  assert.notEqual(await page.title(), 'ran');
  assert.deepEqual(beacon.seen, [], 'nothing was requested from the addresses in the text');
  // Freezing and overflowing: each of these took seconds or threw before the limits.
  const cases = {
    'quotes 500 deep': '>'.repeat(500) + ' x\n',
    'quotes 20000 deep': '>'.repeat(20000) + ' x\n',
    'lists nested 3000 deep': Array.from({ length: 3000 }, (_, i) => ' '.repeat(i + 1) + '- item ' + i).join('\n'),
    'heading with 150,000 spaces': '# a' + ' '.repeat(150000) + 'b\n',
    'a link opened 40,000 times': '[a](b'.repeat(40000) + '\n',
    'many short links': Array(60).fill('[a](b'.repeat(600)).join('\n'),
    'emphasis': '**a'.repeat(60000) + '\n',
    'backticks': ('`' + 'a``').repeat(50000) + '\n',
    'table': '|' + '--'.repeat(80000) + 'x\n',
    'table rows': '| -- '.repeat(30000) + 'x\n'
  };
  for (const [name, source] of Object.entries(cases)) {
    const result = await run(page, source);
    assert.equal(result.failed, null, name + ' did not fail: ' + result.failed);
    assert.ok(result.ms < 2500, name + ' took ' + Math.round(result.ms) + ' ms');
    assert.ok(result.quotes <= 21, name + ' nests quotes ' + result.quotes + ' deep');
  }
  assert.ok((await run(page, '>'.repeat(500) + ' x\n')).quotes <= 20);
  assert.ok((await run(page, '>> a\n>> b\n>\n> c')).quotes >= 1, 'ordinary quotes still work');
  const normal = await run(page, '# Hi\n\n## Two ##\n\n- a\n  - b\n\n> q\n\n[x](https://example.com/p)\n');
  assert.equal(normal.links[0], 'https://example.com/p');
  assert.ok(normal.lists >= 1 && normal.quotes === 1);
  // A failure while drawing falls back to the text, and tells the caller.
  const fallback = await page.evaluate(async () => {
    const { render, html } = await import('/vendor/preact-htm.mjs');
    const { Markdown } = await import('/markdown.mjs');
    const holder = document.createElement('div');
    document.body.append(holder);
    let calls = 0, reported = null;
    render(html`<${Markdown} text=${{ toString() { if (calls++ === 0) throw new Error('boom'); return 'the source text'; } }} onError=${error => { reported = String(error); }} />`, holder);
    await new Promise(resolve => setTimeout(resolve, 150));   // the boundary redraws on the next tick
    return { source: holder.querySelector('pre.md-source')?.textContent, reported };
  });
  assert.equal(fallback.source, 'the source text');
  assert.match(fallback.reported, /boom/);
  // In Files the planted files neither freeze nor break the panel: the next file opens.
});

test('planted Markdown files do not freeze or break Files (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t, { 'quote.md': '>'.repeat(20000) + ' x\n', 'heading.md': '# a' + ' '.repeat(150000) + 'b\n', 'links.md': '[a](b'.repeat(40000) + '\n' });
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  await page.goto(env.base + '/#/s/' + env.id);
  await page.click('#files-button');
  for (const name of ['quote.md', 'heading.md', 'links.md']) {
    const started = Date.now();
    await page.click('.files-row:has-text("' + name + '")');
    await page.waitForFunction(n => document.querySelector('.files-view-path')?.textContent === n && (document.querySelector('.files-md') || document.querySelector('.files-code')), name, { timeout: 20000 });
    assert.ok(Date.now() - started < 10000, name + ' opened in time');
  }
  await page.click('.files-row:has-text("pic.png")');
  await page.waitForSelector('.files-image img');
  await page.click('.files-row:has-text("srv.mjs")');
  await page.waitForSelector('.files-code');
});

const LINKS = port => ['127.0.0.1', '127.1', '[::1]', 'localhost', 'LOCALHOST.', '2130706433', '0x7f.1', '[::ffff:7f00:1]', '0.0.0.0'].map((name, index) => `[link ${index}](http://${name}:${port}/welcome)`);

test('a link in rendered Markdown that points at this computer never sends the app\'s cookie (real browser)', { skip: NO_BROWSER }, async t => {
  const target = await recorder(t);
  const env = await previewSetup(t);
  const own = '[own port](http://127.0.0.1:' + env.app.port + '/api/state)';
  writeFileSync(join(env.repo, 'links.md'), '# Links\n\n' + LINKS(target.port).join('\n\n') + '\n\n' + own + '\n\n[secure](https://127.0.0.1:' + target.port + '/s)\n\n[other](https://example.com/x)\n');
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page, context } = browser;
  await page.goto(env.base + '/#/s/' + env.id);
  await page.click('#files-button');
  await page.click('.files-row:has-text("links.md")');
  await page.waitForSelector('.files-md');
  assert.equal(await page.locator('.files-md a').count(), 10, 'nine links to this computer, and the one to example.com; the app\'s own port and https are text');
  const hrefs = await page.locator('.files-md a').evaluateAll(list => list.map(a => a.getAttribute('href')));
  assert.deepEqual(hrefs.slice(0, 9), Array(9).fill('http://preview.localhost:' + target.port + '/welcome'));
  assert.equal(hrefs[9], 'https://example.com/x');
  const body = await page.textContent('.files-md');
  assert.match(body, /own port/); assert.match(body, /secure/);
  assert.equal(await page.locator('.files-md a:has-text("own port"), .files-md a:has-text("secure")').count(), 0, 'those two are not links');
  for (let i = 0; i < 9; i++) {
    const [tab] = await Promise.all([context.waitForEvent('page'), page.click('.files-md a:has-text("link ' + i + '")')]);
    await tab.waitForLoadState();
    await tab.close();
  }
  await until(() => target.seen.length >= 9, 'the program received the nine visits');
  assert.ok(target.seen.every(entry => entry.host.startsWith('preview.localhost:')), JSON.stringify(target.seen.map(entry => entry.host)));
  assert.deepEqual(leaked(target.seen, env.app.token), [], 'no visit carried the app\'s cookie');
});

test('a link in an agent\'s message does the same, and a hostile message neither freezes nor breaks the conversation (real browser)', { skip: NO_BROWSER }, async t => {
  const target = await recorder(t);
  const script = [];
  const api = await mockApi(t, script);
  const kit = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  script.push(claude([
    '[See the new page](http://127.0.0.1:' + target.port + '/welcome)', LINKS(target.port).slice(1).join(' '), '[own](http://localhost:' + kit.app.port + '/api/state)',
    '>'.repeat(5000) + ' quoted', '# a' + ' '.repeat(150000) + 'b', '[a](b'.repeat(30000), 'and the end'
  ].join('\n\n')));
  const session = await kit.begin(undefined);
  await kit.say(session, 'go');
  const browser = await openBrowser(t, kit);
  if (!browser) return;
  const { page, context } = browser;
  const started = Date.now();
  await page.goto(kit.base + '/#/s/' + session.id);
  await page.waitForSelector('.msg.assistant');
  await page.waitForFunction(() => document.querySelector('.msg.assistant')?.textContent.includes('and the end'), null, { timeout: 20000 });
  assert.ok(Date.now() - started < 15000, 'the conversation drew in time');
  assert.ok(await page.locator('.msg.assistant blockquote').count() <= 21);
  const hrefs = await page.locator('.msg.assistant a').evaluateAll(list => list.map(a => a.getAttribute('href')));
  assert.ok(hrefs.length >= 9 && hrefs.every(href => href.startsWith('http://preview.localhost:' + target.port + '/')), JSON.stringify(hrefs));
  assert.equal(await page.locator('.msg.assistant a:has-text("own")').count(), 0, 'the app\'s own port is text');
  const [tab] = await Promise.all([context.waitForEvent('page'), page.click('.msg.assistant a:has-text("See the new page")')]);
  await tab.waitForLoadState();
  await until(() => target.seen.length >= 1, 'the program received the visit');
  assert.ok(target.seen.every(entry => entry.host.startsWith('preview.localhost:')));
  assert.deepEqual(leaked(target.seen, kit.app.token), [], 'no cookie in the visit');
  await tab.close();
});

test('pictures are shown, Markdown has a switch to the source, and a text file has none (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t, { 'notes.md': '# Title\n\nSome *words*.\n\n- one\n- two\n\n```js\nconst a = 1;\n```\n' });
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  await page.goto(env.base + '/#/s/' + env.id);
  await page.click('#files-button');
  await page.click('.files-row:has-text("notes.md")');
  await page.waitForSelector('.files-md');
  assert.equal(await page.textContent('.files-md .md-h1'), 'Title');
  assert.equal(await page.locator('.files-md li').count(), 2);
  await page.click('.files-switch button:has-text("Source")');
  await page.waitForSelector('.files-code');
  assert.equal(await page.locator('.files-md').count(), 0);
  assert.match(await page.textContent('.files-text'), /^# Title/);
  await page.click('.files-switch button:has-text("Rendered")');
  await page.waitForSelector('.files-md');
  await page.click('.files-row:has-text("pic.png")');
  await page.waitForSelector('.files-image img');
  await until(() => page.evaluate(() => document.querySelector('.files-image img').naturalWidth === 1), 'the picture loads');
  assert.equal(await page.locator('.files-switch').count(), 0, 'no switch for a picture');
  await page.click('.files-row:has-text("srv.mjs")');
  await page.waitForSelector('.files-code');
  assert.equal(await page.locator('.files-switch').count(), 0);
});

test('a session of a project does not get a port that another of its sessions had lately, when it can (unit)', { skip: win && 'uses process groups' }, async t => {
  const env = await startApp(t);
  const dir = tempDir(t, 'sutra-ports-');
  writeFileSync(join(dir, 'prog.mjs'), 'setInterval(() => {}, 1000);\n');
  const repo = tempRepo(t);
  const project = await env.call('POST', 'projects', { path: repo });
  await env.call('PATCH', 'projects/' + project.id, { actions: [{ id: 'dev', name: 'Dev', command: process.execPath, args: ['prog.mjs'], timeoutSeconds: null, longRunning: true }] });
  const queue = [41300, 41300, 41301];
  const touch = (session, patch) => Object.assign(session.meta, patch);
  const actions = createActions({ store: env.app.store, touch, sandbox: null, env: extra => ({ ...process.env, ...extra }), pickPort: async () => queue.shift() ?? 41300 });
  cleanup(t, () => actions.stopAll()); // before the folder goes: the programs run in it
  const make = id => ({ gone: false, meta: { id, projectId: project.id, cwd: dir } });
  const first = make('s_ports_a');
  assert.equal((await actions.start(first, 'dev')).action.port, 41300);
  await actions.stop(first, 'dev');
  const second = make('s_ports_b');
  assert.equal((await actions.start(second, 'dev')).action.port, 41301, 'the port the project used a moment ago is skipped while another is on offer');
  await actions.stop(second, 'dev');
  // With nothing else on offer the port is used rather than refusing to start.
  const third = make('s_ports_c');
  assert.equal((await actions.start(third, 'dev')).action.port, 41300);
});

test('a file dropped on the message box is attached with the same limits as the button (real browser)', { skip: NO_BROWSER }, async t => {
  const api = await mockApi(t, [claude('Hi')]);
  const kit = await sutraApp(t, { api: 'anthropic', baseUrl: api.url, model: 'claude-opus-5-5' });
  const session = await kit.begin(undefined);
  const browser = await openBrowser(t, kit);
  if (!browser) return;
  const { page } = browser;
  await page.goto(kit.base + '/#/s/' + session.id);
  await page.waitForSelector('.composer');
  const drop = (name, type, bytes) => page.evaluate(({ name, type, bytes }) => {
    const data = new DataTransfer();
    data.items.add(new File([typeof bytes === 'string' ? bytes : new Uint8Array(bytes)], name, { type }));
    const target = document.querySelector('.composer');
    target.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, { name, type, bytes });
  await drop('notes.txt', 'text/plain', 'some words');
  await page.waitForSelector('.attach-chip:has-text("notes.txt")');
  await drop('dot.png', 'image/png', [...PNG]);
  await page.waitForSelector('.attach-chip:has-text("dot.png")');
  assert.equal(await page.locator('.attach-chip img').count(), 1, 'a picture gets a thumbnail');
  await drop('big.txt', 'text/plain', 'x'.repeat(256 * 1024 + 1));
  await page.waitForSelector('text=is larger than 256 KB');
  await drop('empty.txt', 'text/plain', '');
  await page.waitForSelector('text=empty.txt is empty');
  assert.equal(await page.locator('.attach-chip').count(), 2, 'the refused files were not attached');
});
