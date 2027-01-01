import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The demo agent pauses between steps so people can watch it; tests do not need that.
process.env.SUTRA_DEMO_FAST = '1';
const { startServer } = await import('../core/server.mjs');

export const demoAgent = fileURLToPath(new URL('../examples/demo-agent.mjs', import.meta.url));
export const launcher = fileURLToPath(new URL('../agentsutra.mjs', import.meta.url));

// Clean-up steps run last-added first, like deferred calls, and folders are removed after everything
// else whatever the order they were made in: the app closes and its agents leave before the folders
// they were using go. Windows refuses to delete a folder a process is in.
const steps = new WeakMap();
export function cleanup(t, step, { folder = false } = {}) {
  if (!steps.has(t)) {
    const lists = { steps: [], folders: [] };
    steps.set(t, lists);
    t.after(async () => {
      let first;
      for (const run of [...lists.steps.reverse(), ...lists.folders.reverse()]) { try { await run(); } catch (error) { first ??= error; } }
      if (first) throw first;
    });
  }
  steps.get(t)[folder ? 'folders' : 'steps'].push(step);
}

// Programs whose working folder is inside `dir` (Linux only: it reads /proc). A folder in use cannot be removed on Windows, so a
// program the app left running there shows up as EBUSY on that system; this shows it by name on any Linux machine.
export function programsIn(dir) {
  if (process.platform !== 'linux') return [];
  const found = [];
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const cwd = readlinkSync('/proc/' + pid + '/cwd');
      if (cwd === dir || cwd.startsWith(dir + '/')) found.push(pid + ' ' + readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ').trim());
    } catch { /* gone, or not ours to read */ }
  }
  return found;
}
async function removeFolder(dir) {
  // The app has closed by now, so nothing may still be running in the folder. A moment is allowed for a program that was just ended.
  let left = programsIn(dir);
  for (let i = 0; left.length && i < 40; i++) { await new Promise(resolve => setTimeout(resolve, 50)); left = programsIn(dir); }
  rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  if (left.length) assert.fail('programs were still running in ' + dir + ' when the test ended: ' + left.join('; '));
}

export function tempDir(t, prefix = 'sutra-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup(t, () => removeFolder(dir), { folder: true });
  return dir;
}

export function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

export function tempRepo(t) {
  const dir = tempDir(t, 'sutra-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  // Keep the repository self-contained so a developer's global Git settings cannot change the outcome.
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');   // Git for Windows rewrites line endings by default
  writeFileSync(join(dir, 'README.md'), '# test\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

// Start the app on a free port with its own data folder, and return a small API client.
export async function startApp(t, options = {}) {
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true, ...options });
  cleanup(t, () => app.close());
  const base = 'http://127.0.0.1:' + app.port;
  const cookie = 'agentsutra_session=' + app.token;
  const raw = (method, path, body, headers = {}) => fetch(base + path, {
    method, headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual'
  });
  const call = async (method, path, body) => {
    // Synchronous Git operations between test calls can outlast the server's idle timeout.
    // Avoid reusing a stale socket. Retrying a failed POST could repeat the operation.
    const response = await raw(method, '/api/' + path, body, { connection: 'close' });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(method + ' ' + path + ' → ' + response.status + ' ' + JSON.stringify(data)), { status: response.status, data });
    return data;
  };
  const until = async (id, predicate, ms = 15000) => {
    const started = Date.now();
    let last;
    while (Date.now() - started < ms) {
      last = await call('GET', 'sessions/' + id);
      if (predicate(last)) return last;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('Timed out waiting on session ' + id + ': ' + JSON.stringify({ session: last?.session, items: last?.items?.map(item => item.type + ':' + (item.status || '')) }));
  };
  const start = async (projectId, prompt, extra = {}) => {
    const { sessions } = await call('POST', 'sessions', { projectId, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true, prompt, ...extra });
    return sessions;
  };
  const pending = view => view.items.find(item => item.type === 'permission' && item.status === 'pending');
  const decide = (id, permission, decision, extra = {}) => call('POST', 'sessions/' + id + '/permissions/' + permission.id, { decision, ...extra });
  return { app, home, base, cookie, raw, call, until, start, pending, decide };
}

export const idle = view => view.session.status === 'idle';
export const waiting = view => view.session.status === 'waiting';
export const texts = view => view.items.filter(item => item.type === 'assistant').map(item => item.text).join('\n');
