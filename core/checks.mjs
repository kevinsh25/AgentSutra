import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { agentEnv, killGroup, spawnProgram } from './proc.mjs';
import { safePath } from './service.mjs';
import { savedKeys } from './export.mjs';
import { redact } from './secrets.mjs';
import { HttpError, isDirectory, now, record, which, writeAtomic } from './util.mjs';

export const OUTPUT_LIMIT = 48000;
const BARE = /^[A-Za-z0-9._+@-]{1,200}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SHELLISH = /["%<>|&^!]/;   // never run through a shell, but a .cmd file on Windows is, so refuse what cmd reads specially

// One program with fixed arguments and a time limit: the shape of a project's check and of its setup command.
// It is checked here and nowhere is it built from text an agent wrote: only the person, through the API, can set it.
// `more` names the further settings one kind of program takes; the caller checks their values.
export function parseProgram(value, noun, more = []) {
  if (value === null) return null;
  const bad = message => new HttpError(400, message);
  if (!record(value)) throw bad('The ' + noun + ' must be an object with a command, or null to remove it.');
  for (const key of Object.keys(value)) if (!['command', 'args', 'timeoutSeconds', ...more].includes(key)) throw bad('Unknown ' + noun + ' setting "' + key.slice(0, 40) + '".');
  const { command, args = [], timeoutSeconds = 900 } = value;
  if (typeof command !== 'string' || !command) throw bad('Enter the program to run, for example npm or node.');
  if (command.length > 500 || CONTROL.test(command) || SHELLISH.test(command)) throw bad('The program must be a plain name or a full path, with no shell characters.');
  if (!(BARE.test(command) || isAbsolute(command)) || command !== command.trim()) throw bad('The program must be a plain name such as npm, or a full path. Put the arguments in the arguments list.');
  if (!Array.isArray(args) || args.length > 32) throw bad('Arguments must be a list of at most 32 items.');
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > 500 || arg.includes('\0')) throw bad('Each argument must be text of at most 500 characters.');
  }
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 7200) throw bad('The time limit must be a whole number of seconds from 1 to 7200.');
  return { command, args: [...args], timeoutSeconds };
}

