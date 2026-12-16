// Launches the desktop app for real with Playwright's Electron support, runs a demo
// session through the API of the page, and fails on any console error.
//   npm run smoke        (on Linux without a display: xvfb-run -a npm run smoke)
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let _electron;
try { ({ _electron } = require('playwright')); }
catch {
  // Playwright is installed globally on CI images and in the dev container.
  const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
  ({ _electron } = require(join(root, 'playwright')));
}

const here = fileURLToPath(new URL('.', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'agentsutra-smoke-'));
const home = join(sandbox, 'home'), project = join(sandbox, 'project'), shot = process.env.SMOKE_SCREENSHOT, packaged = process.env.SMOKE_PACKAGED;
mkdirSync(project, { recursive: true });
writeFileSync(join(project, 'README.md'), '# smoke\n');

const failures = [], errors = [];
const check = (ok, message) => { console.log((ok ? 'ok   ' : 'FAIL ') + message); if (!ok) failures.push(message); };
const userData = join(sandbox, 'user-data');
const launch = () => _electron.launch({
  // The copy installed in this folder, not one next to Playwright. SMOKE_PACKAGED=<binary> tests an unpacked build instead.
  executablePath: packaged || require('electron'),
  // Running as root (a container) or on CI runners without a SUID sandbox, Chromium needs --no-sandbox.
  args: [...(process.getuid?.() === 0 || process.env.SMOKE_NO_SANDBOX ? ['--no-sandbox'] : []), ...(packaged ? [] : [join(here, 'main.mjs')])],
  env: { ...process.env, AGENTSUTRA_HOME: home, AGENTSUTRA_DEMO: '1', AGENTSUTRA_USER_DATA: userData, SUTRA_DEMO_FAST: '1' },
  timeout: 60000
});
let app;
try {
  app = await launch();
  const page = await app.firstWindow();
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(String(error)));

  await page.waitForSelector('.shell', { timeout: 30000 });
  check(true, 'app shell rendered at ' + new URL(page.url()).origin);
  check(!page.url().includes('token='), 'launch token left the address bar');
  const firstOrigin = new URL(page.url()).origin;
  await page.evaluate(() => localStorage.setItem('smoke-stable', 'yes'));

  // Copy buttons call navigator.clipboard.writeText from a click, which needs the clipboard permission.
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'smoke-copy'; button.textContent = 'copy'; button.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
    button.onclick = () => navigator.clipboard.writeText('smoke').then(() => { button.dataset.result = 'ok'; }, error => { button.dataset.result = 'rejected ' + error.name; });
    document.body.append(button);
  });
  await page.click('#smoke-copy');
  await page.waitForFunction(() => document.getElementById('smoke-copy').dataset.result, null, { timeout: 5000 }).catch(() => {});
  const copied = await page.getAttribute('#smoke-copy', 'data-result');
  check(copied === 'ok', 'a click-driven clipboard write resolved (' + copied + ')');
  await page.evaluate(() => document.getElementById('smoke-copy').remove());
  // Anything else stays refused.
  const refused = await page.evaluate(() => navigator.geolocation ? new Promise(done => navigator.geolocation.getCurrentPosition(() => done('granted'), error => done('denied ' + error.code))) : 'none');
  check(String(refused).startsWith('denied'), 'other permissions are still refused (' + refused + ')');
  const api = (method, path, body) => page.evaluate(async ({ method, path, body }) => {
    const response = await fetch('/api/' + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { ok: response.ok, data: await response.json() };
  }, { method, path, body });

  const added = await api('POST', 'projects', { path: project });
  check(added.ok, 'project added');
  const created = await api('POST', 'sessions', { projectId: added.data.id, agents: [{ provider: 'demo' }], mode: 'full', isolate: false, prompt: 'Say hello' });
  check(created.ok, 'demo session started');
  const id = created.data.sessions[0].id;
  let view;
  for (let i = 0; i < 300; i++) {
    view = (await api('GET', 'sessions/' + id)).data;
    if (view.session.status === 'idle' || view.session.status === 'error') break;
    await new Promise(done => setTimeout(done, 100));
  }
  check(view.session.status === 'idle', 'demo agent finished its turn (status: ' + view.session.status + ')');
  check(view.items.some(item => item.type === 'assistant' && item.text), 'the agent answered');

  // The MCP launcher and `node` servers must run as Node, not open another Electron window.
  const demoServer = fileURLToPath(new URL('../examples/demo-server.mjs', import.meta.url));
  const saved = await api('PUT', 'mcp', { servers: [{ name: 'text', command: 'node', args: [demoServer, 'text'] }] });
  check(saved.ok, 'MCP manifest saved');
  const probe = await api('POST', 'mcp/probe', {});
  const report = probe.data.reports?.[0];
  check(!!report?.ok && report.tools.length > 0, 'MCP server started with "node" answered the probe: ' + JSON.stringify(report));

  // Window behaviour: the menu, blocked navigation, and the close prompt while an agent waits.
  await page.evaluate(() => { location.hash = '#/settings'; });
  await app.evaluate(({ Menu }) => {
    const find = items => { for (const item of items) { if (item.label === 'New session') return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit; } };
    find(Menu.getApplicationMenu().items).click();
  });
  await page.waitForFunction(() => location.hash === '#/new', null, { timeout: 5000 }).then(() => check(true, 'menu "New session" navigated to #/new'), () => check(false, 'menu "New session" did not navigate'));
  // Updates: nothing is requested unless asked, and the menu items exist. fetch is replaced inside the app to record and answer requests.
  const menuLabels = await app.evaluate(({ Menu }) => {
    const out = []; const walk = items => items.forEach(item => { out.push(item.label + (item.type === 'checkbox' ? ':' + item.checked : '')); if (item.submenu) walk(item.submenu.items); });
    walk(Menu.getApplicationMenu().items); return out;
  });
  check(menuLabels.includes('Check for Updates…') && menuLabels.includes('Check for updates when the app starts:false'), 'update menu items exist and the start-up check is off by default');
  await app.evaluate(({ dialog, shell }) => {
    globalThis.requests = []; globalThis.shownBoxes = []; globalThis.opened = []; globalThis.releaseTag = '99.0.0'; globalThis.releaseLink = null;
    globalThis.fetch = async url => {
      globalThis.requests.push(String(url));
      const tag = globalThis.releaseTag;
      return new Response(JSON.stringify({ tag_name: 'v' + tag, draft: false, prerelease: false, html_url: globalThis.releaseLink || 'https://github.com/kevinsh25/AgentSutra/releases/tag/v' + tag }), { status: 200 });
    };
    dialog.showMessageBox = async (...args) => { globalThis.shownBoxes.push(args.at(-1)); return { response: 0 }; };
    shell.openExternal = async url => { globalThis.opened.push(url); };
  });
  await page.waitForTimeout(1500);
  check((await app.evaluate(() => globalThis.requests)).length === 0, 'a default launch made no update request');
  const clickItem = label => app.evaluate(({ Menu }, label) => {
    const find = items => { for (const item of items) { if (item.label === label) return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit; } };
    find(Menu.getApplicationMenu().items).click();
  }, label);
  const settle = async () => { await page.waitForTimeout(600); return app.evaluate(() => ({ requests: globalThis.requests.splice(0), boxes: globalThis.shownBoxes.splice(0), opened: globalThis.opened.splice(0) })); };
  await clickItem('Check for Updates…');
  let got = await settle();
  check(got.requests.length === 1 && got.requests[0].startsWith('https://api.github.com/') && /Version 99\.0\.0 is available/.test(got.boxes[0]?.message || '')
    && got.opened.join() === 'https://github.com/kevinsh25/AgentSutra/releases/tag/v99.0.0', 'manual check offered the newer version and opened its release page: ' + JSON.stringify(got));
  await app.evaluate(() => { globalThis.releaseLink = 'https://evil.example/kevinsh25/AgentSutra/releases/tag/v99.0.0'; });
  await clickItem('Check for Updates…');
  got = await settle();
  check(got.opened.length === 0 && /latest version/.test(got.boxes[0]?.message || ''), 'a release link pointing elsewhere was ignored: ' + JSON.stringify(got));
  await app.evaluate(() => { globalThis.releaseLink = null; globalThis.releaseTag = '0.0.1'; });
  await clickItem('Check for Updates…');
  got = await settle();
  check(got.opened.length === 0 && /latest version/.test(got.boxes[0]?.message || ''), 'an older release reads as up to date: ' + JSON.stringify(got));
  await app.evaluate(() => { globalThis.fetch = async () => { throw new TypeError('fetch failed'); }; });
  await clickItem('Check for Updates…');
  got = await settle();
  check(/could not be completed/.test(got.boxes[0]?.message || '') && /network was not reachable/.test(got.boxes[0]?.detail || ''), 'a failed manual check says why: ' + JSON.stringify(got.boxes));
  await clickItem('Check for updates when the app starts');
  const stored = JSON.parse(readFileSync(join(userData, 'updates.json'), 'utf8'));
  check(stored.checkOnStart === true && (await app.evaluate(() => globalThis.requests)).length === 0, 'the start-up check can be turned on and is remembered without making a request');
  await clickItem('Check for updates when the app starts');
  check(JSON.parse(readFileSync(join(userData, 'updates.json'), 'utf8')).checkOnStart === false, 'and turned off again');

  const origin = new URL(page.url()).origin;
  // External links go to the default browser, never into this window. Record the calls instead of opening one.
  await app.evaluate(({ shell }) => { globalThis.opened = []; shell.openExternal = async url => { globalThis.opened.push(url); }; });
  await page.evaluate(() => { location.href = 'http://example.invalid/navigated'; });
  await page.waitForTimeout(700);
  check(page.url().startsWith(origin), 'navigation away from the app origin was blocked (' + page.url() + ')');
  await page.evaluate(() => window.open('http://example.invalid/popup'));
  await page.waitForTimeout(500);
  check(app.windows().length === 1, 'window.open was denied (' + app.windows().length + ' window)');
  const opened = await app.evaluate(() => globalThis.opened);
  check(opened.join() === 'http://example.invalid/navigated,http://example.invalid/popup', 'both links went to the default browser: ' + opened.join(' '));

  // Notifications: the permission prompt is answered by the app's own handler, and only after the user opts in.
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.waitForSelector('input[aria-describedby="notify-note"]');
  check(await page.evaluate(() => localStorage.getItem('agentsutra.notifications')) === null, 'notifications are not enabled before the user chooses');
  await page.check('input[aria-describedby="notify-note"]');
  await page.waitForFunction(() => localStorage.getItem('agentsutra.notifications') === 'on', null, { timeout: 5000 })
    .then(() => check(true, 'turning notifications on was granted inside the desktop app'), () => check(false, 'notification permission was not granted'));

  // A dismissed permission prompt leaves the checkbox unticked.
  const box = 'input[aria-describedby="notify-note"]';
  await page.uncheck(box);
  await page.evaluate(() => { globalThis.realAsk = Notification.requestPermission; Notification.requestPermission = async () => 'default'; });
  await page.click(box);
  await page.waitForTimeout(300);
  check(!(await page.isChecked(box)), 'a dismissed permission prompt leaves the checkbox unticked');
  await page.evaluate(() => { Notification.requestPermission = globalThis.realAsk; });
  await page.check(box);
  await page.waitForFunction(() => localStorage.getItem('agentsutra.notifications') === 'on', null, { timeout: 5000 });
  // Notification text never carries a command line, and long titles are cut.
  const text = await page.evaluate(async () => {
    const { describeRequest, noteTitle } = await import('/notify.mjs');
    return { bash: describeRequest({ kind: 'bash', title: 'export TOKEN=sk-secret-123 && deploy' }), other: describeRequest({ kind: 'web', title: 'https://x.test/?key=1' }),
      edit: describeRequest({ kind: 'edit', title: 'notes.md' }), title: noteTitle('x'.repeat(100)).length };
  });
  check(text.bash === 'Approval needed to run a command' && text.other === 'Approval needed' && text.edit.endsWith('notes.md') && text.title === 60, 'approval text never includes a command: ' + JSON.stringify(text));
  await page.evaluate(() => {
    globalThis.shown = []; const Real = Notification;
    globalThis.Notification = class extends Real { constructor(title, options) { super(title, options); globalThis.shown.push({ title, body: options?.body }); } };
  });
  const asking = await api('POST', 'sessions', { projectId: added.data.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: false, prompt: 'Edit the notes' });
  const askId = asking.data.sessions[0].id;
  for (let i = 0; i < 100; i++) { if ((await api('GET', 'sessions/' + askId)).data.session.status === 'waiting') break; await new Promise(done => setTimeout(done, 100)); }
  check((await api('GET', 'sessions/' + askId)).data.session.status === 'waiting', 'a session is waiting for approval');
  await page.waitForTimeout(400);
  const shown = await page.evaluate(() => globalThis.shown);
  check(shown.length > 0 && shown.every(note => !/wc -l/.test(note.body)) && /change a file/.test(shown[0].body), 'the approval notification body was generic: ' + JSON.stringify(shown));
  const closing = answer => app.evaluate(async ({ BrowserWindow, dialog }, response) => {
    let asked = null;
    dialog.showMessageBox = async (...args) => { asked = args.at(-1); return { response }; };
    const window = BrowserWindow.getAllWindows()[0];
    window.close();
    await new Promise(done => setTimeout(done, 400));
    return { asked: asked && asked.message, visible: window.isVisible(), destroyed: window.isDestroyed() };
  }, answer);
  let outcome = await closing(2);
  check(!!outcome.asked && outcome.visible, 'closing while an agent works asks first and Cancel keeps the window: ' + JSON.stringify(outcome));
  outcome = await closing(0);
  check(!!outcome.asked && !outcome.visible && !outcome.destroyed, 'Keep running hides the window instead of quitting: ' + JSON.stringify(outcome));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());

  await page.waitForTimeout(500);
  if (shot) await page.screenshot({ path: shot });
  // A second launch on the same user data keeps the origin, so the page's saved settings survive.
  await app.close().catch(() => {});
  app = await launch();
  const again = await app.firstWindow();
  await again.waitForSelector('.shell', { timeout: 30000 });
  check(new URL(again.url()).origin === firstOrigin, 'second launch kept the same origin (' + firstOrigin + ' then ' + new URL(again.url()).origin + ')');
  check(await again.evaluate(() => localStorage.getItem('smoke-stable')) === 'yes', 'localStorage written in the first launch is present in the second');
  check(errors.length === 0, 'no console errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
} catch (error) {
  check(false, 'smoke test crashed: ' + (error?.stack || error));
} finally {
  await app?.close().catch(() => {});
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures.length ? '\nSmoke test FAILED' : '\nSmoke test passed');
process.exit(failures.length ? 1 : 0);
