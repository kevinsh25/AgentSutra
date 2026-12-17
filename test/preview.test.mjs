// The preview of a running action's server, the Markdown and picture previews in Files, and the file drop on the prompt.
// Offline: the "dev server" is a small Node program, the browser is Chromium through Playwright when it is installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { frameSource } from '../core/preview.mjs';
import { FRAME_SANDBOX, WIDTHS, otherHost, previewPath, runningServer, serverOrigin } from '../web/preview-host.mjs';
import { DEVICE_ROUTES } from '../core/remote.mjs';
import { cleanup, git, startApp, tempRepo } from './helpers.mjs';
import { mockApi } from './mock-api.mjs';
import { claude, sutraApp } from './sutra-kit.mjs';

const win = process.platform === 'win32';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
let playwright = null;
try { playwright = createRequire(import.meta.url)('playwright'); } catch { /* not installed */ }
const NO_BROWSER = win ? 'untested on Windows: the dev server fixture uses POSIX process groups' : !playwright ? 'Playwright is not installed' : false;

// ---- the rules, without a browser ----

test('the frame is on the other loopback name than the app, and only there', () => {
  assert.equal(otherHost('127.0.0.1'), 'localhost');
  assert.equal(otherHost('localhost'), '127.0.0.1');
  assert.equal(otherHost('LOCALHOST'), '127.0.0.1');
  assert.equal(otherHost('[::1]'), 'localhost');
  for (const name of ['example.com', '192.168.1.5', '0.0.0.0', '', undefined, 'localhost.evil.com', '127.0.0.1.evil.com']) assert.equal(otherHost(name), null, String(name));
  assert.equal(serverOrigin('127.0.0.1', 5173), 'http://localhost:5173');
  assert.equal(serverOrigin('localhost', 5173), 'http://127.0.0.1:5173');
  for (const port of [0, -1, 65536, 1.5, 'x', null, undefined, '80; evil']) assert.equal(serverOrigin('127.0.0.1', port), null, String(port));
  assert.equal(serverOrigin('example.com', 5173), null);
  // Never the same name as the app.
  for (const name of ['127.0.0.1', 'localhost', '[::1]']) assert.notEqual(new URL(serverOrigin(name, 3000)).hostname, name.replace(/[[\]]/g, ''));
});