export function parseCheck(value) {
  const program = parseProgram(value, 'check', ['auto']);
  if (!program) return null;
  const { auto = false } = value;
  if (typeof auto !== 'boolean') throw new HttpError(400, '"Run automatically" must be on or off.');
  return { command: program.command, args: program.args, auto, timeoutSeconds: program.timeoutSeconds };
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
export const createChecks = ({ store, touch, sandbox, env }) => createRunner({ store, touch, sandbox, env, key: 'check', noun: 'check' });

// Runs one of a project's programs in a session folder. The result is kept in the session's meta under `key`,
// and the output in `<key>.log` in its data folder. `noun` is what the program is called in messages.
// A runner keeps one run per session, or, when programs are started with a `slot`, one per session and slot
// (a project's actions: each has its own result and its own log, `<key>-<slot>.log`).
// With a sandbox the program runs in the project's container, by the same code path the check uses.
export function createRunner({ store, touch, key, noun, sandbox, env: makeEnv = agentEnv }) {   // makeEnv: the environment a program gets, without the app's own secrets (see cleanEnv in core/proc.mjs)
  const runs = new Map();   // session id (and slot) -> { stop, gone, output }
  const at = (id, slot) => slot ? id + ':' + slot : id;

  const outputPath = (id, slot) => join(store.sessionDir(id), key + (slot ? '-' + slot : '') + '.log');

  const hidden = (text, cut = false) => hideKeys(store, text, cut);

  // `extra` is kept with the result. A check passes the digest of the changes it is run against, so a later
  // reader can tell whether they are still the same. Settles with the result once the program has gone,
  // or with null when the session was deleted meanwhile.
  // `options.slot` names one of several programs run for a session; `options.env` is added to the program's
  // environment (the app's own values, never text from a request); `options.keep(result)` stores a result where
  // the caller wants it (default: the session's meta under `key`); a program without a time limit
  // (`timeoutSeconds` null) runs until it ends or is stopped.
  function start(session, program, extra = {}, options = {}) {
    const { meta } = session;
    const { slot = null, env: more = {}, port = null, info = null } = options;   // `info` is what the caller wants to know about a run that is going on (an action's name and program)
    const keep = options.keep || (result => touch(session, { [key]: result }));
    const id = at(meta.id, slot);
    if (runs.has(id)) throw new HttpError(409, 'The ' + noun + ' is already running.');
    let buffer = '', cut = false;
    let stopRequested = false, timedOut = false, finished = false;
    let release;
    const gone = new Promise(resolve => { release = resolve; });
    const run = { gone, slot, info, sessionId: meta.id, output: () => hidden(buffer, cut), stop() { stopRequested = true; return halt(); } };
    runs.set(id, run);
    const startedAt = now();
    try { rmSync(outputPath(meta.id, slot), { force: true }); } catch { /* the earlier output stays until this run ends */ }
    const boxed = sandbox?.configFor(meta) || null;   // the project's sandbox: the program runs in a container, see core/sandbox.mjs
    const image = boxed ? { image: boxed.image } : {};
    extra = { ...extra, ...image };
    keep({ ...extra, status: 'running', exitCode: null, startedAt, finishedAt: null });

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
      runs.delete(id);
      if (session.gone) return release(null);   // the session was deleted meanwhile: write nothing for it
      const result = { ...extra, status, exitCode, startedAt, finishedAt: now(), ...(timedOut && status === 'error' ? { timedOut: true } : {}) };
      try {
        writeAtomic(outputPath(meta.id, slot), hidden(buffer, cut), 0o600);
        try { chmodSync(outputPath(meta.id, slot), 0o600); } catch { /* not supported here */ }
      } catch { /* the session folder was removed meanwhile */ }
      try { keep(result); } finally { release(result); }
    }

    if (boxed) {
      // The program and its arguments go to the container as they are, with no shell. A refusal ends the run with its reason.
      // A long-running program's port is published on the computer's loopback only when the project's network is on.
      try { child = sandbox.launch(meta, { argv: [program.command, ...program.args], ...(port ? { port } : {}) }); }
      catch (error) { add(error.message + '\n'); finish('error', null); return gone; }
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      child.once('error', error => { add(error.message + '\n'); finish('error', null); });
      child.once('close', code => {
        if (code === 125 && !stopRequested) add('\n[docker and podman use exit code 125 when they could not start the container. Nothing ran on this computer.]\n');
        finish(settle(code), code);
      });
      arm();
      return gone;
    }

    // A Windows .cmd or .bat file is started by cmd, which reads some characters specially even inside quotes.
    const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(which(program.command) || program.command);
    if (batch && program.args.some(arg => /["%!^&|<>]/.test(arg))) {
      add(program.command + ' is a .cmd or .bat file here, and Windows cannot pass it an argument containing " % ! ^ & | < or > exactly as written. Use the program\'s .exe, or node with the full path of its script.\n');
      finish('error', null);
      return gone;
    }
    if (!isDirectory(meta.cwd)) {
      add('The folder ' + meta.cwd + ' does not exist, so the ' + noun + ' was not started.\n');
      finish('error', null);
      return gone;
    }

    // The program is looked up in the person's PATH without its empty and relative entries and started by the absolute path found:
    // the working folder is one an agent writes to, and an empty entry would make `execvp` run ./name from it. A program that is
    // not installed is refused here instead. Windows never looks in the working folder (see programFile in core/proc.mjs).
    const env = makeEnv(more);
    let file = program.command;
    if (process.platform !== 'win32') {
      const path = safePath(env.PATH || '');
      env.PATH = path;
      file = isAbsolute(file) || file.includes('/') ? file : which(file, { ...env, PATH: path });
    } else if (!/[/\\]/.test(file) && !which(file, env)) file = null;   // Windows finds the file itself (programFile); this only gives the same message when there is none
    if (!file) {
      add('Could not start ' + program.command + ': it was not found on your PATH. Install it, or give its full path in the project\'s settings.\n');
      finish('error', null);
      return gone;
    }
    try {
      child = spawnProgram(file, program.args, { cwd: meta.cwd, env, stdin: 'ignore', group: true });
    } catch (error) {
      add('Could not start ' + program.command + ': ' + error.message + '\n');
      finish('error', null);
      return gone;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', error => {
      add('Could not start ' + program.command + ': ' + (error.code === 'ENOENT' ? 'no program with that name was found on this computer' : error.message) + '\n');
      finish('error', null);
    });
    // A grandchild can keep the output pipes open after the program itself has ended; do not wait for it forever.
    child.once('exit', () => { drainTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(settle(child.exitCode), child.exitCode); }, 2000); drainTimer.unref?.(); });
    child.once('close', (code, signal) => finish(settle(code), code));
    arm();
    function settle(code) { return stopRequested ? 'stopped' : timedOut ? 'error' : code === 0 ? 'passed' : 'failed'; }
    function arm() {
      if (program.timeoutSeconds === null) return;   // a long-running program has no limit
      limit = setTimeout(() => {
        timedOut = true;
        add('\nStopped: the ' + noun + ' ran for longer than its limit of ' + program.timeoutSeconds + ' seconds.\n');
        halt();
      }, program.timeoutSeconds * 1000);
      limit.unref?.();
    }
    return gone;
  }

  return {
    running: (session, slot) => runs.has(at(session.meta.id, slot)),
    start,
    // Settles once the program has gone. Until then Windows will not let its folder be removed.
    stop: (session, slot) => runs.get(at(session.meta.id, slot))?.stop() ?? Promise.resolve(),
    // The programs running for a session, by slot, with what their caller recorded about each. Looked at by what runs, not by what is configured now.
    slots: session => [...runs.values()].filter(run => run.slot && run.sessionId === session.meta.id).map(run => ({ slot: run.slot, info: run.info })),
    // Every program of the session, whatever its slot.
    stopSession: session => Promise.all([...runs].filter(([id]) => id === session.meta.id || id.startsWith(session.meta.id + ':')).map(([, run]) => run.stop())),
    anyRunning: session => [...runs.keys()].some(id => id === session.meta.id || id.startsWith(session.meta.id + ':')),
    stopAll: () => Promise.all([...runs.values()].map(run => run.stop())),
    // Drop the stored output of an earlier run, when its result no longer describes the files.
    forget(session, slot) { try { rmSync(outputPath(session.meta.id, slot), { force: true }); } catch { /* nothing stored */ } },
    output(session, slot) {
      const run = runs.get(at(session.meta.id, slot));
      if (run) return run.output();
      const path = outputPath(session.meta.id, slot);
      try { return existsSync(path) ? readFileSync(path, 'utf8') : ''; } catch { return ''; }
    }
  };
}
