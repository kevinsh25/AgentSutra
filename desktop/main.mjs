// AgentSutra desktop shell. It runs the same server as `node agentsutra.mjs ui`,
// in this process, and shows it in a window. The core stays dependency-free;
// only this folder knows about Electron.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, Tray, app, dialog, ipcMain, nativeImage, screen, session, shell } from 'electron';

const RELEASES = 'https://github.com/kevinsh25/AgentSutra/releases';
const assets = fileURLToPath(new URL('./assets/', import.meta.url));
const isMac = process.platform === 'darwin';

// The smoke test and developers can keep Chromium's own data apart from the real app.
if (process.env.AGENTSUTRA_USER_DATA) app.setPath('userData', process.env.AGENTSUTRA_USER_DATA);
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-background-networking');
app.setAppUserModelId('io.github.kevinsh25.agentsutra');

let win = null, tray = null, backend = null, origin = '';
let quitting = false, closed = false, counts = { working: 0, waiting: 0 }, refreshTimer = null;

// A launcher gives GUI apps a bare PATH, so `claude` and `codex` would not be found.
// Ask the user's login shell for its PATH once. Any failure just keeps the current one.
function loginShellPath(timeout = 4000) {
  if (process.platform === 'win32') return Promise.resolve();
  const shellPath = process.env.SHELL || (isMac ? '/bin/zsh' : '/bin/sh');
  return new Promise(resolve => {
    let out = '', child;
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, timeout);
    try {
      child = spawn(shellPath, ['-l', '-i', '-c', 'echo __AGENTSUTRA_PATH_START__; printenv PATH; echo __AGENTSUTRA_PATH_END__'],
        { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TERM: 'dumb' } });
    } catch { return done(); }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out = (out + chunk).slice(-65536); });
    child.once('error', done);
    child.once('close', () => {
      const found = out.match(/__AGENTSUTRA_PATH_START__\r?\n([^\r\n]*)\r?\n__AGENTSUTRA_PATH_END__/);
      if (found?.[1]) {
        const merged = [...found[1].split(delimiter), ...(process.env.PATH || '').split(delimiter)].filter(Boolean);
        process.env.PATH = [...new Set(merged)].join(delimiter);
      }
      done();
    });
  });
}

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
  else if (response === 1) { quitting = true; app.quit(); }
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
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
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
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'New session', accelerator: 'CmdOrCtrl+N', click: newSession },
      { type: 'separator' },
      isMac ? { role: 'close' } : { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
      { role: 'togglefullscreen' }, { role: 'toggleDevTools' }
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: 'Check for updates', click: () => openExternal(RELEASES) },
      { label: 'AgentSutra on GitHub', click: () => openExternal('https://github.com/kevinsh25/AgentSutra') }
    ] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function lockDownSession() {
  const trusted = contents => { try { return new URL(contents.getURL()).origin === origin; } catch { return false; } };
  // Only this app's own page may use notifications; everything else is refused.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(permission === 'notifications' && trusted(contents)));
  session.defaultSession.setPermissionCheckHandler((contents, permission) => permission === 'notifications' && !!contents && trusted(contents));
}

async function stopBackend() {
  if (closed) return;
  closed = true;
  clearTimeout(refreshTimer);
  await Promise.race([backend?.close().catch(() => {}), new Promise(done => setTimeout(done, 8000))]);
}

async function start() {
  await loginShellPath();
  let startServer;
  try {
    ({ startServer } = await import('../core/server.mjs'));
    backend = await startServer({ port: 0, host: '127.0.0.1', home: process.env.AGENTSUTRA_HOME || undefined, demo: process.env.AGENTSUTRA_DEMO === '1' });
  } catch (error) {
    dialog.showErrorBox('AgentSutra could not start', String(error?.message || error));
    closed = true;
    return app.exit(1);
  }
  origin = new URL(backend.url).origin;
  backend.hub.subscribe(event => { if (['session', 'session.deleted', 'state'].includes(event.type)) refreshSoon(); });
  lockDownSession();
  buildMenu();
  createTray();
  refreshStatus();
  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (backend) showWindow(); });
  ipcMain.on('agentsutra:show', event => { if (sameOrigin(event.senderFrame?.url || '')) showWindow(); });
  app.on('activate', () => { if (backend) showWindow(); });
  app.on('window-all-closed', () => { if (!isMac && !quitting) app.quit(); });
  app.on('before-quit', event => {
    quitting = true;
    if (closed) return;
    // Stop agents and flush state before the process goes away.
    event.preventDefault();
    stopBackend().then(() => app.quit());
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.quit());
  app.whenReady().then(start);
}
