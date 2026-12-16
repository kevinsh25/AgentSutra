import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { agentEnv, killGroup, spawnProgram } from './proc.mjs';
import { savedKeys } from './export.mjs';
import { redact } from './secrets.mjs';
import { HttpError, now, record, which, writeAtomic } from './util.mjs';

export const OUTPUT_LIMIT = 48000;
const BARE = /^[A-Za-z0-9._+@-]{1,200}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SHELLISH = /["%<>|&^!]/;   // never run through a shell, but a .cmd file on Windows is, so refuse what cmd reads specially

// A project's check is one program with fixed arguments. It is checked here and nowhere is it
// built from text an agent wrote: only the person, through the API, can set it.
export function parseCheck(value) {
  if (value === null) return null;
  const bad = message => new HttpError(400, message);
  if (!record(value)) throw bad('The check must be an object with a command, or null to remove it.');
  for (const key of Object.keys(value)) if (!['command', 'args', 'auto', 'timeoutSeconds'].includes(key)) throw bad('Unknown check setting "' + key.slice(0, 40) + '".');
  const { command, args = [], auto = false, timeoutSeconds = 900 } = value;
  if (typeof command !== 'string' || !command) throw bad('Enter the program to run, for example npm or node.');
  if (command.length > 500 || CONTROL.test(command) || SHELLISH.test(command)) throw bad('The program must be a plain name or a full path, with no shell characters.');
  if (!(BARE.test(command) || isAbsolute(command)) || command !== command.trim()) throw bad('The program must be a plain name such as npm, or a full path. Put the arguments in the arguments list.');
  if (!Array.isArray(args) || args.length > 32) throw bad('Arguments must be a list of at most 32 items.');
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > 500 || arg.includes('\0')) throw bad('Each argument must be text of at most 500 characters.');
  }
  if (typeof auto !== 'boolean') throw bad('"Run automatically" must be on or off.');
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 7200) throw bad('The time limit must be a whole number of seconds from 1 to 7200.');
  return { command, args: [...args], auto, timeoutSeconds };
}

// Saved keys and the variables the model settings read keys from: none of them belongs in a stored log.
// `cut` says the start of the text was dropped, which can leave the tail of a key there that no longer
// matches the whole key. Drop as much as the longest key from the start in that case.
export function hideKeys(store, text, cut = false, keys = savedKeys(store)) {
  const longest = keys.reduce((max, key) => Math.max(max, String(key).length), 0);
  const clean = redact(text, ...keys);   // whole keys first, then the possible fragment at the start
  return (cut ? clean.slice(longest) : clean).slice(-OUTPUT_LIMIT);
}

