import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { OUTPUT_LIMIT, hideKeys } from './checks.mjs';
import { savedKeys } from './export.mjs';
import { agentEnv, killGroup } from './proc.mjs';
import { HttpError, isDirectory, newId, now, writeAtomic } from './util.mjs';

export const HISTORY = 20;
export const MAX_RUNNING = 4;       // commands running at once, across all sessions
const LINE_LIMIT = 4000;
const STORED_TAIL = 20000;          // characters of output kept for each command in the history
const FLUSH_MS = 120;               // output reaches the browser at most this often

// Terminal escape sequences (colours, cursor moves, window titles) are dropped, then everything else
// that is not text. The result is plain text: the browser shows it as text and never as markup.
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[@-Z\\-_])/g;
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;   // keeps \n and \t; bidi controls can reorder what is shown
export function plain(text) {
  return String(text).replace(ESCAPES, '').replace(/\r\n/g, '\n')
    // a bare carriage return redraws the line (progress bars): keep what was drawn last
    .split('\n').map(line => { const clean = line.replace(/\r+$/, ''); return clean.slice(clean.lastIndexOf('\r') + 1); }).join('\n')
    .replace(UNSAFE, '');
}

// How many characters at the end of `text` could be the start of a saved key. They are held back
// while a command runs, so a key that arrives in two pieces is never shown in part.
function keyStart(text, keys) {
  let held = 0;
  for (const key of keys) {
    if (typeof key !== 'string' || key.length < 4) continue;
    for (const form of new Set([key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)])) {
      for (let size = Math.min(form.length - 1, text.length); size > held; size--) if (text.endsWith(form.slice(0, size))) { held = size; break; }
    }
  }
  return held;
}

// The person's own shell: $SHELL when it is an absolute path to an executable file, else /bin/sh; cmd.exe on Windows.
export function shellFor(line, env = process.env) {
  if (process.platform === 'win32') return { file: 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true };
  let file = '/bin/sh';
  const chosen = env.SHELL;
  if (typeof chosen === 'string' && isAbsolute(chosen)) {
    try { accessSync(chosen, constants.X_OK); if (statSync(chosen).isFile()) file = chosen; } catch { /* not usable: /bin/sh */ }
  }
  return { file, args: ['-lc', line], verbatim: false };
}

// Commands a person types into a session's panel, run in the session's folder through their shell.
// Unlike a project check this is a shell line, so it is only ever the text of one JSON string sent by
// the browser: nothing in this module reads a command from a transcript, a diff or anything an agent wrote.
export function createCommands({ store, get, leaving, broadcast }) {
  const runs = new Map();   // session id -> the running command

  const historyPath = id => join(store.sessionDir(id), 'commands.json');
  function history(id) {
    try {
      if (!existsSync(historyPath(id))) return [];
      const list = JSON.parse(readFileSync(historyPath(id), 'utf8'));
      return Array.isArray(list) ? list.filter(entry => entry && typeof entry.line === 'string').slice(-HISTORY) : [];
    } catch { return []; }
  }

  function start(id, command) {
    const session = get(id);
    const { meta } = session;
    if (typeof command !== 'string') throw new HttpError(400, 'Send the command as text.');
    const line = command.trim();
    if (!line) throw new HttpError(400, 'Type a command first.');
    if (line.length > LINE_LIMIT || line.includes('\0')) throw new HttpError(400, 'A command can be at most ' + LINE_LIMIT + ' characters, with no null characters.');
    leaving(session);
    if (meta.closed || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so there is nowhere to run a command.');
    if (runs.has(id)) throw new HttpError(409, 'A command is already running in this session. Wait for it to finish, or stop it.');
    if (runs.size >= MAX_RUNNING) throw new HttpError(409, MAX_RUNNING + ' commands are already running. Wait for one to finish, or stop one.');

    const run = { id: newId('c_'), line, status: 'running', exitCode: null, startedAt: now(), finishedAt: null };
    let buffer = '', cut = false, timer = null, drain = null, killTimer = null, child = null, finished = false, stopRequested = false;
    let release;
    const gone = new Promise(resolve => { release = resolve; });
    const add = text => {
      buffer += text;
      if (buffer.length > 2 * OUTPUT_LIMIT) { buffer = buffer.slice(-2 * OUTPUT_LIMIT); cut = true; }
      timer ??= setTimeout(emit, FLUSH_MS);
    };
    // Whole keys are replaced; the end of the text is held back if it could be the start of one.
    const snapshot = () => {
      let text = plain(buffer);
      if (!finished) text = text.slice(0, text.length - keyStart(text, savedKeys(store)));
      const output = hideKeys(store, text, cut);
      return { ...run, line: hideKeys(store, line), output, cut: cut || output.length >= OUTPUT_LIMIT };
    };
    function emit() {
      timer = null;
      if (!session.gone) broadcast({ type: 'command', sessionId: id, run: snapshot() });
    }
    function halt() {
      if (finished) return gone;
      stopRequested = true;
      killGroup(child);
      if (process.platform !== 'win32' && child && !killTimer) { killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), 1500); killTimer.unref?.(); }
      return gone;
    }
    function finish(status, exitCode) {
      if (finished) return;
      finished = true;
      for (const handle of [timer, drain, killTimer]) clearTimeout(handle);
      timer = null;
      if (child && process.platform !== 'win32') killGroup(child, 'SIGKILL');   // nothing it started may stay in the folder
      runs.delete(id);
      Object.assign(run, { status: stopRequested && status !== 'error' ? 'stopped' : status, exitCode, finishedAt: now() });
      if (session.gone) return release();   // deleted meanwhile: write nothing for it
      const final = snapshot();
      try {
        writeAtomic(historyPath(id), JSON.stringify([...history(id), { ...final, output: final.output.slice(-STORED_TAIL) }].slice(-HISTORY)), 0o600);
      } catch { /* the session folder was removed meanwhile */ }
      try { broadcast({ type: 'command', sessionId: id, run: final }); } finally { release(); }
    }

    runs.set(id, { ...run, gone, stop: halt, snapshot });
    const env = agentEnv({ NO_COLOR: '1', TERM: 'dumb' });
    const shell = shellFor(line, env);
    try {
      child = spawn(shell.file, shell.args, { cwd: meta.cwd, env, windowsHide: true, windowsVerbatimArguments: shell.verbatim, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (error) {
      add('Could not start the shell: ' + error.message + '\n');
      finish('error', null);
      return run;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', error => { add('Could not start the shell: ' + error.message + '\n'); finish('error', null); });
    // A grandchild can keep the pipes open after the shell has ended; do not wait for it forever.
    child.once('exit', () => { drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(child.exitCode === 0 ? 'exited' : 'failed', child.exitCode); }, 2000); drain.unref?.(); });
    child.once('close', code => finish(code === 0 ? 'exited' : 'failed', code));
    broadcast({ type: 'command', sessionId: id, run: snapshot() });
    return run;
  }

  return {
    running: session => runs.has(session.meta.id),
    start,
    // Settles once the command and what it started have gone. Until then Windows will not let its folder be removed.
    stop: session => runs.get(session.meta.id)?.stop() ?? Promise.resolve(),
    stopAll: () => Promise.all([...runs.values()].map(run => run.stop())),
    state(id) {
      get(id);
      return { running: runs.get(id)?.snapshot() ?? null, history: history(id) };
    }
  };
}
