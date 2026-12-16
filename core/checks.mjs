import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { agentEnv, killTree, spawnProgram } from './proc.mjs';
import { createSecrets, redact } from './secrets.mjs';
import { HttpError, now, record, writeAtomic } from './util.mjs';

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
  const { command, args = [], auto = true, timeoutSeconds = 900 } = value;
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

// Runs a project's check in a session folder and keeps the result in the session's meta and data folder.
export function createChecks({ store, touch }) {
  const runs = new Map();   // session id -> { child, stop, gone }

  const outputPath = id => join(store.sessionDir(id), 'check.log');

  // Saved keys and the variables the model settings read keys from: none of them belongs in a stored log.
  function hidden(text) {
    const settings = store.state.settings;
    const keys = createSecrets(store.root).all();
    for (const name of [settings.sutra?.keyVar, ...(settings.models || []).map(model => model.keyVar)]) {
      if (typeof name === 'string' && name && typeof process.env[name] === 'string') keys.push(process.env[name]);
    }
    return redact(text, ...keys).slice(-OUTPUT_LIMIT);
  }

  function start(session, check) {
    const { meta } = session;
    if (runs.has(meta.id)) throw new HttpError(409, 'The check is already running.');
    let buffer = '';
    let stopRequested = false, timedOut = false, finished = false;
    let release;
    const gone = new Promise(resolve => { release = resolve; });
    const run = { gone, output: () => hidden(buffer), stop() { stopRequested = true; return halt(); } };
    runs.set(meta.id, run);
    const startedAt = now();
    touch(session, { check: { status: 'running', exitCode: null, startedAt, finishedAt: null } });

    let child = null, killTimer = null, drainTimer = null, limit = null;
    const add = text => { buffer = (buffer + text).slice(-2 * OUTPUT_LIMIT); };
    function halt() {
      if (finished) return gone;
      killTree(child);
      if (process.platform !== 'win32' && child && !killTimer) {
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 1500);
        killTimer.unref?.();
      }
      return gone;
    }
    function finish(status, exitCode) {
      if (finished) return;
      finished = true;
      for (const timer of [limit, killTimer, drainTimer]) clearTimeout(timer);
      const text = hidden(buffer);
      try {
        writeAtomic(outputPath(meta.id), text, 0o600);
        try { chmodSync(outputPath(meta.id), 0o600); } catch { /* not supported here */ }
      } catch { /* the session folder was removed meanwhile */ }
      runs.delete(meta.id);
      try { touch(session, { check: { status, exitCode, startedAt, finishedAt: now() } }); } finally { release(); }
    }

    try {
      child = spawnProgram(check.command, check.args, { cwd: meta.cwd, env: agentEnv(), stdin: 'ignore' });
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
    output(session) {
      const run = runs.get(session.meta.id);
      if (run) return run.output();
      const path = outputPath(session.meta.id);
      try { return existsSync(path) ? readFileSync(path, 'utf8') : ''; } catch { return ''; }
    }
  };
}
