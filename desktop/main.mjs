// AgentSutra desktop shell. It runs the same server as `node agentsutra.mjs ui`,
// in this process, and shows it in a window. The core stays dependency-free;
// only this folder knows about Electron.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, Tray, app, dialog, ipcMain, nativeImage, screen, session, shell } from 'electron';
import { loginShellPath } from './login-path.mjs';
import { appBundle, downloadVerified, installMac, installWindows, planInstall, runningIdentity, withCleanup } from './installer.mjs';
import { checkForUpdate, dueForQuietCheck, releaseUrl } from './updates.mjs';

const RELEASES = 'https://github.com/kevinsh25/AgentSutra/releases';
const assets = fileURLToPath(new URL('./assets/', import.meta.url));
const isMac = process.platform === 'darwin';

// The smoke test and developers can keep Chromium's own data apart from the real app.
if (process.env.AGENTSUTRA_USER_DATA) app.setPath('userData', process.env.AGENTSUTRA_USER_DATA);
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-background-networking');
app.setAppUserModelId('io.github.kevinsh25.agentsutra');

let win = null, tray = null, backend = null, origin = '';
let quitting = false, closed = false, exiting = false, counts = { working: 0, waiting: 0 }, refreshTimer = null;

// ---- remembered window size and position
const statePath = () => join(app.getPath('userData'), 'window-state.json');
function loadBounds() {
  try {
    const saved = JSON.parse(readFileSync(statePath(), 'utf8'));
    const bounds = { width: Math.max(900, saved.width | 0), height: Math.max(600, saved.height | 0) };
    const visible = Number.isFinite(saved.x) && Number.isFinite(saved.y) && screen.getAllDisplays().some(({ workArea: a }) =>
      saved.x < a.x + a.width - 80 && saved.x + bounds.width > a.x + 80 && saved.y >= a.y - 20 && saved.y < a.y + a.height - 80);
    return { ...bounds, ...(visible ? { x: saved.x, y: saved.y } : {}), maximized: saved.maximized === true };
  } catch { return { width: 1280, height: 820, maximized: false }; }
}
// The last un-maximized bounds are what we restore, so maximizing does not forget them.
let normalBounds = null;
function saveBounds() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  if (!win.isMaximized()) normalBounds = win.getBounds();
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ ...normalBounds, maximized: win.isMaximized() }));
  } catch { /* losing the window position is harmless */ }
}
let boundsTimer = null;
const saveSoon = () => { clearTimeout(boundsTimer); boundsTimer = setTimeout(saveBounds, 400); };

const isHttp = url => { try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch { return false; } };
const sameOrigin = url => { try { return new URL(url).origin === origin; } catch { return false; } };
const openExternal = url => { if (isHttp(url)) shell.openExternal(url).catch(() => {}); };