// Runs a project's check in a session folder and keeps the result in the session's meta and data folder.
export function createChecks({ store, touch, sandbox }) {
  const runs = new Map();   // session id -> { child, stop, gone }

  const outputPath = id => join(store.sessionDir(id), 'check.log');

  const hidden = (text, cut = false) => hideKeys(store, text, cut);

  // `digest` identifies the changes the check is run against, so a later reader can tell whether they are still the same.
  function start(session, check, digest) {
    const { meta } = session;
    if (runs.has(meta.id)) throw new HttpError(409, 'The check is already running.');
    let buffer = '', cut = false;
    let stopRequested = false, timedOut = false, finished = false;
    let release;
    const gone = new Promise(resolve => { release = resolve; });
    const run = { gone, output: () => hidden(buffer, cut), stop() { stopRequested = true; return halt(); } };
    runs.set(meta.id, run);
    const startedAt = now();
    try { rmSync(outputPath(meta.id), { force: true }); } catch { /* the earlier output stays until this run ends */ }
    const boxed = sandbox?.configFor(meta) || null;   // the project's sandbox: the check runs in a container, see core/sandbox.mjs
    const image = boxed ? { image: boxed.image } : {};
    touch(session, { check: { status: 'running', exitCode: null, startedAt, finishedAt: null, digest, ...image } });

    let child = null, killTimer = null, drainTimer = null, limit = null;
    const add = text => {
      buffer += text;
      if (buffer.length > 2 * OUTPUT_LIMIT) { buffer = buffer.slice(-2 * OUTPUT_LIMIT); cut = true; }
    };
    function halt() {
      if (finished) return gone;
      if (child?.stop) { child.stop(); return gone; }   // a container is ended by name, not only its client
      killGroup(child);
      if (process.platform !== 'win32' && child && !killTimer) {
        killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), 1500);
        killTimer.unref?.();
      }
      return gone;
    }
    function finish(status, exitCode) {
      if (finished) return;
      finished = true;
      for (const timer of [limit, killTimer, drainTimer]) clearTimeout(timer);
      // A test server or a watcher the program started must not stay behind in the session's folder.
      if (child && !child.stop && process.platform !== 'win32') killGroup(child, 'SIGKILL');
      runs.delete(meta.id);
      if (session.gone) return release();   // the session was deleted meanwhile: write nothing for it
      try {
        writeAtomic(outputPath(meta.id), hidden(buffer, cut), 0o600);
        try { chmodSync(outputPath(meta.id), 0o600); } catch { /* not supported here */ }
      } catch { /* the session folder was removed meanwhile */ }
      try { touch(session, { check: { status, exitCode, startedAt, finishedAt: now(), digest, ...image } }); } finally { release(); }
    }

    if (boxed) {
      // The program and its arguments go to the container as they are, with no shell. A refusal ends the check with its reason.
      child = sandbox.launch(meta, { argv: [check.command, ...check.args] });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      child.once('error', error => { add(error.message + '\n'); finish('error', null); });
      child.once('close', code => {
        if (code === 125 && !stopRequested) add('\n[docker and podman use exit code 125 when they could not start the container. Nothing ran on this computer.]\n');
        finish(settle(code), code);
      });
      limit = setTimeout(() => {
        timedOut = true;
        add('\nStopped: the check ran for longer than its limit of ' + check.timeoutSeconds + ' seconds.\n');
        halt();
      }, check.timeoutSeconds * 1000);
      limit.unref?.();
      return;
    }

    // A Windows .cmd or .bat file is started by cmd, which reads some characters specially even inside quotes.
    const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(which(check.command) || check.command);
    if (batch && check.args.some(arg => /["%!^&|<>]/.test(arg))) {
      add(check.command + ' is a .cmd or .bat file here, and Windows cannot pass it an argument containing " % ! ^ & | < or > exactly as written. Use the program\'s .exe, or node with the full path of its script.\n');
      finish('error', null);
      return;
    }

    try {
      child = spawnProgram(check.command, check.args, { cwd: meta.cwd, env: agentEnv(), stdin: 'ignore', group: true });
    } catch (error) {
      add('Could not start ' + check.command + ': ' + error.message + '\n');
      finish('error', null);
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', error => {
      add('Could not start ' + check.command + ': ' + (error.code === 'ENOENT' ? 'no program with that name was found on this computer' : error.message) + '\n');
      finish('error', null);
    });
    // A grandchild can keep the output pipes open after the program itself has ended; do not wait for it forever.
    child.once('exit', () => { drainTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(settle(child.exitCode), child.exitCode); }, 2000); drainTimer.unref?.(); });
    child.once('close', (code, signal) => finish(settle(code), code));
    limit = setTimeout(() => {
      timedOut = true;
      add('\nStopped: the check ran for longer than its limit of ' + check.timeoutSeconds + ' seconds.\n');
      halt();
    }, check.timeoutSeconds * 1000);
    limit.unref?.();
    function settle(code) { return stopRequested ? 'stopped' : timedOut ? 'error' : code === 0 ? 'passed' : 'failed'; }
  }

  return {
    running: session => runs.has(session.meta.id),
    start,
    // Settles once the program has gone. Until then Windows will not let its folder be removed.
    stop: session => runs.get(session.meta.id)?.stop() ?? Promise.resolve(),
    stopAll: () => Promise.all([...runs.values()].map(run => run.stop())),
    // Drop the stored output of an earlier run, when its result no longer describes the files.
    forget(session) { try { rmSync(outputPath(session.meta.id), { force: true }); } catch { /* nothing stored */ } },
    output(session) {
      const run = runs.get(session.meta.id);
      if (run) return run.output();
      const path = outputPath(session.meta.id);
      try { return existsSync(path) ? readFileSync(path, 'utf8') : ''; } catch { return ''; }
    }
  };
}
