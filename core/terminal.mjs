import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shellFor } from './commands.mjs';
import { savedKeys } from './export.mjs';
import { safePath } from './service.mjs';
import { agentEnv, killGroup, run } from './proc.mjs';
import { HttpError, isDirectory, newId, now, which } from './util.mjs';

// Interactive terminals for the person, one per panel they open in a session. A terminal is a pseudo-terminal that
// runs their login shell in the session's folder. Node cannot open one without a native module and this project has
// none, so a small program does it: core/pty-helper.py (Python's standard library), or the `script` tool when there is
// no Python. With neither, and on Windows, there is no terminal and the panel says so.
//
// Only the person types into a terminal: the one way in is `write`, called from the route that takes a JSON body from
// the browser. Nothing a terminal prints is written to a transcript, an export or a log, or sent to a paired device.
export const MAX_PER_SESSION = 2;
export const MAX_TOTAL = 8;
export const BUFFER_BYTES = 256 * 1024;   // the end of the output that a reconnect gets again
export const INPUT_LIMIT = 64 * 1024;     // bytes in one request
export const IDLE_KEEP_MS = 60 * 1000;    // an ended terminal stays listed this long, so a reconnect can still read its end
const HELPER = fileURLToPath(new URL('./pty-helper.py', import.meta.url));
const FRAME = 48 * 1024;                  // bytes of output in one stream frame
const SCRIPT_SIZE = { rows: 30, cols: 100 };   // `script` cannot be resized after it starts

const quote = text => "'" + String(text).replaceAll("'", "'\\''") + "'";
const clampSize = (value, max, fallback) => Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback;

// What the shell is given: the person's own environment, with what AgentSutra uses for itself taken out. That is
// anything named for AgentSutra's model key, the launch token if it is ever in the environment, and any variable
// that holds a key saved in the app. TERM says what the browser's terminal understands.
const OWN = /^(AGENTSUTRA_(MODEL_KEY|TOKEN|LAUNCH\w*|KEY\w*)|SUTRA_(KEY|TOKEN)\w*)$/;
export function terminalEnv(secrets = []) {
  const env = agentEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor' });
  for (const key of ['LINES', 'COLUMNS', 'NO_COLOR']) delete env[key];
  const hide = secrets.filter(value => typeof value === 'string' && value.length >= 4);
  for (const [key, value] of Object.entries(env)) {
    if (OWN.test(key) || hide.some(secret => String(value).includes(secret))) delete env[key];
  }
  return env;
}

// The tools are looked up in the person's PATH without its relative and empty entries (the same filter the service
// files use), and are started by the absolute path found. The terminal's working folder is the session's folder, which an
// agent writes to: a `.` in PATH must not make `python3`, `script` or `stty` a program that sits in that folder.
const SAFE_FALLBACK = '/usr/bin:/bin';
const toolsPath = (env = process.env) => safePath(env.PATH || env.Path || '');
const find = (name, env = process.env) => which(name, { ...env, PATH: toolsPath(env) });

// The line `script` runs under `sh -c`. It sets the size, and it starts a small watchdog that ends the shell when the
// app (parent) is gone, so that the shell is not left running if the app is killed with a signal it cannot catch.
// The watchdog uses its own absolute PATH, and the shell the person gets is started with the person's own.
export function scriptLine({ rows, cols, shell, stty, parent, path = toolsPath() || SAFE_FALLBACK }) {
  const watch = '( PATH=' + quote(path || SAFE_FALLBACK) + '; export PATH; me=$$; '
    + 'while kill -0 ' + Number(parent) + ' 2>/dev/null && kill -0 "$me" 2>/dev/null; do sleep 1; done; '
    + 'if kill -0 "$me" 2>/dev/null; then kill -HUP "$me"; sleep 2; kill -KILL "$me" 2>/dev/null; fi ) </dev/null >/dev/null 2>&1 &';
  return quote(stty) + ' rows ' + rows + ' cols ' + cols + '; ' + watch + ' exec ' + quote(shell) + ' -l';
}

// Which way a terminal can be made on this computer. Looked at once, when the first one is asked for.
let detection;
export function detectTerminal() {
  detection ??= (async () => {
    if (process.platform === 'win32') return { mode: 'none', note: 'A terminal needs a pseudo-terminal, which this build does not open on Windows. Use the Commands panel.' };
    let python = find('python3');
    // On a Mac without the command line tools, /usr/bin/python3 is a stub that opens Apple's install dialog when it is run.
    // `xcode-select -p` says whether the tools are there. Not tested here: no Mac was available.
    if (python === '/usr/bin/python3' && process.platform === 'darwin') {
      const tools = await run('/usr/bin/xcode-select', ['-p'], { timeout: 5000 });
      if (tools.code !== 0) python = null;
    }
    if (python) {
      // -I: Python ignores PYTHON* variables and never looks in the current folder, which an agent writes to.
      const found = await run(python, ['-I', '-c', 'import pty, os, select, fcntl, termios, signal, struct'], { timeout: 5000 });
      if (found.code === 0) return { mode: 'python', program: python, note: 'Using python3 for the pseudo-terminal.' };
    }
    const script = find('script'), stty = find('stty');
    if (script && stty) {
      const version = await run(script, ['--version'], { timeout: 5000 });
      const linux = /util-linux/i.test(version.stdout + version.stderr);
      return { mode: 'script', program: script, stty, flavor: linux ? 'util-linux' : 'bsd', note: 'Using the script tool: the terminal has a fixed size of ' + SCRIPT_SIZE.cols + ' by ' + SCRIPT_SIZE.rows + '. Install python3 for a terminal that follows the panel.' };
    }
    return { mode: 'none', note: 'A terminal needs python3, or the script and stty tools, and they were not found. Use the Commands panel.' };
  })();
  return detection;
}
export const forgetDetection = () => { detection = undefined; };   // for tests