// ---- update check: only when asked, or once a day if the person turned it on
const updatesPath = () => join(app.getPath('userData'), 'updates.json');
let updateSettings = { checkOnStart: false, lastChecked: 0 }, checking = false;
function loadUpdateSettings() {
  try {
    const saved = JSON.parse(readFileSync(updatesPath(), 'utf8'));
    updateSettings = { checkOnStart: saved.checkOnStart === true, lastChecked: Number.isFinite(saved.lastChecked) ? saved.lastChecked : 0 };
  } catch { /* first launch: off, never checked */ }
}
function saveUpdateSettings() {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(updatesPath(), JSON.stringify(updateSettings));
  } catch { /* the choice just is not remembered */ }
}
// app.getVersion() reports Electron's own version when the app is started as `electron main.mjs`.
function appVersion() {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')).version; } catch { return app.getVersion(); }
}
async function checkUpdates({ quiet }) {
  if (checking) return;
  checking = true;
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
  const say = options => dialog.showMessageBox(...(parent ? [parent] : []), { type: 'info', noLink: true, title: 'AgentSutra', ...options });
  try {
    if (quiet) { updateSettings.lastChecked = Date.now(); saveUpdateSettings(); }
    const result = await checkForUpdate(appVersion());
    if (result.newer) {
      const identity = app.isPackaged ? await runningIdentity({ platform: process.platform, execPath: process.execPath }) : null;
      const plan = planInstall({ current: result.current, release: result.release, packaged: app.isPackaged, signed: !!identity, platform: process.platform, arch: process.arch });
      const url = releaseUrl(result.release.url);
      if (plan.ok) {
        const { response } = await say({ buttons: ['Download and install', 'Open release page', 'Not now'], defaultId: 0, cancelId: 2,
          message: 'Version ' + result.release.version + ' is available.',
          detail: 'You have ' + result.current + '. If you choose Download and install, the app downloads the new version from this repository\'s release, checks it against the release\'s checksums and its signature, and asks again before it restarts.' });
        if (response === 0) await installUpdate(plan, identity, say, parent);
        else if (response === 1 && url) shell.openExternal(url).catch(() => {});
      } else {
        const { response } = await say({ buttons: ['Open release page', 'Not now'], defaultId: 0, cancelId: 1,
          message: 'Version ' + result.release.version + ' is available.',
          detail: 'You have ' + result.current + '. This build does not install updates itself (' + plan.reason + '): download the new version from its release page.' });
        if (response === 0 && url) shell.openExternal(url).catch(() => {});
      }
    } else if (!quiet) {
      await say({ buttons: ['OK'], message: 'You have the latest version.', detail: 'You are running AgentSutra ' + result.current + '.' });
    }
  } catch (error) {
    if (!quiet) await say({ type: 'warning', buttons: ['OK'], message: 'The check for updates could not be completed.', detail: String(error?.message || error).replace(/^./, c => c.toUpperCase()) + '.' });
  } finally { checking = false; }
}
// Runs only after the person chose "Download and install" for a plan that planInstall accepted.
async function installUpdate(plan, identity, say, parent) {
  const dir = mkdtempSync(join(tmpdir(), 'agentsutra-update-'));
  try {
    // The folder is removed on every path (a refusal, an error, "Later") except after a Windows installer was
    // verified and started: that installer runs from this folder after the app quits.
    await withCleanup(dir, async keep => {
      parent?.setProgressBar(2);   // indeterminate until the first progress report
      const { file } = await downloadVerified({ tag: plan.tag, name: plan.name, dir, onProgress: fraction => parent?.setProgressBar(fraction) });
      parent?.setProgressBar(-1);
      const { response } = await say({ buttons: ['Restart and install', 'Later'], defaultId: 0, cancelId: 1,
        message: 'Version ' + plan.version + ' is downloaded and checked.',
        detail: 'The checksum matches the release and the app is ready to install. Running sessions are stopped when AgentSutra restarts.' });
      if (response !== 0) return;
      if (process.platform === 'darwin') {
        const bundle = appBundle(process.execPath);
        await installMac({ zip: file, runningApp: bundle, runningTeam: identity, version: plan.version, current: appVersion() });
        app.relaunch();
      } else {
        await installWindows({ installer: file, running: identity, version: plan.version });
        keep();
      }
      shutdown();
    });
  } catch (error) {
    parent?.setProgressBar(-1);
    await say({ type: 'warning', buttons: ['OK'], message: 'The update was not installed.',
      detail: String(error?.message || error).replace(/^./, c => c.toUpperCase()) + '. Nothing was changed; you can download the release by hand.' });
  }
}
function scheduleQuietCheck() {
  if (updateSettings.checkOnStart && dueForQuietCheck(updateSettings.lastChecked)) setTimeout(() => checkUpdates({ quiet: true }), 8000).unref();
}

function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function newSession() {
  showWindow();
  // A constant script: the page's own router handles the hash.
  win.webContents.executeJavaScript("location.hash = '#/new'").catch(() => {});
}

