import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, win32 } from 'node:path';
import { OUTPUT_LIMIT, hideKeys } from './checks.mjs';
import { savedKeys } from './export.mjs';
import { agentEnv, killGroup } from './proc.mjs';
import { HttpError, isDirectory, newId, now, writeAtomic } from './util.mjs';

export const HISTORY = 20;
const LABELS = { running: 1, exited: 1, failed: 1, stopped: 1, error: 1 };   // the statuses a history entry can have
export const MAX_RUNNING = 4;       // commands running at once, across all sessions
const LINE_LIMIT = 4000;
const STORED_TAIL = 20000;          // characters of output kept for each command in the history
const FLUSH_MS = 120;               // output reaches the browser at most this often
export const COMMAND_LIMIT_MS = 60 * 60 * 1000;   // a command still running after this long is stopped; tests pass a shorter one
const HISTORY_FILE_LIMIT = 4 * 1024 * 1024;       // a history file larger than this is not read: only the app writes it
const REFUSED_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;   // control, bidi and other invisible format characters; a tab is allowed (checked apart)
const OPEN_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*|\](?:[^\u0007\u001b]*\u001b?)|[PX^_][^\u001b]*\u001b?)?$/;   // an escape sequence still waiting for its last byte

// Terminal escape sequences (colours, cursor moves, window titles) are dropped, then everything else
// that is not text. The result is plain text: the browser shows it as text and never as markup.
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[@-Z\\-_])/g;
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;   // keeps \n and \t; bidi controls and zero-width characters can hide or reorder what is shown
export function plain(text) {
  return String(text).replace(ESCAPES, '').replace(/\r\n/g, '\n')
    // a bare carriage return redraws the line (progress bars): keep what was drawn last
    .split('\n').map(line => { const clean = line.replace(/\r+$/, ''); return clean.slice(clean.lastIndexOf('\r') + 1); }).join('\n')
    .replace(UNSAFE, '');
}

// How many characters at the end of the raw output are an escape sequence that has not ended yet (a chunk can end
// inside one). They are held back until the rest arrives; otherwise the cleaner would drop the ESC and show the rest.
function openEscape(raw) {
  const found = OPEN_ESCAPE.exec(raw);
  return found && raw.length - found.index <= 4096 ? raw.length - found.index : 0;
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
// On Windows the program is the absolute path of cmd.exe, never the bare name: Windows looks in the working directory
// first, and that is a folder an agent writes to. NoDefaultCurrentDirectoryInExePath stops cmd.exe itself from running
// a program in the current folder when a line names it without a path.
export function shellFor(line, env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const comspec = env.ComSpec;
    const file = typeof comspec === 'string' && win32.isAbsolute(comspec) ? comspec : win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    return { file, args: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true, env: { NoDefaultCurrentDirectoryInExePath: '1' } };
  }
  let file = '/bin/sh';
  const chosen = env.SHELL;
  if (typeof chosen === 'string' && isAbsolute(chosen)) {
    try { accessSync(chosen, constants.X_OK); if (statSync(chosen).isFile()) file = chosen; } catch { /* not usable: /bin/sh */ }
  }
  // -l: the login profile runs first, which is what gives the command the PATH from the person's own setup.
  return { file, args: ['-lc', line], verbatim: false, env: {} };
}

// Linux only: when this process started, in clock ticks since boot, and which boot. Together with the process id they say
// whether a process is still the one that was recorded. Elsewhere null: the app then never kills a leftover process.
function startOf(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return ticks ? { ticks, boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } : null;
  } catch { return null; }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// Commands a person types into a session's panel, run in the session's folder through their shell.