test('the address bar takes paths on that server and refuses anything else', () => {
  const origin = 'http://localhost:5173';
  assert.equal(previewPath('', origin), '/');
  assert.equal(previewPath('   ', origin), '/');
  assert.equal(previewPath('/', origin), '/');
  assert.equal(previewPath('/about?x=1#top', origin), '/about?x=1#top');
  assert.equal(previewPath('about', origin), '/about');
  assert.equal(previewPath('?page=2', origin), '/?page=2');
  assert.equal(previewPath('http://localhost:5173/docs', origin), '/docs', 'the full address of the same server is fine');
  assert.equal(previewPath('/a/../b', origin), '/b');
  const refused = [
    'http://example.com/', 'https://localhost:5173/', 'http://localhost:5174/', 'http://127.0.0.1:5173/', 'http://127.0.0.1:4517/', '//example.com/x', '//localhost:5173@evil.com/',
    '\\\\example.com', '/\\example.com', 'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'blob:http://localhost:5173/x', 'ftp://localhost/',
    'http://localhost:5173@evil.com/', 'http://evil.com#@localhost:5173/', '/a\nb', '/a\tb', '/a b', '/\u0000', '/' + 'x'.repeat(2001), 'http://localhost:5173.evil.com/'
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

test('the app\'s pages may frame only the other loopback name', () => {
  assert.equal(frameSource('127.0.0.1:4517'), 'http://localhost:*');
  assert.equal(frameSource('[::1]:4517'), 'http://localhost:*');
  assert.equal(frameSource('localhost:4517'), 'http://127.0.0.1:*');
  for (const host of ['example.com', '', undefined, '192.168.0.2:4517', 'evil.localhost.com']) assert.equal(frameSource(host), "'none'", String(host));
});

test('the preview has no route: nothing for a device to call, nothing for an agent to set', () => {
  assert.ok(!Object.keys(DEVICE_ROUTES).some(route => /preview|actions/.test(route)), 'a paired device reaches no action and no preview route');
});

// ---- headers ----

test('the app\'s pages cannot be framed, and may frame only the other loopback name', async t => {
  const env = await startApp(t);
  const page = await env.raw('GET', '/');
  assert.equal(page.status, 200);
  const policy = page.headers.get('content-security-policy');
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /frame-src http:\/\/localhost:\*;/);
  assert.doesNotMatch(policy, /frame-src[^;]*127\.0\.0\.1/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const signedOut = await fetch(env.base + '/');
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.headers.get('x-frame-options'), 'DENY', 'the page for a visitor without the link cannot be framed either');
  assert.match(signedOut.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  // Every script of the app is served with the same headers.
  const script = await env.raw('GET', '/views/preview.mjs');
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('x-frame-options'), 'DENY');
  // Opened as localhost, the other name is the one it may frame.
  const viaLocalhost = await fetch('http://localhost:' + env.app.port + '/', { headers: { cookie: env.cookie } });
  assert.match(viaLocalhost.headers.get('content-security-policy'), /frame-src http:\/\/127\.0\.0\.1:\*;/);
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

test('a Markdown file arrives as text; the page renders it with the app\'s renderer, which has no way to load anything', () => {
  const source = readFileSync(new URL('../web/markdown.mjs', import.meta.url), 'utf8');
  assert.ok(!/<img|<iframe|<script|innerHTML|dangerouslySetInnerHTML|<link|<object|<embed|<video|<audio|<source|<style/i.test(source.replace(/\/\/.*$/gm, '')), 'the renderer builds no element that loads or runs anything');
  assert.ok(!/\bfetch\(|XMLHttpRequest|new Image|import\(/.test(source));
});

// ---- the browser ----

// The program the tests run as a dev server: it records the Cookie header of every request, and serves a page that tries to reach the app.
const SERVER = `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const app = process.env.APP_BASE || '';
createServer((request, response) => {
  appendFileSync('seen.log', JSON.stringify({ url: request.url, host: request.headers.host, cookie: request.headers.cookie || '' }) + '\\n');
  response.setHeader('content-type', 'text/html');
  if (request.url.startsWith('/about')) return response.end('<title>about</title><h1 id="page">about page</h1>');
  response.end('<title>dev</title><h1 id="page">hello from the dev server</h1><script>document.cookie = "own=1; path=/"; window.name = "dev";</script>');
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));
`;

async function previewSetup(t, { network = null } = {}) {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'srv.mjs'), SERVER);
  writeFileSync(join(repo, 'notes.md'), '# Title\n\nSome *words* and [a link](https://example.com/x).\n\n![beacon](http://127.0.0.1:BEACON/img.png)\n\n<img src="http://127.0.0.1:BEACON/raw.png" onerror="document.title=\'ran\'">\n\n<script>document.title = "ran"</script>\n\n- one\n- two\n\n```js\nconst a = 1;\n```\n');
  writeFileSync(join(repo, 'pic.png'), PNG);
  writeFileSync(join(repo, '.gitignore'), 'seen.log\n');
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

async function openBrowser(t, env) {
  let engine;
  try { engine = await playwright.chromium.launch(); } catch (error) { t.skip('Chromium could not be started: ' + error.message.split('\n')[0]); return null; }
  cleanup(t, () => engine.close());
  const page = await engine.newPage({ viewport: { width: 1300, height: 900 } });
  await page.goto(env.base + '/?token=' + env.app.token);
  return { engine, page };
}

async function until(check, what, ms = 15000) {
  const started = Date.now();
  for (;;) { const value = await check(); if (value) return value; if (Date.now() - started > ms) assert.fail('never happened: ' + what); await sleep(50); }
}

test('the app\'s cookie is not sent to the action\'s server, but it is to the same name (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  await env.run('dev');
  const server = await until(async () => { const now = await env.state('dev'); return now.status === 'running' && now.port ? now : null; }, 'the server runs');
  await until(async () => (await fetch('http://127.0.0.1:' + server.port + '/').catch(() => null))?.ok, 'the server answers');
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  // The app is open on 127.0.0.1 and holds its cookie there: the page in the app works, so the cookie is set.
  assert.ok((await page.context().cookies(env.base)).some(cookie => cookie.name === 'agentsutra_session'), 'the app\'s cookie is in the browser');
  const before = env.seen().length;
  // The link and the frame use the other name.
  await page.goto('http://localhost:' + server.port + '/about');
  assert.equal(await page.textContent('#page'), 'about page');
  const other = env.seen().slice(before);
  assert.ok(other.length > 0 && other.every(entry => entry.host.startsWith('localhost:')), 'the server was reached as localhost');
  assert.ok(other.every(entry => !/agentsutra_session|session=/.test(entry.cookie)), 'the app\'s cookie was not sent: ' + JSON.stringify(other));
  // The control: the same server reached under the app's own name does receive it. This is what the old link did.
  const mark = env.seen().length;
  await page.goto('http://127.0.0.1:' + server.port + '/about');
  const same = env.seen().slice(mark);
  assert.ok(same.some(entry => entry.cookie.includes('agentsutra_session=' + env.app.token)), 'sanity: the cookie follows the host name, not the port');
});

test('the Preview panel appears only while a server runs, frames it on the other name, and cannot reach the app (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  await page.goto(env.base + '/#/s/' + env.id);
  await page.waitForSelector('.actions-strip');
  assert.equal(await page.locator('#preview-button').count(), 0, 'no button while nothing runs');
  // A plain action has no port, so it does not offer a preview either.
  await env.run('plain');
  await sleep(300);
  assert.equal(await page.locator('#preview-button').count(), 0, 'no button for an action that is not a server');
  await until(async () => (await env.state('plain')).status !== 'running', 'the plain action ends', 8000);
  await env.run('dev');
  await page.waitForSelector('#preview-button');
  // The link in the strip uses the other name.
  const link = await page.getAttribute('.actions-strip a[href^="http"]', 'href');
  assert.match(link, /^http:\/\/localhost:\d+$/);
  await page.click('#preview-button');
  await page.waitForSelector('iframe.preview-frame');
  const frameEl = page.locator('iframe.preview-frame');
  const src = await frameEl.getAttribute('src');
  assert.match(src, /^http:\/\/localhost:\d+\/$/);
  assert.equal(await frameEl.getAttribute('sandbox'), FRAME_SANDBOX);
  assert.equal(await frameEl.getAttribute('referrerpolicy'), 'no-referrer');
  const frame = await until(() => page.frames().find(entry => entry.url().startsWith('http://localhost:')), 'the frame loads');
  await frame.waitForSelector('#page');
  assert.equal(await frame.textContent('#page'), 'hello from the dev server');
  await page.screenshot({ path: process.env.PREVIEW_SHOT || join(env.repo, 'shot.png') }).catch(() => {});
  // What the page in the frame can and cannot do.
  const result = await frame.evaluate(async app => {
    const out = {};
    out.origin = location.origin;
    try { const r = await fetch(app + '/api/sessions', { credentials: 'include' }); out.fetch = 'status ' + r.status; } catch { out.fetch = 'blocked'; }
    try { const r = await fetch(app + '/api/sessions', { mode: 'no-cors', credentials: 'include' }); out.noCors = r.type; } catch { out.noCors = 'blocked'; }
    out.popup = window.open('http://localhost:1/') === null ? 'blocked' : 'opened';
    try { top.location.href = 'http://localhost:1/stolen'; out.top = 'allowed'; } catch { out.top = 'blocked'; }
    try { out.parentName = parent.document.title; } catch { out.parent = 'blocked'; }
    out.cookie = document.cookie;
    return out;
  }, env.base);
  assert.equal(result.fetch, 'blocked', 'no CORS answer from the app');
  assert.equal(result.popup, 'blocked');
  assert.equal(result.top, 'blocked');
  assert.equal(result.parent, 'blocked', 'the app\'s page cannot be read from the frame');
  assert.ok(!result.cookie.includes('agentsutra_session'));
  assert.equal(result.origin, new URL(src).origin);
  await sleep(300);
  assert.ok(page.url().startsWith(env.base + '/#/s/'), 'the app\'s own page was not navigated by the frame');
  // The app's page cannot be framed by it.
  const framed = await frame.evaluate(app => new Promise(resolve => {
    const inner = document.createElement('iframe');
    inner.src = app + '/';
    inner.onload = () => { try { resolve('loaded: ' + inner.contentDocument?.title); } catch { resolve('loaded, unreadable'); } };
    document.body.append(inner);
    setTimeout(() => resolve('timeout'), 4000);
  }), env.base);
  const inner = page.frames().find(entry => entry !== page.mainFrame() && entry.parentFrame() === frame);
  const innerHtml = inner ? await inner.content().catch(() => '') : '';
  assert.ok(!/id="app"|AgentSutra|preact-htm/i.test(innerHtml), 'the app is not shown inside the frame: ' + framed + ' ' + innerHtml.slice(0, 200));
  const cookies = env.seen().map(entry => entry.cookie).join(' ');
  assert.ok(!cookies.includes('agentsutra_session'), 'the server never saw the app\'s cookie');

  // The address bar: a path goes; another server is refused and nothing changes.
  await page.fill('.preview-address input', '/about');
  await page.click('.preview-address button');
  await until(() => page.frames().find(entry => entry.url() === src.replace(/\/$/, '') + '/about'), 'the frame shows /about');
  const about = page.frames().find(entry => entry.url().endsWith('/about'));
  assert.equal(await about.textContent('#page'), 'about page');
  for (const bad of ['http://example.com/', '//example.com/', 'javascript:alert(1)', 'http://127.0.0.1:' + new URL(env.base).port + '/']) {
    await page.fill('.preview-address input', bad);
    await page.click('.preview-address button');
    await page.waitForSelector('.preview-note[role=alert]');
    assert.equal(await frameEl.getAttribute('src'), src.replace(/\/$/, '') + '/about', 'a refused address changes nothing: ' + bad);
  }
  // Widths and Open in browser.
  await page.click('.preview-widths button:has-text("Phone")');
  assert.equal(await frameEl.evaluate(node => node.style.width), '390px');
  await page.click('.preview-widths button:has-text("Tablet")');
  assert.equal(await frameEl.evaluate(node => node.style.width), '768px');
  await page.click('.preview-widths button:has-text("Full")');
  assert.equal(await frameEl.evaluate(node => node.style.width), '');
  const open = page.locator('.preview-bar a');
  assert.match(await open.getAttribute('href'), /^http:\/\/localhost:\d+\/about$/);
  assert.equal(await open.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await open.getAttribute('target'), '_blank');
  // Reload asks the server again.
  const count = env.seen().length;
  await page.click('.preview-bar button:has-text("Reload")');
  await until(() => env.seen().length > count, 'Reload loads the page again');
  // When the action stops the panel and its button go.
  await env.stop('dev');
  await until(async () => (await page.locator('.preview-panel').count()) === 0 && (await page.locator('#preview-button').count()) === 0, 'the panel goes when the server stops');
});

test('Markdown in Files is rendered without loading anything, with a switch to the source; pictures are shown (real browser)', { skip: NO_BROWSER }, async t => {
  const env = await previewSetup(t);
  const beacon = [];
  const listener = createServer((request, response) => { beacon.push(request.url); response.end('x'); });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => listener.close());
  const text = readFileSync(join(env.repo, 'notes.md'), 'utf8').replaceAll('BEACON', String(listener.address().port));
  writeFileSync(join(env.repo, 'notes.md'), text);
  const browser = await openBrowser(t, env);
  if (!browser) return;
  const { page } = browser;
  await page.goto(env.base + '/#/s/' + env.id);
  await page.click('#files-button');
  await page.click('.files-row:has-text("notes.md")');
  await page.waitForSelector('.files-md');
  assert.equal(await page.textContent('.files-md .md-h1'), 'Title');
  assert.equal(await page.locator('.files-md em').textContent(), 'words');
  assert.equal(await page.locator('.files-md li').count(), 2);
  assert.equal(await page.locator('.files-md img').count(), 0, 'no picture element, whatever the file says');
  assert.equal(await page.locator('.files-md script').count(), 0);
  const link = page.locator('.files-md a:has-text("a link")');
  assert.equal(await link.getAttribute('href'), 'https://example.com/x');
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  const body = await page.textContent('.files-md');
  assert.match(body, /<img src=/, 'raw HTML is shown as text');
  assert.match(body, /<script>/);
  await sleep(500);
  assert.notEqual(await page.title(), 'ran', 'nothing in the file ran');
  assert.deepEqual(beacon, [], 'nothing was requested from the addresses in the file');
  await page.click('.files-switch button:has-text("Source")');
  await page.waitForSelector('.files-code');
  assert.equal(await page.locator('.files-md').count(), 0);
  assert.match(await page.textContent('.files-text'), /^# Title/);
  await page.click('.files-switch button:has-text("Rendered")');
  await page.waitForSelector('.files-md');
  await page.screenshot({ path: join(env.repo, 'shot-md.png') }).catch(() => {});
  // A picture is shown from the route that sends it with a fixed type.
  await page.click('.files-row:has-text("pic.png")');
  await page.waitForSelector('.files-image img');
  await until(() => page.evaluate(() => document.querySelector('.files-image img').naturalWidth === 1), 'the picture loads');
  assert.equal(await page.locator('.files-switch').count(), 0, 'no switch for a picture');
  // A text file that is not Markdown has no switch.
  await page.click('.files-row:has-text("srv.mjs")');
  await page.waitForSelector('.files-code');
  assert.equal(await page.locator('.files-switch').count(), 0);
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
  // The limits of the button apply: text up to 256 KB, and an empty file is refused.
  await drop('big.txt', 'text/plain', 'x'.repeat(256 * 1024 + 1));
  await page.waitForSelector('text=is larger than 256 KB');
  await drop('empty.txt', 'text/plain', '');
  await page.waitForSelector('text=empty.txt is empty');
  assert.equal(await page.locator('.attach-chip').count(), 2, 'the refused files were not attached');
});
