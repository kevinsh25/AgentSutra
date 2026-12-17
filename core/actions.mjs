import { connect, createServer } from 'node:net';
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

// A free port on the loopback address, picked by the system. It is released before the program starts, so another program can
// take it first: the action then fails to bind and shows its own error.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

// Whether something accepts a connection on the loopback port right now.
function listening(port, wait = 400) {
  return new Promise(resolve => {
    const probe = connect({ port, host: '127.0.0.1' });
    const done = value => { probe.destroy(); resolve(value); };
    probe.setTimeout(wait, () => done(false));
    probe.once('connect', () => done(true));
    probe.once('error', () => done(false));
  });
}

// Runs a project's actions. The runner is the one the check and the setup use, keyed by session and action, so an action
// is stopped as a process tree, its output is capped and its saved keys are hidden the same way. The result of each action
// is kept in the session's meta under `actions`, and its output in `action-<id>.log` in the session's data folder.
export function createActions({ store, touch, sandbox, env, pickPort = freePort }) {   // pickPort: for tests
  const runner = createRunner({ store, touch, sandbox, env, key: 'action', noun: 'action' });
  const projectOf = meta => store.state.projects.find(entry => entry.id === meta.projectId);
  const defined = meta => projectOf(meta)?.actions || [];
  const starting = new Set();     // session id + action id, between the request and the program
  const ports = new Set();        // ports handed to a running action
  const recent = new Map();       // project id -> ports its sessions had lately: a browser keeps what a page stored under a port, so a new session avoids them when it can

  const find = (meta, actionId) => {
    const action = defined(meta).find(entry => entry.id === actionId);
    if (!action) throw new HttpError(404, 'That action no longer exists in this project. Reload the page.');
    return action;
  };
  const key = (session, actionId) => session.meta.id + ':' + actionId;
  // What identifies the program an action runs: when one of these changes, a run that is going on is no longer the project's action.
  const signature = action => JSON.stringify([action.command, action.args, action.longRunning]);
  // What is running, whatever the project says now. The run keeps its own name and kind, so a removed action can still be listed and stopped.
  const running = session => runner.slots(session);
  const runningOf = (session, actionId) => running(session).find(entry => entry.slot === actionId);

  // What a link to a running action's port can do. A program in a container is reached only through a port the app published.
  // It is recorded when the action starts: the project's sandbox setting can change while the program runs.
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
      ...(action.longRunning && running && state.reach ? { reach: state.reach } : {}),
      ...(state?.portHeld ? { portHeld: true } : {}),
      ...(state?.image ? { image: state.image } : {})
    };
  };
  // An action that is running but no longer in the project (it was removed or changed while it ran). Shown so it can be stopped.
  const orphan = (meta, entry) => ({ ...view(meta, { id: entry.slot, name: entry.info?.name || entry.slot, longRunning: !!entry.info?.longRunning }), removed: true });

  return {
    // The project's actions with the session's state for each. The command lines are not part of it.
    list: session => {
      const known = defined(session.meta);
      return { actions: [...known.map(action => view(session.meta, action)), ...running(session).filter(entry => !known.some(action => action.id === entry.slot)).map(entry => orphan(session.meta, entry))] };
    },
    one: (session, actionId) => {
      const action = defined(session.meta).find(entry => entry.id === actionId), live = runningOf(session, actionId);
      if (!action && !live) find(session.meta, actionId);   // 404
      return { action: action ? view(session.meta, action) : orphan(session.meta, live), output: plain(runner.output(session, actionId)) };
    },
    running: (session, actionId) => runner.running(session, actionId),
    anyRunning: session => runner.anyRunning(session),
    // An action that is not a server and may be writing files: a commit, a merge or a hand-off waits for it, as for a check.
    // Looked at from what runs, so an action removed from the project meanwhile still counts until it has ended.
    writing: session => running(session).some(entry => !entry.info?.longRunning),
    // Ends, in every given session, the runs whose action was removed from the project or whose program, arguments or kind changed.
    // Settles once they have gone.
    stopStale: sessions => Promise.all(sessions.flatMap(session => {
      const known = defined(session.meta);
      return running(session).filter(entry => { const action = known.find(item => item.id === entry.slot); return !action || signature(action) !== entry.info?.signature; })
        .map(entry => runner.stop(session, entry.slot));
    })),

    async start(session, actionId) {
      const { meta } = session;
      const action = find(meta, actionId);
      if (runner.running(session, action.id) || starting.has(key(session, action.id))) throw new HttpError(409, 'This action is already running in this session. Stop it first.');
      if (meta.closed || !isDirectory(meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so nothing can run in it.');
      starting.add(key(session, action.id));
      try {
        let port = null;
        if (action.longRunning) {
          const used = recent.get(meta.projectId) || new Set();
          for (let tries = 0; tries < 10 && !port; tries++) { const found = await pickPort(); if (!ports.has(found) && (tries === 9 || !used.has(found))) port = found; }
          if (!port) throw new HttpError(409, 'No free port was found on this computer. Try again.');
          ports.add(port);
          used.add(port);
          if (used.size > 200) used.delete(used.values().next().value);
          recent.set(meta.projectId, used);
        }
        // The session may have been deleted, or the project changed, while the port was being picked.
        if (session.gone || session.removing) { ports.delete(port); throw new HttpError(409, 'This session is being removed.'); }
        const env = port ? { PORT: String(port), AGENTSUTRA_PORT: String(port) } : {};
        const keep = result => touch(session, { actions: { ...meta.actions, [action.id]: result } });
        const program = { command: action.command, args: action.args, timeoutSeconds: action.timeoutSeconds };
        const done = runner.start(session, program, port ? { port, reach: reach(meta) } : {}, { slot: action.id, env, port, keep, info: { name: action.name, longRunning: action.longRunning, signature: signature(action) } });
        done.finally(() => { if (port) ports.delete(port); }).catch(() => {});
        return { action: view(meta, action) };
      } finally { starting.delete(key(session, action.id)); }
    },
    // Settles once the program and what it started have gone.
    // For a program that keeps running and had a port, the port is then looked at: a program that detached itself (docker compose up -d,
    // a daemon that calls setsid) is not in the process group Stop ends, and may still hold it. The person is told.
    stop: async (session, actionId) => {
      const action = defined(session.meta).find(entry => entry.id === actionId), live = runningOf(session, actionId);
      if (!action && !live) find(session.meta, actionId);   // 404
      const port = session.meta.actions?.[actionId]?.port;
      await runner.stop(session, actionId);
      if (port && (action?.longRunning || live?.info?.longRunning) && !session.gone && await listening(port)) {
        touch(session, { actions: { ...session.meta.actions, [actionId]: { ...session.meta.actions?.[actionId], portHeld: true } } });
      }
      return { action: action ? view(session.meta, action) : orphan(session.meta, live) };
    },
    stopSession: session => runner.stopSession(session),
    stopAll: () => runner.stopAll()
  };
}