// Unlike a project check this is a shell line, so it is only ever the text of one JSON string sent by
// the browser: nothing in this module reads a command from a transcript, a diff or anything an agent wrote.
// That includes the history file, which an agent with a shell can write: what it holds is only ever shown.
// The lines offered for recall are kept in memory, per session, for lines run through `start` in this process.
export function createCommands({ store, get, leaving, broadcast, sandbox, env: makeEnv = agentEnv, limitMs = COMMAND_LIMIT_MS }) {   // makeEnv: the environment without the app's own secrets, see cleanEnv in core/proc.mjs
  const runs = new Map();    // session id -> the running command
  const typed = new Map();   // session id -> lines run in this process, oldest first (never read from disk)

  const historyPath = id => join(store.sessionDir(id), 'commands.json');
  const recordPath = id => join(store.sessionDir(id), 'running.json');

  // Whatever is on disk is untrusted text: only known fields are kept, every text goes through the same cleaning as live
  // output, and keys saved since it was written are hidden again.
  function history(id, keys = savedKeys(store)) {
    try {
      if (!existsSync(historyPath(id)) || statSync(historyPath(id)).size > HISTORY_FILE_LIMIT) return [];
      const list = JSON.parse(readFileSync(historyPath(id), 'utf8'));
      if (!Array.isArray(list)) return [];
      const text = (value, limit) => hideKeys(store, plain(value).slice(0, limit), false, keys);
      const number = value => (Number.isFinite(value) ? value : null);
      return list.filter(entry => entry && typeof entry.line === 'string').slice(-HISTORY).map(entry => ({
        id: text(entry.id, 80), line: text(entry.line, LINE_LIMIT),
        status: Object.hasOwn(LABELS, entry.status) ? entry.status : 'failed',
        exitCode: number(entry.exitCode), signal: typeof entry.signal === 'string' ? text(entry.signal, 20) : null,
        startedAt: number(entry.startedAt), finishedAt: number(entry.finishedAt),
        output: typeof entry.output === 'string' ? text(entry.output, STORED_TAIL).slice(-STORED_TAIL) : '', cut: entry.cut === true,
        ...(typeof entry.note === 'string' ? { note: text(entry.note, 300) } : {}),
        ...(typeof entry.image === 'string' ? { image: text(entry.image, 200) } : {})
      }));
    } catch { return []; }
  }
  function append(id, entry) {
    try { writeAtomic(historyPath(id), JSON.stringify([...history(id), entry].slice(-HISTORY)), 0o600); } catch { /* the session folder was removed meanwhile */ }
  }

  // A command can outlive the app if the app is killed. The running command's process id and start are written to the
  // session folder, and read back at the next start. A leftover process is ended only when it is certainly the same
  // one (Linux: same boot and same start time for that id); in every case the history says what happened.
  function recover() {
    let metas = [];
    try { metas = store.listSessions(); } catch { return; }
    for (const meta of metas) {
      let record;
      try {
        if (!existsSync(recordPath(meta.id))) continue;
        record = JSON.parse(readFileSync(recordPath(meta.id), 'utf8'));
        rmSync(recordPath(meta.id), { force: true });
      } catch { try { rmSync(recordPath(meta.id), { force: true }); } catch { /* nothing more to do */ } continue; }
      if (!record || typeof record !== 'object') continue;
      let note = 'stopped: the app closed while this was running';
      const pid = record.pid;
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && alive(pid)) {
        const found = startOf(pid);
        if (found && record.startTicks && found.ticks === record.startTicks && found.boot === record.boot) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* it leads no group of its own */ }
          try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ }
          note += '; the program it started was still running and has been ended';
        } else {
          note += '; a program with its process id is still running, but it could not be confirmed to be this command, so it was not ended';
        }
      }
      append(meta.id, {
        id: typeof record.runId === 'string' ? record.runId : newId('c_'), line: typeof record.line === 'string' ? record.line : '',
        status: 'stopped', exitCode: null, signal: null, startedAt: Number.isFinite(record.startedAt) ? record.startedAt : now(), finishedAt: now(), output: '', cut: false, note
      });
    }
  }
  recover();

  function start(id, command) {
    const session = get(id);
    const { meta } = session;
    if (typeof command !== 'string') throw new HttpError(400, 'Send the command as text.');
    const line = command.trim();
    if (!line) throw new HttpError(400, 'Type a command first.');
    if (line.length > LINE_LIMIT) throw new HttpError(400, 'A command can be at most ' + LINE_LIMIT + ' characters.');
    if (REFUSED_CHARS.test(line.replaceAll('\t', ''))) throw new HttpError(400, 'A command must be one line of plain text: no line breaks, control characters, or invisible text-direction and formatting characters.');
    leaving(session);
    if (meta.closed || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so there is nowhere to run a command.');
    if (runs.has(id)) throw new HttpError(409, 'A command is already running in this session. Wait for it to finish, or stop it.');
    if (runs.size >= MAX_RUNNING) throw new HttpError(409, MAX_RUNNING + ' commands are already running. Wait for one to finish, or stop one.');

    const boxed = sandbox?.configFor(meta) || null;   // the project's sandbox: the command runs in a container, see core/sandbox.mjs
    const run = { id: newId('c_'), line, status: 'running', exitCode: null, signal: null, startedAt: now(), finishedAt: null, ...(boxed ? { image: boxed.image } : {}) };
    let buffer = '', cut = false, timer = null, drain = null, killTimer = null, limitTimer = null, child = null;
    let finished = false, stopRequested = false, timedOut = false;
    let keys = savedKeys(store);   // read when the command starts and again when it ends, not on every update
    let release;
    const gone = new Promise(resolve => { release = resolve; });
    const add = text => {
      buffer += text;
      if (buffer.length > 2 * OUTPUT_LIMIT) { buffer = buffer.slice(-2 * OUTPUT_LIMIT); cut = true; }
      timer ??= setTimeout(emit, FLUSH_MS);
    };
    // Whole keys are replaced. While the command runs, an escape sequence that is not finished and the end of the text
    // that could be the start of a key are held back, so a key that arrives in pieces is never shown in part.
    const snapshot = () => {
      let text = plain(finished ? buffer : buffer.slice(0, buffer.length - openEscape(buffer)));
      if (!finished) text = text.slice(0, text.length - keyStart(text, keys));
      const output = hideKeys(store, text, cut, keys);
      return { ...run, line: hideKeys(store, line, false, keys), output, cut: cut || output.length >= OUTPUT_LIMIT };
    };
    function emit() {
      timer = null;
      if (!session.gone) broadcast({ type: 'command', sessionId: id, run: snapshot() });
    }
    function halt() {
      if (finished) return gone;
      stopRequested = true;
      if (child?.stop) return child.stop().then(() => gone);   // a container is ended by name, not only its client
      killGroup(child);
      if (process.platform !== 'win32' && child && !killTimer) { killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), 1500); killTimer.unref?.(); }
      return gone;
    }
    function finish(status, exitCode, signal = null) {
      if (finished) return;
      finished = true;
      for (const handle of [timer, drain, killTimer, limitTimer]) clearTimeout(handle);
      timer = null;
      if (child && !child.stop && process.platform !== 'win32') killGroup(child, 'SIGKILL');   // nothing it started may stay in the folder
      try { rmSync(recordPath(id), { force: true }); } catch { /* the session folder was removed meanwhile */ }
      runs.delete(id);
      Object.assign(run, { status: stopRequested && status !== 'error' ? 'stopped' : status, exitCode, signal: signal || null, finishedAt: now(), ...(timedOut ? { note: 'stopped: time limit' } : {}) });
      if (session.gone) { typed.delete(id); return release(); }   // deleted meanwhile: write nothing for it
      try { keys = savedKeys(store); } catch { /* keep the keys read at the start */ }
      const final = snapshot();
      append(id, { ...final, output: final.output.slice(-STORED_TAIL) });
      try { broadcast({ type: 'command', sessionId: id, run: final }); } finally { release(); }
    }

    runs.set(id, { ...run, gone, stop: halt, snapshot });
    const shell = shellFor(line, process.env);
    const env = makeEnv({ NO_COLOR: '1', TERM: 'dumb', ...shell.env });
    if (boxed) {
      // Only the container runs it. If the sandbox cannot start, the command is refused and nothing runs here.
      child = sandbox.launch(meta, { shell: line });
      typed.set(id, [...(typed.get(id) || []).filter(entry => entry !== line), line].slice(-HISTORY));
      limitTimer = setTimeout(() => { timedOut = true; halt(); }, limitMs);
      limitTimer.unref?.();
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      child.once('error', error => { add(error.message + '\n'); finish('error', null); });
      child.once('close', (code, signal) => {
        if (code === 125 && !stopRequested) add('\n[docker and podman use exit code 125 when they could not start the container. Nothing ran on this computer.]\n');
        finish(code === 0 ? 'exited' : 'failed', code, signal);
      });
      broadcast({ type: 'command', sessionId: id, run: snapshot() });
      return snapshot();
    }
    try {
      child = spawn(shell.file, shell.args, { cwd: meta.cwd, env, windowsHide: true, windowsVerbatimArguments: shell.verbatim, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (error) {
      add('Could not start the shell: ' + error.message + '\n');
      finish('error', null);
      return snapshot();
    }
    if (child.pid) {
      const began = startOf(child.pid);
      try { writeAtomic(recordPath(id), JSON.stringify({ runId: run.id, pid: child.pid, line: hideKeys(store, line, false, keys), startedAt: run.startedAt, startTicks: began?.ticks ?? null, boot: began?.boot ?? null }), 0o600); } catch { /* the session folder was removed meanwhile */ }
    }
    typed.set(id, [...(typed.get(id) || []).filter(entry => entry !== line), line].slice(-HISTORY));
    limitTimer = setTimeout(() => { timedOut = true; halt(); }, limitMs);
    limitTimer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', error => { add('Could not start the shell: ' + error.message + '\n'); finish('error', null); });
    // A grandchild can keep the pipes open after the shell has ended; do not wait for it forever.
    child.once('exit', () => { drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(child.exitCode === 0 ? 'exited' : 'failed', child.exitCode, child.signalCode); }, 2000); drain.unref?.(); });
    child.once('close', (code, signal) => finish(code === 0 ? 'exited' : 'failed', code, signal));
    broadcast({ type: 'command', sessionId: id, run: snapshot() });
    return snapshot();
  }

  return {
    running: session => runs.has(session.meta.id),
    start,
    // Settles once the command and what it started have gone. Until then Windows will not let its folder be removed.
    stop: session => runs.get(session.meta.id)?.stop() ?? Promise.resolve(),
    stopAll: () => Promise.all([...runs.values()].map(run => run.stop())),
    // `recall` is what the panel may put back into the box: lines run through `start` in this process, never anything from disk.
    state(id, { runningOnly = false } = {}) {
      get(id);
      const running = runs.get(id)?.snapshot() ?? null;
      if (runningOnly) return { running };
      const keys = savedKeys(store);
      return { running, history: history(id, keys), recall: (typed.get(id) || []).map(line => hideKeys(store, line, false, keys)) };
    }
  };
}