export function createTerminals({ store, get, leaving }) {
  const terminals = new Map();   // id -> terminal
  const extraSecrets = new Set();

  const view = term => ({ id: term.id, status: term.status, code: term.code, startedAt: term.startedAt, rows: term.rows, cols: term.cols, resizable: term.mode === 'python' });
  const forSession = sessionId => [...terminals.values()].filter(term => term.sessionId === sessionId);
  const running = sessionId => forSession(sessionId).filter(term => term.status === 'running');

  function find(sessionId, id) {
    get(sessionId);
    const term = terminals.get(id);
    if (!term || term.sessionId !== sessionId) throw new HttpError(404, 'That terminal no longer exists. Open a new one.');
    return term;
  }

  function keep(term, chunk) {
    term.chunks.push(chunk);
    term.kept += chunk.length;
    term.total += chunk.length;
    while (term.kept > BUFFER_BYTES) {
      const over = term.kept - BUFFER_BYTES, first = term.chunks[0];
      if (first.length <= over) { term.chunks.shift(); term.kept -= first.length; }
      else { term.chunks[0] = first.subarray(over); term.kept -= over; }
    }
  }
  const send = (response, text) => { try { response.write(text); } catch { /* the browser went away */ } };
  const dataFrame = (offset, bytes) => 'id: ' + offset + '\ndata: ' + bytes.toString('base64') + '\n\n';
  const endFrame = term => 'event: end\ndata: ' + JSON.stringify({ code: term.code }) + '\n\n';

  function finish(term, code, signal) {
    if (term.status !== 'running') return;
    term.status = 'ended';
    term.code = Number.isInteger(code) ? code : signal ? 128 : null;
    killGroup(term.child, 'SIGKILL');   // nothing it started stays behind in the folder
    clearTimeout(term.killTimer);
    for (const response of term.subs) { send(response, endFrame(term)); try { response.end(); } catch { /* closed */ } }
    term.subs.clear();
    term.cleanup = setTimeout(() => terminals.delete(term.id), IDLE_KEEP_MS);
    term.cleanup.unref?.();
    term.release();
  }

  async function start(sessionId, { rows, cols } = {}) {
    const session = get(sessionId);
    const { meta } = session;
    const found = await detectTerminal();
    if (found.mode === 'none') throw new HttpError(409, found.note);
    leaving?.(session);
    if (meta.closed || session.removing || session.gone || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so there is nowhere to open a terminal.');
    if (running(sessionId).length >= MAX_PER_SESSION) throw new HttpError(409, 'This session already has ' + MAX_PER_SESSION + ' terminals open. Close one first.');
    if ([...terminals.values()].filter(term => term.status === 'running').length >= MAX_TOTAL) throw new HttpError(409, MAX_TOTAL + ' terminals are open across all sessions. Close one first.');
    rows = clampSize(rows, 200, 24); cols = clampSize(cols, 500, 80);
    const shell = shellFor('', process.env).file;
    const env = terminalEnv([...savedKeys(store), ...extraSecrets]);
    let program, args;
    if (found.mode === 'python') {
      program = found.program;
      args = ['-I', HELPER, String(rows), String(cols), shell];
    } else {
      rows = SCRIPT_SIZE.rows; cols = SCRIPT_SIZE.cols;
      const line = scriptLine({ rows, cols, shell, stty: found.stty, parent: process.pid });
      program = found.program;
      // util-linux runs the command with the person's $SHELL, which may not be a POSIX shell (fish), so it is handed over
      // in a variable and run by /bin/sh. The BSD form names the shell itself.
      if (found.flavor === 'util-linux') { env.AGENTSUTRA_TERMINAL_LINE = 'unset AGENTSUTRA_TERMINAL_LINE; ' + line; args = ['-qefc', 'exec /bin/sh -c "$AGENTSUTRA_TERMINAL_LINE"', '/dev/null']; }
      else args = ['-q', '/dev/null', '/bin/sh', '-c', line];
    }
    let child;
    // Not spawnProgram: the helper needs descriptor 3 left open for window size changes, and spawnProgram uses it for a key.
    try { child = spawn(program, args, { cwd: meta.cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true }); }
    catch (error) { throw new HttpError(500, 'Could not start the terminal: ' + error.message); }
    const term = { id: newId('t_'), sessionId, mode: found.mode, child, status: 'running', code: null, startedAt: now(), rows, cols,
      chunks: [], kept: 0, total: 0, subs: new Set(), killTimer: null, cleanup: null, release: null };
    term.gone = new Promise(resolve => { term.release = resolve; });
    terminals.set(term.id, term);
    child.stdout.on('data', chunk => {
      const offset = term.total + chunk.length;
      keep(term, chunk);
      for (const response of term.subs) send(response, dataFrame(offset, chunk));
    });
    child.stderr.on('data', chunk => { const text = Buffer.from('\r\n' + chunk.toString('utf8').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '') + '\r\n'); const offset = term.total + text.length; keep(term, text); for (const response of term.subs) send(response, dataFrame(offset, text)); });
    for (const pipe of [child.stdin, child.stdio[3]]) pipe?.on('error', () => {});
    child.once('error', error => { const text = Buffer.from('\r\nCould not start the terminal: ' + error.message + '\r\n'); keep(term, text); finish(term, 127); });
    child.once('close', (code, signal) => finish(term, code, signal));
    return view(term);
  }

  // Stream the output as Server-Sent Events: each frame is base64 bytes with the offset after them as its id, so a
  // browser that reconnects (it sends Last-Event-ID) is given only what it has not seen. If that is no longer in the
  // buffer, `reset` tells it to clear the screen first and the whole buffer follows.
  function stream(sessionId, id, request, response) {
    const term = find(sessionId, id);
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const last = Number(request.headers['last-event-id']);
    const base = term.total - term.kept;
    let from = base;
    send(response, 'retry: 1000\n\n');
    if (Number.isInteger(last) && last >= 0 && request.headers['last-event-id'] !== undefined) {
      if (last >= base && last <= term.total) from = last;
      else send(response, 'event: reset\ndata: {}\n\n');
    }
    const all = Buffer.concat(term.chunks);
    const replay = all.subarray(from - base);
    for (let at = 0; at < replay.length; at += FRAME) {
      const piece = replay.subarray(at, at + FRAME);
      send(response, dataFrame(from + at + piece.length, piece));
    }
    if (term.status !== 'running') { send(response, endFrame(term)); return response.end(); }
    term.subs.add(response);
    const beat = setInterval(() => send(response, ': keep-alive\n\n'), 20000);
    beat.unref?.();
    request.on('close', () => { clearInterval(beat); term.subs.delete(response); });
  }

  function write(sessionId, id, bytes) {
    const term = find(sessionId, id);
    leaving?.(get(sessionId));   // refused while the session is being removed or its files restored
    if (term.status !== 'running') throw new HttpError(409, 'That terminal has ended. Open a new one.');
    if (bytes.length > INPUT_LIMIT) throw new HttpError(413, 'Too much input at once. Paste less than ' + INPUT_LIMIT / 1024 + ' KB.');
    if (!term.child.stdin.writable) throw new HttpError(409, 'That terminal has ended. Open a new one.');
    term.child.stdin.write(bytes);
  }

  function resize(sessionId, id, rows, cols) {
    const term = find(sessionId, id);
    if (term.status !== 'running') throw new HttpError(409, 'That terminal has ended. Open a new one.');
    if (term.mode !== 'python') throw new HttpError(409, 'This terminal has a fixed size, because it uses the script tool. Install python3 to resize it.');
    if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || rows > 200 || cols > 500) throw new HttpError(400, 'Send whole numbers: rows 1 to 200 and columns 1 to 500.');
    term.rows = rows; term.cols = cols;
    term.child.stdio[3].write('R ' + rows + ' ' + cols + '\n');
  }

  // Ends the terminal and what it started. Settles once its programs have gone; until then Windows would not let
  // the folder be removed, and a test could not check that nothing is left.
  function halt(term) {
    if (term.status !== 'running') return term.gone;
    killGroup(term.child, 'SIGTERM');   // the helper hangs the shell up and kills what is left
    term.killTimer ??= setTimeout(() => killGroup(term.child, 'SIGKILL'), 2500);
    term.killTimer.unref?.();
    return term.gone;
  }
  function close(sessionId, id) {
    const term = find(sessionId, id);
    const done = halt(term);
    return done.then(() => { clearTimeout(term.cleanup); terminals.delete(term.id); });
  }
  const stopSession = sessionId => Promise.all(forSession(sessionId).map(term => halt(term).then(() => { clearTimeout(term.cleanup); terminals.delete(term.id); })));

  return {
    hasRunning: sessionId => running(sessionId).length > 0,
    start, stream, write, resize, close, stopSession,
    running: sessionId => running(sessionId).length > 0,
    stopAll: () => Promise.all([...terminals.keys()].map(id => { const term = terminals.get(id); return term && halt(term); })),
    addSecret: value => { if (typeof value === 'string' && value.length >= 4) extraSecrets.add(value); },
    async state(sessionId) {
      get(sessionId);
      const found = await detectTerminal();
      return { mode: found.mode, note: found.note, max: MAX_PER_SESSION, terminals: forSession(sessionId).map(view) };
    },
    // For tests: the process ids a terminal uses.
    pids: sessionId => forSession(sessionId).map(term => term.child.pid)
  };
}