function createWindow() {
  const saved = loadBounds();
  win = new BrowserWindow({
    ...saved, minWidth: 640, minHeight: 480, show: false, title: 'AgentSutra', backgroundColor: '#0d0f11',
    icon: join(assets, 'icon.png'), autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      // Keep receiving events (and showing notifications) while the window is in the tray.
      backgroundThrottling: false
    }
  });
  if (saved.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('resize', saveSoon);
  win.on('move', saveSoon);
  win.on('close', event => {
    saveBounds();
    if (quitting) return;
    if (counts.working + counts.waiting > 0) {
      event.preventDefault();
      askBeforeClosing();
    } else if (isMac) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });

  const contents = win.webContents;
  contents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  contents.on('will-navigate', (event, url) => {
    if (sameOrigin(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  contents.on('will-redirect', (event, url) => { if (!sameOrigin(url)) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('did-fail-load', (event, code, description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) dialog.showErrorBox('AgentSutra could not load its window', description);
  });
  contents.loadURL(backend.url);
  return win;
}

async function askBeforeClosing() {
  const { working, waiting } = counts;
  const busy = working + waiting;
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Keep running in the tray', 'Quit and stop agents', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true,
    title: 'Agents are still working',
    message: busy === 1 ? 'An agent is still working.' : busy + ' agents are still working.',
    detail: (waiting ? waiting + ' waiting for your approval. ' : '') + 'Keep AgentSutra running in the tray to let them continue, or quit and stop them now.'
  });
  if (response === 0) win?.hide();
  else if (response === 1) shutdown();
}

// ---- tray, badge and counts
function countSessions() {
  let working = 0, waiting = 0;
  for (const meta of backend.hub.sessions()) {
    if (meta.archived) continue;
    if (meta.status === 'waiting') waiting++;
    else if (meta.status === 'running') working++;
  }
  return { working, waiting };
}
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
function summary() {
  const { working, waiting } = counts;
  if (!working && !waiting) return 'No agents working';
  return [working ? plural(working, 'session working', 'sessions working') : '', waiting ? plural(waiting, 'needs approval', 'need approval') : ''].filter(Boolean).join(', ');
}
function refreshStatus() {
  counts = countSessions();
  try { app.setBadgeCount(counts.waiting); } catch { /* not supported here */ }
  if (!tray) return;
  tray.setToolTip('AgentSutra: ' + summary());
  if (isMac) tray.setTitle(counts.waiting ? String(counts.waiting) : '');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: summary(), enabled: false }, { type: 'separator' },
    { label: 'Show AgentSutra', click: showWindow },
    { label: 'New session', click: newSession }, { type: 'separator' },
    { label: 'Quit', click: () => shutdown() }
  ]));
}
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshStatus, 120); };

function createTray() {
  try {
    const image = nativeImage.createFromPath(join(assets, 'tray.png')).resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16 });
    tray = new Tray(image);
    tray.on('click', showWindow);
  } catch { tray = null; }   // no system tray here (some Linux desktops): the window still works
}

