import { createServer } from 'node:net';
import { createRunner, parseProgram } from './checks.mjs';
import { plain } from './commands.mjs';
import { HttpError, isDirectory, newId, record } from './util.mjs';

// A project's actions are named programs the person runs in a session's folder with one click: "Test", "Lint", "Dev server".
// Each has the shape of a check (one program, one argument per line, no shell) and is validated by the same code.
// Like the check and the setup command, only the person can set them, through PATCH /api/projects/:id. Nothing in a repository
// is read for them (no package.json scripts, no Makefile targets), and no session, hand-off, automation, team, issue, webhook,
// agent or model request carries or changes one.
export const MAX_ACTIONS = 12;
const ID = /^[A-Za-z0-9_-]{1,40}$/;
const NAME_LIMIT = 40;
const NAME_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export function parseActions(value) {
  if (value === null) return null;
  const bad = message => new HttpError(400, message);
  if (!Array.isArray(value)) throw bad('The actions must be a list, or null to remove them all.');
  if (value.length > MAX_ACTIONS) throw bad('A project can have at most ' + MAX_ACTIONS + ' actions.');
  const seen = new Set();
  const out = value.map(item => {
    if (!record(item)) throw bad('Each action must be an object with a name and a command.');
    const noLimit = item.timeoutSeconds === null, rest = { ...item };
    if (noLimit) delete rest.timeoutSeconds;   // "no limit" is not a number: the program rules below do not see it
    const program = parseProgram(rest, 'action', ['id', 'name', 'longRunning']);
    const { id = newId('a_'), name, longRunning = false } = item;
    if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) throw bad('Each action needs its own id of letters, digits, "-" or "_".');
    seen.add(id);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > NAME_LIMIT || NAME_CHARS.test(name)) throw bad('Give each action a name of 1 to ' + NAME_LIMIT + ' characters, such as Test.');
    if (typeof longRunning !== 'boolean') throw bad('"Keeps running" must be on or off.');
    // A program that keeps running (a dev server) has no time limit. Any other action has one, as a check does.
    if (longRunning && Object.hasOwn(item, 'timeoutSeconds') && !noLimit) throw bad('An action that keeps running has no time limit. Leave the limit empty.');
    if (!longRunning && noLimit) throw bad('Only an action that keeps running can have no time limit.');
    return { id, name: name.trim(), command: program.command, args: program.args, timeoutSeconds: longRunning ? null : program.timeoutSeconds, longRunning };
  });
  return out.length ? out : null;
}

// A free port on the loopback address, picked by the system.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

// Runs a project's actions. The runner is the one the check and the setup use, keyed by session and action, so an action
// is stopped as a process tree, its output is capped and its saved keys are hidden the same way. The result of each action
// is kept in the session's meta under `actions`, and its output in `action-<id>.log` in the session's data folder.
export function createActions({ store, touch, sandbox }) {
  const runner = createRunner({ store, touch, sandbox, key: 'action', noun: 'action' });
  const projectOf = meta => store.state.projects.find(entry => entry.id === meta.projectId);
  const defined = meta => projectOf(meta)?.actions || [];
  const starting = new Set();     // session id + action id, between the request and the program
  const ports = new Set();        // ports handed to a running action

  const find = (meta, actionId) => {
    const action = defined(meta).find(entry => entry.id === actionId);
    if (!action) throw new HttpError(404, 'That action no longer exists in this project. Reload the page.');
    return action;
  };
  const key = (session, actionId) => session.meta.id + ':' + actionId;

  // What a link to a running action's port can do. A program in a container is reached only through a port the app published.
  function reach(meta) {
    const config = sandbox?.configFor(meta);
    return !config ? 'local' : config.network === 'on' ? 'published' : 'none';
  }
  const view = (meta, action) => {
    const state = meta.actions?.[action.id] || null;
    const running = !!state && state.status === 'running';
    return {
      id: action.id, name: action.name, longRunning: action.longRunning,
      status: state?.status || 'idle', exitCode: state?.exitCode ?? null, startedAt: state?.startedAt ?? null, finishedAt: state?.finishedAt ?? null,
      ...(state?.timedOut ? { timedOut: true } : {}),
      ...(action.longRunning && state?.port ? { port: state.port } : {}),
      ...(action.longRunning && running ? { reach: reach(meta) } : {}),
      ...(state?.image ? { image: state.image } : {})
    };
  };

  return {
    // The project's actions with the session's state for each. The command lines are not part of it.
    list: session => ({ actions: defined(session.meta).map(action => view(session.meta, action)) }),
    one: (session, actionId) => ({ action: view(session.meta, find(session.meta, actionId)), output: plain(runner.output(session, actionId)) }),
    running: (session, actionId) => runner.running(session, actionId),
    anyRunning: session => runner.anyRunning(session),
    // An action that is not a server and may be writing files: a commit, a merge or a hand-off waits for it, as for a check.
    writing: session => defined(session.meta).some(action => !action.longRunning && runner.running(session, action.id)),

    async start(session, actionId) {
      const { meta } = session;
      const action = find(meta, actionId);
      if (runner.running(session, action.id) || starting.has(key(session, action.id))) throw new HttpError(409, 'This action is already running in this session. Stop it first.');
      if (meta.closed || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so nothing can run in it.');
      starting.add(key(session, action.id));
      try {
        let port = null;
        if (action.longRunning) {
          for (let tries = 0; tries < 10 && !port; tries++) { const found = await freePort(); if (!ports.has(found)) port = found; }
          if (!port) throw new HttpError(409, 'No free port was found on this computer. Try again.');
          ports.add(port);
        }
        // The session may have been deleted, or the project changed, while the port was being picked.
        if (session.gone || session.removing) { ports.delete(port); throw new HttpError(409, 'This session is being removed.'); }
        const env = port ? { PORT: String(port), AGENTSUTRA_PORT: String(port) } : {};
        const keep = result => touch(session, { actions: { ...meta.actions, [action.id]: result } });
        const program = { command: action.command, args: action.args, timeoutSeconds: action.timeoutSeconds };
        const done = runner.start(session, program, port ? { port } : {}, { slot: action.id, env, port, keep });
        done.finally(() => { if (port) ports.delete(port); }).catch(() => {});
        return { action: view(meta, action) };
      } finally { starting.delete(key(session, action.id)); }
    },
    // Settles once the program and what it started have gone.
    stop: async (session, actionId) => { const action = find(session.meta, actionId); await runner.stop(session, action.id); return { action: view(session.meta, action) }; },
    stopSession: session => runner.stopSession(session),
    stopAll: () => runner.stopAll()
  };
}