function buildMenu() {
  const updateItems = [
    { label: 'Check for Updates…', click: () => checkUpdates({ quiet: false }) },
    { label: 'Check for updates when the app starts', type: 'checkbox', checked: updateSettings.checkOnStart, click: item => {
      updateSettings.checkOnStart = item.checked;
      saveUpdateSettings();
      buildMenu();   // both copies of the item must show the same state
    } }
  ];
  const template = [
    ...(isMac ? [{ label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' }, ...updateItems, { type: 'separator' },
      { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }
    ] }] : []),
    { label: 'File', submenu: [
      { label: 'New session', accelerator: 'CmdOrCtrl+N', click: newSession },
      { type: 'separator' },
      isMac ? { role: 'close' } : { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: shutdown }
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
      { role: 'togglefullscreen' }, { role: 'toggleDevTools' }
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      ...(isMac ? [] : [...updateItems, { type: 'separator' }]),
      { label: 'AgentSutra releases', click: () => openExternal(RELEASES) },
      { label: 'AgentSutra on GitHub', click: () => openExternal('https://github.com/kevinsh25/AgentSutra') }
    ] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function lockDownSession() {
  const trusted = contents => { try { return new URL(contents.getURL()).origin === origin; } catch { return false; } };
  // The page that asks must be this app's own page in the window's main frame. A frame inside it (the Preview of an action's server, which
  // runs a page an agent wrote) is not: the window's address alone would count it as the app. A request that does not say where it
  // comes from is refused. Electron gives `details.requestingUrl` and `details.isMainFrame` to both handlers.
  const own = details => { try { return details?.isMainFrame === true && new URL(details.requestingUrl).origin === origin; } catch { return false; } };
  // Only this app's own page gets notifications and the copy buttons' clipboard writes; everything else is refused.
  const allowed = new Set(['notifications', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(allowed.has(permission) && trusted(contents) && own(details)));
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => allowed.has(permission) && !!contents && trusted(contents) && own(details));
}

async function stopBackend() {
  if (closed) return;
  closed = true;
  clearTimeout(refreshTimer);
  await Promise.race([backend?.close().catch(() => {}), new Promise(done => setTimeout(done, 4500))]);
}

// Every way of quitting ends here: stop agents and flush state, then leave. app.quit() is
// not used because on a signal it can stall, and the process would keep the instance lock.
function shutdown() {
  quitting = true;
  if (exiting) return;
  exiting = true;
  saveBounds();
  try { session.defaultSession.flushStorageData(); } catch { /* nothing to flush */ }
  setTimeout(() => app.exit(0), 5000).unref();   // a stuck backend must not keep us alive
  stopBackend().finally(() => app.exit(0));
}

// The page keeps its settings in localStorage, which belongs to one origin, so the port
// must not change between launches. Reuse the last one unless something else has it.
const portPath = () => join(app.getPath('userData'), 'port.json');
const freePort = port => new Promise(resolve => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});
async function choosePort() {
  try {
    const saved = JSON.parse(readFileSync(portPath(), 'utf8')).port;
    if (Number.isInteger(saved) && saved > 1023 && saved < 65536 && await freePort(saved)) return saved;
  } catch { /* first launch, or an unreadable file */ }
  return 0;
}
function rememberPort(port) {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(portPath(), JSON.stringify({ port }));
  } catch { /* the next launch just picks a new port */ }
}

async function start() {
  await loginShellPath();
  // No spellchecker means no dictionary download from a Google host.
  session.defaultSession.setSpellCheckerEnabled(false);
  session.defaultSession.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/');
  let startServer;
  try {
    ({ startServer } = await import('../core/server.mjs'));
    backend = await startServer({ port: await choosePort(), host: '127.0.0.1', home: process.env.AGENTSUTRA_HOME || undefined, demo: process.env.AGENTSUTRA_DEMO === '1' });
  } catch (error) {
    dialog.showErrorBox('AgentSutra could not start', String(error?.message || error));
    closed = true;
    return app.exit(1);
  }
  rememberPort(backend.port);
  origin = new URL(backend.url).origin;
  backend.hub.subscribe(event => { if (['session', 'session.deleted', 'state'].includes(event.type)) refreshSoon(); });
  lockDownSession();
  loadUpdateSettings();
  buildMenu();
  createTray();
  refreshStatus();
  createWindow();
  scheduleQuietCheck();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (backend) showWindow(); });
  ipcMain.on('agentsutra:show', event => { if (sameOrigin(event.senderFrame?.url || '')) showWindow(); });
  app.on('activate', () => { if (backend) showWindow(); });
  app.on('window-all-closed', () => { if (!isMac && !quitting) shutdown(); });
  app.on('before-quit', event => { if (!exiting) event.preventDefault(); shutdown(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);
  app.whenReady().then(start);
}
