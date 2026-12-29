import { mkdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createActions, parseActions } from './actions.mjs';
import { resolveAttachments } from './attachments.mjs';
import { createCheckpoints } from './checkpoints.mjs';
import { createChecks, parseCheck } from './checks.mjs';
import { createCommands, plain } from './commands.mjs';
import { savedKeys } from './export.mjs';
import { cleanEnv } from './proc.mjs';
import { createSandbox, parseSandbox } from './sandbox.mjs';
import { createComments } from './comments.mjs';
import { createFiles } from './files.mjs';
import { createFork } from './fork.mjs';
import * as git from './git.mjs';
import { enabledServers } from './mcp.mjs';
import { applyPatch, patchName, sha256, snapshotPatch } from './patch.mjs';
import { createPublish, PUBLISHING } from './publish.mjs';
import { createPull, quotesOthers } from './pull.mjs';
import { createDraft } from './draft.mjs';
import { checkIssue } from './issue-link.mjs';
import { createPullWrite } from './pull-write.mjs';
import { liveSecrets, redact, redactDeep } from './secrets.mjs';
import { createSetups, parseSetup, setupUnsettled } from './setup.mjs';
import { createUpdate } from './update.mjs';
import { createTerminals } from './terminal.mjs';
import { HttpError, clip, isDirectory, newId, now, record, slug, titleFrom } from './util.mjs';

export const MODES = ['ask', 'auto-edit', 'plan', 'full'];

// The hub owns projects and sessions. Each session talks to one agent through
// a driver, and every change is broadcast to the open browser tabs.
// Where a project folder sits inside its repository. Git reports the real folder,
// while the project keeps the path as typed, and the two can spell one place
// differently: /var is a link on macOS, and Windows has short names like RUNNER~1.
function within(root, path) {
  const real = value => { try { return realpathSync.native(value); } catch { return resolve(value); } };
  const sub = relative(real(root), real(path));
  return sub.startsWith('..') || isAbsolute(sub) ? '' : sub;
}

const COMMAND_WAIT = 'Wait for the command to finish, or stop it first.';
const ACTION_WAIT = 'Wait for the action to finish, or stop it first.';
const HELD = 'this worktree contains changes made by another agent; setup would run them.';

export function createHub({ store, providers, commandLimitMs, followMs, checkpointLimits }) {
  const listeners = new Set();
  const sessions = new Map();   // id -> runtime
  let teamServer = () => null;  // the team tools for a team's lead, see core/team.mjs
  const creating = new Set();   // worktree folders being made right now, before their session exists
  const broadcast = event => { for (const listener of listeners) { try { listener(event); } catch { /* a closed tab */ } } };

  for (const meta of store.listSessions()) {
    if (meta.status === 'running' || meta.status === 'waiting') {
      meta.status = 'idle';
      meta.note = 'The app restarted while this session was working. Send a message to continue.';
      store.saveMeta(meta);
    }
    if (meta.check?.status === 'running') {   // its program went away with the app
      meta.check = { ...meta.check, status: 'stopped', finishedAt: now() };
      store.saveMeta(meta);
    }
    if (meta.setup?.status === 'running') {   // so did its setup: the person runs it again or goes on without it
      meta.setup = { ...meta.setup, status: 'stopped', finishedAt: now() };
      store.saveMeta(meta);
    }
    if (actionsStopped(meta)) store.saveMeta(meta);   // and its actions: they are not started again by themselves
    const session = runtime(meta);
    sessions.set(meta.id, session);
    // A message held for a setup that still needs the person's answer is kept across a restart, with the session waiting as before.
    if (setupUnsettled(meta) && !meta.closed) {
      load(session);
      if (session.queue.length) { session.busy = session.preparing = true; meta.status = 'waiting'; meta.pending = 1; meta.note = undefined; store.saveMeta(meta); }
    }
  }
  git.adoptAll(store.state.projects, [...sessions.values()].map(s => s.meta), () => store.save());   // which repository each folder belongs to; see core/git.mjs

  // A project's actions that were running when the app closed are shown as stopped. Nothing restarts them.
  function actionsStopped(meta) {
    let changed = false;
    for (const [id, state] of Object.entries(record(meta.actions) ? meta.actions : {})) if (state?.status === 'running') { meta.actions[id] = { ...state, status: 'stopped', finishedAt: now() }; changed = true; }
    return changed;
  }
  function runtime(meta) {
    return { meta, items: null, index: new Map(), driver: null, queue: [], steering: new Map(), redirect: null, permissions: new Map(), dirty: new Set(), busy: false, stopping: false, seq: 0 };
  }
  function get(id) {
    const session = sessions.get(id);
    if (!session) throw new HttpError(404, 'That session no longer exists.');
    return session;
  }
  function load(session) {
    if (!session.items) {
      // Items are written when they finish, which is not always the order they appeared in.
      session.items = store.loadItems(session.meta.id).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      session.index = new Map(session.items.map(item => [item.id, item]));
      session.seq = session.items.reduce((max, item) => Math.max(max, item.seq ?? 0), 0);
      // A message still marked as waiting was never sent: the queue it waited in went away with the app.
      // One held for a setup that still needs the person's answer stays where it is; see the start of createHub.
      for (const item of session.items) {
        if (!item.queued) continue;
        if (item.heldFor === 'setup' && item.type === 'user' && setupUnsettled(session.meta) && !session.meta.closed) session.queue.push({ id: item.id, text: item.text, files: item.attachments || [], typed: !!item.typed });
        else { item.queued = false; item.dropped = true; }
      }
    }
    return session.items;
  }
  function touch(session, patch = {}) {
    Object.assign(session.meta, patch, { updatedAt: now() });
    if (session.gone) return;   // a turn can end after its session was deleted: nothing is written or announced for it
    store.saveMeta(session.meta);
    broadcast({ type: 'session', session: session.meta });
  }
  // What a program the person asked the app to run (a check, setup, an action, a command) is given as its environment: their own, without
  // the app's own secrets. The terminal's shell is given the same, see cleanEnv in core/proc.mjs.
  const launchSecrets = new Set();
  const programEnv = extra => cleanEnv(extra, [...savedKeys(store), ...launchSecrets]);
  const sandbox = createSandbox({ store });   // the optional container for commands, set by the person per project; see core/sandbox.mjs
  sandbox.cleanup().catch(() => {});          // containers an earlier run left behind
  const checks = createChecks({ store, touch, sandbox, env: programEnv });
  const actions = createActions({ store, touch, sandbox, env: programEnv });   // the project's one-click programs; see core/actions.mjs
  const setups = createSetups({ store, touch, sandbox, env: programEnv });   // a project's setup command: the same runner, in the same container when there is one
  const commands = createCommands({ store, get, leaving, broadcast, sandbox, env: programEnv, limitMs: commandLimitMs });   // typed by a person in the commands panel; see core/commands.mjs
  const terminals = createTerminals({ store, get, leaving });   // typed by a person in the terminal panel; see core/terminal.mjs
  const files = createFiles({ store, get });                   // the read-only file view; see core/files.mjs
  // Files are put back to an earlier checkpoint only while nothing is writing to the folder; see core/checkpoints.mjs.
  const checkpoints = createCheckpoints({
    store, get, leaving, publishing, upsert, touch, limits: checkpointLimits, items: load,
    blocked: session => session.preparing || setupUnsettled(session.meta) ? settingUp(session)
      : session.permissions.size || session.meta.status === 'waiting' ? 'The agent is waiting for an answer. Answer or decline it first.'
      : session.busy || session.meta.status === 'running' ? 'Wait for the agent to finish, or stop it first.'
      : commands.running(session) ? COMMAND_WAIT : checks.running(session) ? 'Wait for the check to finish, or stop it first.'
      : terminals.running(session.meta.id) ? 'Close the session\'s terminals first: a program running there may be writing to these files.'
      : actions.anyRunning(session) ? 'Stop the session\'s actions first: a program running there may be writing to these files.' : null
  });
  // Forking from a message and continuing with another agent; see core/fork.mjs.
  const fork = createFork({
    store, providers, get, sessions, creating, runtime, project, within, leaving, publishing, resting, closeDriver, touch, upsert, load, broadcast, holdSetup, checkpoints,
    refuse: session => session.permissions.size || session.meta.status === 'waiting' ? 'The agent is waiting for an answer. Answer or decline it first.'
      : commands.running(session) ? COMMAND_WAIT : checks.running(session) ? 'Wait for the check to finish, or stop it first.' : actions.writing(session) ? ACTION_WAIT : null
  });
  function project(id) {
    const found = store.state.projects.find(p => p.id === id);
    if (!found) throw new HttpError(404, 'That project no longer exists.');
    return found;
  }

  // ---- transcript ---------------------------------------------------------
  function upsert(session, item, { persist = true } = {}) {
    load(session);
    item = redactDeep(item);   // a running team's capability is never written down or sent on, see core/secrets.mjs
    let current = session.index.get(item.id);
    if (current) Object.assign(current, item);
    else {
      current = { ts: now(), seq: ++session.seq, ...item };
      session.items.push(current);
      session.index.set(current.id, current);
    }
    if (session.gone) return current;
    if (persist) store.appendItem(session.meta.id, current); else session.dirty.add(current.id);
    broadcast({ type: 'item', sessionId: session.meta.id, item: current });
    return current;
  }
  function append(session, id, type, delta, extra) {
    load(session);
    let current = session.index.get(id);
    if (!current) return upsert(session, { id, type, text: delta, streaming: true, ...extra }, { persist: false });
    current.text = (current.text || '') + delta;
    if (session.gone) return current;
    session.dirty.add(id);
    const keys = liveSecrets();
    const clean = keys.length ? redact(current.text, ...keys) : current.text;
    if (clean !== current.text) {   // a secret was completed by this piece: send the whole cleaned item instead of the piece
      current.text = clean;
      broadcast({ type: 'item', sessionId: session.meta.id, item: current });
      return current;
    }
    broadcast({ type: 'delta', sessionId: session.meta.id, id, text: delta });
    return current;
  }
  function flush(session) {
    if (session.gone) return session.dirty.clear();
    for (const id of session.dirty) {
      const item = session.index.get(id);
      if (item) store.appendItem(session.meta.id, item);
    }
    session.dirty.clear();
  }

  function emitter(session) {
    return {
      text: (id, delta, extra) => append(session, id, 'assistant', delta, extra),
      thinking: (id, delta, extra) => append(session, id, 'thinking', delta, extra),
      done(id, text) {
        const item = session.index.get(id);
        if (!item) return;
        session.dirty.delete(id);
        upsert(session, { id, streaming: false, ...(typeof text === 'string' ? { text } : {}) });
      },
      message: (id, text, extra) => upsert(session, { id, type: 'assistant', text, streaming: false, ...extra }),
      tool(tool) {
        const previous = session.index.get(tool.id);
        const item = { type: 'tool', status: 'running', ...tool };
        if (item.output !== undefined) item.output = clip(item.output, 24000);
        if (previous && previous.type !== 'tool') return;
        const finished = item.status !== 'running' && item.status !== 'pending';
        upsert(session, item, { persist: finished });
        if (!finished) session.dirty.add(item.id);
      },
      plan: entries => upsert(session, { id: 'plan', type: 'plan', entries, ts: session.index.get('plan')?.ts ?? now() }),
      info: text => upsert(session, { id: newId('i_'), type: 'info', text }),
      error: text => upsert(session, { id: newId('e_'), type: 'error', text: clip(text, 4000) }),
      usage(usage) {
        const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;   // agents report whatever they like
        usage = { inputTokens: count(usage?.inputTokens), outputTokens: count(usage?.outputTokens), costUsd: count(usage?.costUsd) };
        const total = session.meta.usage || { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
        touch(session, { usage: {
          inputTokens: total.inputTokens + (usage.inputTokens || 0),
          outputTokens: total.outputTokens + (usage.outputTokens || 0),
          costUsd: +(total.costUsd + (usage.costUsd || 0)).toFixed(6),
          turns: total.turns + 1
        } });
      },
      providerSession: id => { if (id && id !== session.meta.providerSessionId) touch(session, { providerSessionId: id }); },
      model: model => { if (model && model !== session.meta.activeModel) touch(session, { activeModel: model }); },
      options: options => touch(session, { options: { ...session.meta.options, ...options } })
    };
  }

  // ---- permissions --------------------------------------------------------
  // `tag` names the request to the agent that made it, so that one request can be withdrawn without the others on the same tool.
  function requestPermission(session, request, tag) {
    return new Promise(resolvePermission => {
      const id = newId('p_');
      const item = upsert(session, { id, type: 'permission', status: 'pending', ...request });
      session.permissions.set(id, { item, resolve: resolvePermission, tag });
      // A request can arrive when no turn is running. The status it interrupted comes back once it is answered.
      if (!session.busy && !session.resumeStatus) session.resumeStatus = session.meta.status;
      touch(session, { status: 'waiting', pending: session.permissions.size });
    });
  }
  function settlePermission(session, id, decision) {
    const pending = session.permissions.get(id);
    if (!pending) throw new HttpError(409, 'That request was already answered.');
    session.permissions.delete(id);
    const allow = decision.decision === 'allow' || decision.decision === 'always';
    upsert(session, { id, status: decision.cancelled ? 'cancelled' : allow ? 'allowed' : 'denied',
      ...(decision.answers ? { answers: decision.answers } : {}), ...(decision.decision === 'always' ? { always: true } : {}) });
    if (session.busy) touch(session, { status: session.permissions.size ? 'waiting' : 'running', pending: session.permissions.size });
    else if (!session.permissions.size) touch(session, { status: session.resumeStatus || 'idle', pending: 0 });
    if (!session.permissions.size) session.resumeStatus = undefined;
    pending.resolve({ allow, always: decision.decision === 'always', answers: decision.answers, message: decision.message, cancelled: !!decision.cancelled });
  }
  function cancelPermissions(session) {
    for (const id of [...session.permissions.keys()]) settlePermission(session, id, { decision: 'deny', cancelled: true });
  }

  // ---- turns --------------------------------------------------------------
  // An agent that was closed (the session moved to another agent or model) can still say something while it goes away. What it says
  // reaches neither the transcript nor the session: not a resume id, not a model, not what it cost.
  const guarded = (live, emit) => Object.fromEntries(Object.entries(emit).map(([name, fn]) => [name, (...args) => live() ? fn(...args) : undefined]));
  function context(session) {
    const meta = session.meta;
    const generation = session.generation || 0, live = () => generation === (session.generation || 0);
    const mcpServers = store.state.settings.shareMcp ? enabledServers(store.manifestPath) : new Map();
    const team = teamServer(meta);
    if (team) mcpServers.set(team.name, team);
    return {
      session: meta,
      cwd: meta.cwd,
      mode: meta.mode,
      model: meta.model,
      settings: store.state.settings,
      dataDir: store.sessionDir(meta.id),
      home: store.root,
      sandbox: () => { const config = sandbox.configFor(meta); return config ? { image: config.image, launch: command => sandbox.launch(meta, { shell: command }) } : null; },
      mcpServers,
      emit: guarded(live, emitter(session)),
      requestPermission: (request, tag) => live() ? requestPermission(session, request, tag) : Promise.resolve({ allow: false, cancelled: true }),
      cancelPermission(toolId, tag) {
        for (const [id, pending] of session.permissions) {
          if (tag !== undefined ? pending.tag === tag : pending.item.toolId === toolId) settlePermission(session, id, { decision: 'deny', cancelled: true });
        }
      }
    };
  }

  let shutDown = false;   // the app is closing: an agent that finishes starting now is ended at once
  async function runTurn(session, text, userItemId, files = [], itemId = userItemId) {
    session.busy = true;
    session.stopping = false;
    touch(session, { status: 'running', note: undefined, lastError: undefined, stopped: undefined });
    if (userItemId) place(session, userItemId, {});   // a message that waited is shown where it was sent, not where it was typed
    let failed = null, carry = null;
    try {
      await checks.stop(session);   // the agent is about to change the files the check is reading
      leaving(session);
      if (session.meta.check) { checks.forget(session); touch(session, { check: undefined }); }   // its result was for the files as they were
      if (!isDirectory(session.meta.cwd)) throw new Error('The working folder ' + session.meta.cwd + ' no longer exists.');
      if (!session.driver) {
        session.opening = providers.open(session.meta.provider, context(session));   // shutdown waits for it, so that no agent is left starting
        let driver;
        try { driver = await session.opening; } finally { session.opening = null; }
        // The session may have been deleted while the agent was starting. Nothing else would ever stop it.
        if (session.removing || session.gone) { try { await driver.close(); } catch { /* already gone */ } leaving(session); }
        if (shutDown) { try { await driver.close(); } catch { /* already gone */ } session.stopping = true; }   // the app is closing: nothing is sent to it
        else session.driver = driver;
      }
      // Stop can arrive while the agent is still starting, when there is no driver to interrupt yet. The turn then ends before the message is sent.
      if (!session.stopping) {
        // Right before the agent is handed the message: the files as they are now. It never fails or holds up the turn for long.
        session.starting = checkpoints.before(session, itemId);   // shutdown waits for it: it is Git running in the session's folder
        let marks;
        try { marks = await session.starting; } finally { session.starting = null; }
        if (marks && itemId) upsert(session, { id: itemId, ...marks });
        const lead = checkpoints.takeNote(session, text);   // after a restore, the first message says so
        if (!session.stopping) {
          carry = fork.prepareCarry(session, text);   // after a fork or a change of agent, the earlier conversation, quoted; used up only once the agent has taken the message
          await session.driver.send([lead, carry?.text, text].filter(Boolean).join('\n\n'), files);
          if (!session.stopping) carry?.commit(itemId);
        }
      }
    } catch (error) {
      if (!session.stopping) failed = error;
    }
    cancelPermissions(session);
    for (const item of load(session)) {
      if (item.type === 'tool' && (item.status === 'running' || item.status === 'pending')) { item.status = 'cancelled'; session.dirty.add(item.id); broadcast({ type: 'item', sessionId: session.meta.id, item }); }
      if (item.streaming) { item.streaming = false; session.dirty.add(item.id); broadcast({ type: 'item', sessionId: session.meta.id, item }); }
    }
    flush(session);
    // "Send now": a message handed to an agent that ended its turn before reading it goes first in the queue (see steer below),
    // and a message that stopped the turn to be sent (the agent has no way to take one mid-turn) is the next turn.
    const stranded = [...session.steering.values()];
    session.steering.clear();
    const redirect = session.stopping ? session.redirect : null;
    session.redirect = null;
    if (failed) emitter(session).error(failed.message || String(failed));
    else if (session.stopping) emitter(session).info(redirect ? 'Stopped, so that your message could be sent now.' : 'Stopped.');
    session.busy = false;
    for (const entry of stranded.reverse()) {
      if (session.stopping) upsert(session, { id: entry.id, queued: false, steering: false, dropped: true });
      else { upsert(session, { id: entry.id, queued: true, steering: false, notDelivered: true }); session.queue.unshift(entry); }   // the agent ended before it read this
    }
    if (redirect) place(session, redirect.id, { redirecting: false, steered: 'restart' });
    const next = redirect || (session.stopping ? null : session.queue.shift());
    if (session.stopping && !redirect) {   // after "Stop and send" the rest of the queue stays, in order, behind the message
      for (const queued of session.queue.splice(0)) upsert(session, { id: queued.id, queued: false, dropped: true });
    }
    touch(session, { status: failed ? 'error' : 'idle', pending: 0, stopped: session.stopping && !redirect || undefined, lastError: failed ? redact(clip(failed.message, 300), ...liveSecrets()) : undefined,
      unread: !failed || undefined });
    broadcast({ type: 'turn', sessionId: session.meta.id, ok: !failed });
    if (next) runTurn(session, next.text, next.id, next.files);
    else if (!failed && !session.stopping) autoCheck(session);
  }

  // A session whose folder is being removed takes no new work: an agent or a check started now would
  // sit in that folder, and nothing would stop it once the session is gone.
  function leaving(session) {
    if (session.removing || session.gone) throw new HttpError(409, 'This session is being removed.');
    if (session.restoring) throw new HttpError(409, 'Files are being restored in this session. Try again when that is done.');   // nothing may write to the folder meanwhile
    if (session.updating || session.reverting) throw new HttpError(409, 'An update from the base branch, or a revert, is running for this session. Try again when it is done.');
  }

  // While a branch is being published nothing else may touch it: Git is committing and pushing it.
  function publishing(session) {
    if (session.publishing) throw new HttpError(409, PUBLISHING);
  }

  // After a clean turn, run the project's check if it is set to run by itself and there is a folder to run it in.
  function autoCheck(session) {
    const check = store.state.projects.find(entry => entry.id === session.meta.projectId)?.check;
    const tree = session.meta.worktree;
    if (check?.auto && tree && !tree.removed && !session.meta.closed) beginCheck(session, check).catch(() => {});
  }
  // Notes which changes the check is about to see, then starts it unless the session moved on meanwhile.
  async function beginCheck(session, check) {
    const tree = session.meta.worktree;
    let digest;
    if (tree && !tree.removed && isDirectory(tree.path)) {
      try { digest = sha256((await snapshotPatch(tree.path, tree.base, tree.repo)).bytes); } catch { /* unknown: a brief will then call the result outdated */ }
    }
    if (session.busy || session.publishing || session.restoring || session.updating || session.reverting || session.removing || session.gone || session.meta.closed || checks.running(session) || !isDirectory(session.meta.cwd)) return false;
    checks.start(session, check, { digest });
    return true;
  }
  async function startCheck(id) {
    const session = get(id);
    const check = project(session.meta.projectId).check;
    leaving(session);
    publishing(session);
    resting(session);
    if (commands.running(session)) throw new HttpError(409, COMMAND_WAIT);
    if (!check) throw new HttpError(409, 'This project has no check yet. Set one from the project\'s card on the dashboard.');
    if (session.meta.closed || !isDirectory(session.meta.cwd)) throw new HttpError(409, 'This session\'s folder no longer exists, so there is nothing to check.');
    if (checks.running(session)) throw new HttpError(409, 'The check is already running.');
    if (!await beginCheck(session, check)) throw new HttpError(409, 'The session changed while the check was starting. Try again.');
    return session.meta;
  }
  async function stopCheck(id) {
    const session = get(id);
    await checks.stop(session);
    return session.meta;
  }

  // ---- setup --------------------------------------------------------------
  // A project's setup command runs once in a new worktree, before the agent's first turn. While it runs
  // the session is busy, so messages wait in its queue. If it does not end cleanly the session waits for
  // the person, who runs it again or goes on without it. Nothing reaches the agent before that answer.
  function beginSetup(session, program) {
    session.busy = session.preparing = true;
    session.stopping = false;
    touch(session, { status: 'running', pending: 0, note: undefined, lastError: undefined });
    setups.start(session, program, { command: program.command, args: program.args }).then(result => {
      if (!result || session.gone) return;   // the session was deleted meanwhile
      if (session.stopping || session.removing) return endSetup(session, false);
      if (result.status === 'passed') return endSetup(session, true);
      touch(session, { status: 'waiting', pending: 1 });   // failed, timed out or stopped: the person chooses
    }).catch(() => {});
  }
  // The worktree holds changes another agent made and no person started this step: setup does not run. The session waits in the same
  // state as one whose setup did not finish, and only the person can run it or continue without it.
  function holdSetup(session, program) {
    touch(session, { setup: { command: program.command, args: program.args, status: 'held', reason: 'Setup did not run: ' + HELD } });
    session.busy = session.preparing = true;
    session.stopping = false;
    touch(session, { status: 'waiting', pending: 1, note: 'Setup did not run: ' + HELD, lastError: undefined });
  }
  // A message arrived for a session whose setup still needs an answer: hold it and ask.
  function awaitSetup(session) {
    session.busy = session.preparing = true;
    session.stopping = false;
    touch(session, { status: 'waiting', pending: 1, note: undefined, lastError: undefined });
  }
  // The setup phase is over. With `proceed` the first waiting message goes to the agent; without it the
  // phase was stopped, and the messages that waited are not sent.
  function endSetup(session, proceed) {
    session.busy = session.preparing = false;
    if (session.gone) return;
    session.meta.pending = 0;
    const next = proceed ? session.queue.shift() : null;
    if (!proceed) {
      for (const queued of session.queue.splice(0)) upsert(session, { id: queued.id, queued: false, dropped: true });
      if (session.stopping && !session.removing) emitter(session).info('Stopped.');
    }
    if (next) runTurn(session, next.text, next.id, next.files);
    else touch(session, { status: 'idle' });
  }
  // Leaves the setup phase without sending anything. Settles once the setup program has gone: until
  // then Windows will not let its folder be removed. Callers set `stopping` or `removing` first.
  function leaveSetup(session) {
    if (session.preparing && !setups.running(session)) endSetup(session, false);   // it was waiting for an answer
    return setups.stop(session);   // a running one ends the phase itself, as soon as its program has gone
  }
  // Refuses work that needs the session at rest, and says what it is busy with.
  // Setup that still needs the person's answer counts in every state, not only while the setup phase is on: after Stop, or after a restart, too.
  function resting(session) {
    if (session.busy) throw new HttpError(409, session.preparing ? settingUp(session) : 'Wait for the agent to finish, or stop it first.');
    if (setupUnsettled(session.meta)) throw new HttpError(409, settingUp(session));
  }
  // What a session says while its setup is running, or waiting for the person's answer.
  const settingUp = session => setups.running(session) ? 'Wait for setup to finish, or stop it first.'
    : session.meta.setup?.status === 'held' ? 'Setup has not run: ' + HELD + ' Run it, or continue without it, first.' : 'Setup did not finish. Run it again or continue without it first.';

  // The person's answer to a setup that did not finish: run it again, or let the agent start without it.
  function setupAction(id, { action } = {}) {
    const session = get(id);
    const { meta } = session;
    leaving(session);
    if (action !== 'retry' && action !== 'continue') throw new HttpError(400, 'Send action as "retry" or "continue".');
    if (setups.running(session)) throw new HttpError(409, action === 'retry' ? 'Setup is already running.' : 'Setup is still running. Stop it first.');
    if (!session.preparing && session.busy) throw new HttpError(409, 'Wait for the agent to finish, or stop it first.');   // an agent turn is going on; setup is only ever answered between turns
    if (action === 'continue') {
      if (!setupUnsettled(meta)) throw new HttpError(409, 'This session has no unfinished setup to continue without.');
      touch(session, { setup: { ...meta.setup, continued: true } });
      if (session.preparing) endSetup(session, true);
      return meta;
    }
    const tree = meta.worktree;
    if (!tree || tree.removed || meta.closed || !isDirectory(tree.path)) throw new HttpError(409, 'This session has no worktree on disk, so there is nothing to set up.');
    const program = project(meta.projectId).setup;   // as it is now: the person may have corrected it since
    if (!program) throw new HttpError(409, 'This project has no setup command any more. Continue without it, or set one from the project\'s card on the dashboard.');
    if (checks.running(session)) throw new HttpError(409, 'Wait for the check to finish, or stop it first.');
    beginSetup(session, program);
    return meta;
  }
  // Ends the setup program and what it started. The session then waits for the person's answer.
  async function stopSetup(id) {
    const session = get(id);
    await setups.stop(session);
    return session.meta;
  }

  // ---- actions ------------------------------------------------------------
  // A project's actions run in the session's folder, started by the person with one click (core/actions.mjs). Like the
  // Commands panel and the terminal they are the person's own, so they are allowed while the agent works and while setup runs.
  // Not while setup is running or waiting for an answer (the worktree is not ready), nor while files are being restored or the
  // branch is being published.
  function actionSession(id) {
    const session = get(id);
    leaving(session);
    return session;
  }
  async function startAction(id, actionId) {
    const session = actionSession(id);
    publishing(session);
    if (session.preparing || setupUnsettled(session.meta)) throw new HttpError(409, settingUp(session));
    return actions.start(session, actionId);
  }
  const stopAction = (id, actionId) => actions.stop(get(id), actionId);

  // `typed` is true only for a message the person wrote in the session's message box: only such a message can be sent now.
  function send(id, text, attachments, { typed = false, own = typed } = {}) {   // `own`: the person's words, even where they cannot be sent now (the first prompt)
    const session = get(id);
    // Only the built-in agent reads attachments; the other agents are started and spoken to as before.
    if (attachments?.length && providers.get(session.meta.provider)?.kind !== 'sutra') throw new HttpError(409, 'Attachments are not supported for this agent yet. Only the built-in agent can read them.');
    const files = attachments?.length ? resolveAttachments(store.sessionDir(id), attachments) : [];
    if (typeof text !== 'string' || (!text.trim() && !files.length)) throw new HttpError(400, 'Write a message first.');
    if (text.length > 400000) throw new HttpError(413, 'That message is too long.');
    if (session.meta.closed) throw new HttpError(409, 'This session is closed because its worktree was removed.');
    leaving(session);
    publishing(session);
    if (session.restoring) throw new HttpError(409, 'Files are being restored. Send the message in a moment.');
    const itemId = newId('u_');
    const extra = files.length ? { attachments: files } : {};
    if (!session.meta.titled) touch(session, { title: titleFrom(text || files[0].name), titled: true });
    own = own && !quotesOthers(text);
    // Text that quotes other people is never the person's own words, whatever the caller says. Nor is a message that will go out with
    // the earlier conversation quoted in front of it (session.meta.carry, see core/fork.mjs): it cannot be sent now.
    typed = typed && !quotesOthers(text) && !session.meta.carry;
    const hold = !session.busy && setupUnsettled(session.meta);   // an earlier setup still needs the person's answer
    if (session.busy || hold) {
      upsert(session, { id: itemId, type: 'user', text, queued: true, ...(typed ? { typed: true } : {}), ...(own ? { own: true } : {}), ...(hold || session.preparing ? { heldFor: 'setup' } : {}), ...extra });
      session.queue.push({ id: itemId, text, files, typed });
      if (hold) awaitSetup(session);
      return session.meta;
    }
    upsert(session, { id: itemId, type: 'user', text, ...(own ? { own: true } : {}), ...extra });
    checks.stop(session);   // runTurn waits for it to be gone
    runTurn(session, text, undefined, files, itemId);
    return session.meta;
  }

  async function interrupt(id) {
    const session = get(id);
    if (!session.busy) return session.meta;
    if (session.redirect) { upsert(session, { id: session.redirect.id, queued: false, redirecting: false, dropped: true }); session.redirect = null; }   // Stop after "Stop and send": nothing more is sent
    return stopTurn(session);
  }
  async function stopTurn(session) {
    session.stopping = true;
    if (session.preparing) { await leaveSetup(session); return session.meta; }
    cancelPermissions(session);
    try { await session.driver?.interrupt(); } catch { /* the driver is already gone */ }
    return session.meta;
  }

  // The transcript item `id` moves to the end of the transcript, which is where it took effect, and takes `patch`.
  function place(session, id, patch) {
    load(session);
    const current = session.index.get(id);
    if (!current) return;
    session.items.splice(session.items.indexOf(current), 1);
    session.items.push(current);
    upsert(session, { id, queued: false, steering: false, ...patch, seq: ++session.seq, ts: now() });
  }

  // "Send now" on a message waiting in the queue. Only the person's own message from the message box qualifies: a comment from
  // a review, an automation, a webhook, an issue or a team never reaches the agent this way. An agent that can take a message
  // in the middle of its work (driver.steer 'inject') gets it at its next step and the turn goes on. For any other agent the
  // turn is stopped, as Stop does it (an open approval is cancelled the same way), and the message is the next turn, ahead of the queue.
  async function steer(id, messageId) {
    const session = get(id);
    const meta = session.meta;
    if (meta.closed) throw new HttpError(409, 'This session is closed because its worktree was removed.');
    leaving(session);
    publishing(session);
    if (session.preparing) throw new HttpError(409, 'The first message is held until setup is done, so there is nothing to send now. ' + settingUp(session));
    if (!session.busy) throw new HttpError(409, 'The agent is not working, so there is nothing to interrupt. A message you sent while it worked has been sent by now.');
    if (session.redirect) throw new HttpError(409, 'The turn is already being stopped to send another message.');
    if (session.stopping) throw new HttpError(409, 'The agent is being stopped. Send the message again once it has stopped.');
    const index = session.queue.findIndex(entry => entry.id === messageId);
    if (index < 0) throw new HttpError(409, 'That message is not waiting any more. It was already sent, or the turn ended and it went out by itself.');
    const entry = session.queue[index];
    if (!entry.typed) throw new HttpError(403, 'Only a message you typed in this session\'s message box can be sent now.');
    session.queue.splice(index, 1);   // before anything is awaited, so a second click finds nothing
    if (providers.get(meta.provider)?.steer === 'inject' && typeof session.driver?.steer === 'function') {
      session.steering.set(entry.id, entry);   // before the call: a driver may report the message as read at once
      upsert(session, { id: entry.id, queued: false, steering: true });
      const taken = session.driver.steer(entry.text, entry.files, { landed: () => { if (session.steering.delete(entry.id)) place(session, entry.id, { steered: 'inject' }); } });
      if (taken) return meta;
      session.steering.delete(entry.id);
      upsert(session, { id: entry.id, queued: true, steering: false });
      session.queue.splice(index, 0, entry);   // the turn was ending: the message stays queued and goes out as the next turn
      return meta;
    }
    session.redirect = entry;
    upsert(session, { id: entry.id, queued: false, redirecting: true });
    await stopTurn(session);
    return meta;
  }

  // Settles once the agent's processes have gone, or after a few seconds if one will not leave.
  // Callers that remove the session folder wait for this: Windows keeps a folder that a process is using.
  function closeDriver(session) {
    const driver = session.driver;
    session.driver = null;
    session.generation = (session.generation || 0) + 1;
    let closing;
    try { closing = driver?.close(); } catch { /* nothing left to close */ }
    return Promise.race([Promise.resolve(closing).catch(() => {}), new Promise(done => { setTimeout(done, 4000).unref?.(); })]);
  }

  // ---- projects and sessions ----------------------------------------------
  async function addProject({ path, name }) {
    if (typeof path !== 'string' || !path.trim()) throw new HttpError(400, 'Choose a folder.');
    const full = resolve(path.trim());
    if (!isDirectory(full)) throw new HttpError(400, 'That folder does not exist.');
    const existing = store.state.projects.find(p => p.path === full);
    if (existing) return existing;
    const entry = { id: newId('pr_'), name: (name || basename(full) || full).slice(0, 80), path: full, createdAt: now() };
    await git.adoptProject(entry);   // records its repository, or that it has none, once; see core/git.mjs
    store.state.projects.push(entry);
    store.save();
    broadcast({ type: 'projects', projects: store.state.projects });
    return entry;
  }
  function removeProject(id) {
    project(id);
    if ([...sessions.values()].some(s => s.meta.projectId === id)) {
      throw new HttpError(409, 'Delete this project\'s sessions first.');
    }
    store.state.projects = store.state.projects.filter(p => p.id !== id);
    store.save();
    broadcast({ type: 'projects', projects: store.state.projects });
  }

  // Only the person can set a check, a setup command, a sandbox or the project's actions, and they are all a project patch may
  // change. This is the one place any of them is written. Nothing in a repository, a session request or an agent's output is read for them.
  async function updateProject(id, patch) {
    const target = project(id);
    const keys = ['check', 'setup', 'sandbox', 'actions'];
    if (!record(patch) || !keys.some(key => key in patch)) throw new HttpError(400, 'Nothing to change.');
    const next = {};   // every setting is validated before any is saved
    if ('check' in patch) next.check = parseCheck(patch.check);
    if ('setup' in patch) next.setup = parseSetup(patch.setup);
    if ('sandbox' in patch) next.sandbox = parseSandbox(patch.sandbox);
    if ('actions' in patch) next.actions = parseActions(patch.actions);
    for (const [key, value] of Object.entries(next)) if (value) target[key] = value; else delete target[key];
    store.save();
    broadcast({ type: 'projects', projects: store.state.projects });
    // A program that is running for an action that was removed, or whose program, arguments or kind changed, is not the project's
    // action any more: it is ended, in every session of the project, and waited for.
    if ('actions' in next) await actions.stopStale([...sessions.values()].filter(session => session.meta.projectId === id));
    return target;
  }

  async function createSessions({ projectId, agents, mode, isolate, prompt, title, automationId, issue }) {
    const target = project(projectId);
    const linked = checkIssue(issue, { jiraSite: store.state.settings.integrations?.jira?.site });   // the issue the session was started from, if any
    if (!Array.isArray(agents) || !agents.length || agents.length > 8) throw new HttpError(400, 'Choose between one and eight agents.');
    if (!MODES.includes(mode)) throw new HttpError(400, 'Unknown permission mode.');
    if (!isDirectory(target.path)) throw new HttpError(409, 'The project folder is missing.');
    for (const agent of agents) {
      const provider = providers.get(agent.provider);
      if (!provider) throw new HttpError(400, 'Unknown agent ' + agent.provider + '.');
      if (!provider.available) throw new HttpError(409, provider.label + ' is not installed or not configured on this machine.');
    }
    const info = await git.repoInfo(target.path);
    const wantIsolation = !!isolate || agents.length > 1;
    if (wantIsolation && !(info.git && info.head)) {
      if (agents.length > 1) throw new HttpError(409, 'Running several agents side by side needs a Git repository with at least one commit, so each agent gets its own worktree.');
      throw new HttpError(409, 'Worktree isolation needs a Git repository with at least one commit.');
    }
    const groupId = agents.length > 1 ? newId('g_') : undefined;
    const label = title || (prompt ? titleFrom(prompt) : 'New session');
    const setup = target.setup;   // read once, so every candidate is prepared the same way
    const created = [];
    for (const agent of agents) {
      const id = newId('s_');
      const meta = {
        id, projectId, title: label, titled: !!(title || prompt), provider: agent.provider, model: agent.model || '',
        mode, status: 'idle', cwd: target.path, groupId, automationId, ...(linked ? { issue: linked } : {}), createdAt: now(), updatedAt: now(),
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
      };
      if (wantIsolation) {
        const path = join(store.worktreesDir, projectId, id);
        const branch = 'sutra/' + slug(label) + '-' + id.slice(-5);
        mkdirSync(join(store.worktreesDir, projectId), { recursive: true });
        creating.add(path);   // so a cleanup does not take the half-built folder for a leftover
        try { await git.addWorktree(info.root, path, branch, info.head); } catch (error) { creating.delete(path); throw error; }
        meta.worktree = { path, branch, base: info.head, baseBranch: info.branch, repo: info.root };
        meta.cwd = join(path, within(info.root, target.path));
      } else if (info.git) {
        meta.baseHead = info.head || undefined;
      }
      const session = runtime(meta);
      session.items = [];
      sessions.set(id, session);
      if (meta.worktree) creating.delete(meta.worktree.path);
      store.saveMeta(meta);
      broadcast({ type: 'session', session: meta });
      if (setup && meta.worktree) beginSetup(session, setup);   // the prompt below then waits for it
      created.push(meta);
    }
    if (prompt && prompt.trim()) for (const meta of created) send(meta.id, prompt, undefined, { own: !automationId });   // an automation's prompt is its author's, not the person's words in this session
    return created;
  }

  // A conversation made elsewhere (see core/import.mjs): a session in the project's own folder, with its history as transcript
  // items, and the agent's own session id when the agent can resume it. No worktree: the agent keys its conversations by folder.
  async function importSession({ projectId, provider, mode, title, cwd, items, providerSessionId, model, imported }) {
    const target = project(projectId);
    if (!MODES.includes(mode)) throw new HttpError(400, 'Unknown permission mode.');
    if (!isDirectory(target.path) || !isDirectory(cwd)) throw new HttpError(409, 'The project folder is missing.');
    const info = await git.repoInfo(target.path);
    const id = newId('s_');
    const meta = {
      id, projectId, title: clip(title || 'Imported session', 120), titled: true, provider, model: '', mode, status: 'idle', cwd, createdAt: now(), updatedAt: now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, imported,
      ...(providerSessionId ? { providerSessionId } : {}), ...(model ? { activeModel: model } : {}), ...(info.git ? { baseHead: info.head || undefined } : {})
    };
    const session = runtime(meta);
    session.items = []; session.index = new Map();
    for (const item of items) {
      const made = { ts: now(), seq: ++session.seq, ...item };
      session.items.push(made); session.index.set(made.id, made);
      store.appendItem(id, made);
    }
    sessions.set(id, session);
    store.saveMeta(meta);
    broadcast({ type: 'session', session: meta });
    return meta;
  }

  function updateSession(id, patch) {
    const session = get(id);
    const next = {};
    if (typeof patch.title === 'string' && patch.title.trim()) { next.title = patch.title.trim().slice(0, 120); next.titled = true; }
    if (typeof patch.archived === 'boolean') next.archived = patch.archived;
    if (patch.unread === false) next.unread = undefined;
    if (typeof patch.model === 'string' && patch.model !== session.meta.model) {
      next.model = patch.model.slice(0, 120);
      if (session.driver?.setModel) session.driver.setModel(next.model); else if (!session.busy) closeDriver(session);
    }
    if (patch.mode !== undefined && patch.mode !== session.meta.mode) {
      if (!MODES.includes(patch.mode)) throw new HttpError(400, 'Unknown permission mode.');
      next.mode = patch.mode;
      if (session.driver?.setMode) session.driver.setMode(next.mode); else if (!session.busy) closeDriver(session);
    }
    touch(session, next);
    return session.meta;
  }

  async function deleteSession(id) {
    const session = get(id);
    publishing(session);
    if (session.restoring) throw new HttpError(409, 'Files are being restored in this session. Try again when that is done.');
    session.removing = true;
    session.stopping = true;
    session.queue.length = 0;
    session.redirect = null;
    cancelPermissions(session);
    try {
      await Promise.all([closeDriver(session), checks.stop(session), commands.stop(session), terminals.stopSession(session.meta.id), leaveSetup(session), actions.stopSession(session)]);
      const tree = session.meta.worktree;
      if (tree && !tree.removed) await git.removeWorktree(tree.repo, tree.path, tree.branch);
      await checkpoints.drop(session.meta, { forget: true });
    } catch (error) {
      session.removing = false;   // the session stays, and can be deleted again once the folder is free
      throw new HttpError(409, error.message);
    }
    session.gone = true;
    sessions.delete(id);
    store.removeSession(id);
    broadcast({ type: 'session.deleted', sessionId: id });
  }

  async function sessionDiff(id) {
    const { meta } = get(id);
    if (meta.worktree?.removed || !isDirectory(meta.cwd)) return { git: false, files: [], additions: 0, deletions: 0, removed: true };
    const result = await git.diff(meta.worktree ? meta.worktree.path : meta.cwd, meta.worktree?.base || meta.baseHead);
    return { ...result, worktree: meta.worktree ? { branch: meta.worktree.branch, baseBranch: meta.worktree.baseBranch, merged: !!meta.worktree.merged, update: await update.summary(get(id)) } : null };
  }

  async function gitAction(id, { action, message }) {
    const session = get(id);
    const meta = session.meta;
    leaving(session);
    publishing(session);
    if (action !== 'discard' || (session.busy && !session.preparing)) resting(session);   // a worktree can be discarded while it is still being set up, or while setup waits for an answer
    // A check may be writing files at this moment; committing or merging now would take them along.
    if (action !== 'discard' && checks.running(session)) throw new HttpError(409, 'Wait for the check to finish, or stop it first.');
    if (action !== 'discard' && commands.running(session)) throw new HttpError(409, COMMAND_WAIT);
    if (action !== 'discard' && actions.writing(session)) throw new HttpError(409, ACTION_WAIT);
    if (action !== 'discard') update.unfinished(session);   // a merge from the base branch has stopped on conflicts
    const tree = meta.worktree;
    const note = typeof message === 'string' && message.trim() ? message.trim().slice(0, 2000) : meta.title;
    if (tree?.removed) throw new HttpError(409, 'This session is closed because its worktree was removed.');
    try {
      if (action === 'commit') {
        const result = await git.commitAll(tree ? tree.path : meta.cwd, note);
        emitter(session).info(result.committed ? 'Committed the changes: ' + note : 'Nothing to commit.');
        return result;
      }
      if (!tree || tree.removed) throw new HttpError(409, 'This session has no worktree.');
      if (action === 'merge') {
        // The button says where the work will land, so refuse if the project has moved to another branch since.
        const current = (await git.repoInfo(tree.repo)).branch;
        if (tree.baseBranch && current && current !== tree.baseBranch) {
          throw new HttpError(409, 'The project is on ' + current + ' now. Switch it back to ' + tree.baseBranch + ' to merge this session, or merge ' + tree.branch + ' by hand.');
        }
        await git.commitAll(tree.path, note);
        const release = update.lockRepo(tree.repo);   // a revert, or another session's merge, is not running in the project at the same time
        try {
          const headBefore = (await git.repoInfo(tree.repo)).head;
          const result = await git.mergeBranch(tree.repo, tree.branch);
          // Remember where the branch stood, so work done after the merge can be told apart from what was merged.
          const mergedAt = (await git.repoInfo(tree.path)).head || undefined;
          // "Revert this merge" needs the merge commit; "Already up to date" makes none, and the head is then somebody else's.
          const mergeCommit = await update.mergeCommitOf(tree.repo, headBefore, result.head, mergedAt);
          touch(session, { worktree: { ...tree, merged: true, mergedAt, ...(mergeCommit ? { mergeCommit, mergedTip: mergedAt, reverted: undefined } : {}) } });
          emitter(session).info('Merged ' + tree.branch + ' into ' + (tree.baseBranch || 'the project') + '.');
          return result;
        } finally { release(); }
      }
      if (action === 'discard') {
        session.removing = true;
        try {
          await Promise.all([closeDriver(session), checks.stop(session), commands.stop(session), terminals.stopSession(session.meta.id), leaveSetup(session), actions.stopSession(session)]);
          await git.removeWorktree(tree.repo, tree.path, tree.merged ? null : tree.branch);
          await checkpoints.drop(meta);
        } finally { session.removing = false; }
        touch(session, { worktree: { ...tree, removed: true }, closed: true, archived: true });
        emitter(session).info(tree.merged ? 'Removed the worktree. The merged branch ' + tree.branch + ' was kept.' : 'Removed the worktree and its branch.');
        return { discarded: true };
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, error.message);
    }
    throw new HttpError(400, 'Unknown action.');
  }


  // ---- comparing, handing over and exporting -----------------------------------
  // A pick is a saved preference. It applies, merges and commits nothing.
  function pick(id, picked) {
    const session = get(id);
    if (typeof picked !== 'boolean') throw new HttpError(400, 'Send picked as true or false.');
    const group = session.meta.groupId;
    if (!group) throw new HttpError(409, 'Only sessions that were run side by side can be picked.');
    if (session.meta.teamRole === 'lead') throw new HttpError(409, 'The lead of a team is not a result to pick. Pick one of the team\'s workers instead.');
    if (picked) for (const other of sessions.values()) if (other !== session && other.meta.groupId === group && other.meta.picked) touch(other, { picked: undefined });
    touch(session, { picked: picked || undefined });
    return session.meta;
  }

  // The folder holding a session's changes, or a refusal that says why there is none.
  function changesOf(session) {
    const { meta } = session;
    leaving(session);
    const tree = meta.worktree;
    if (!tree || tree.removed || meta.closed || !isDirectory(tree.path)) throw new HttpError(409, 'This session has no worktree on disk, so there is no patch to make. Only sessions that ran in their own worktree can be handed over or exported.');
    return tree;
  }

  async function patchOf(id) {
    const session = get(id);
    const tree = changesOf(session);
    update.unfinished(session);   // the files hold conflict markers
    const patch = await snapshotPatch(tree.path, tree.base, tree.repo);
    return { session, tree, ...patch, name: patchName(session.meta) };
  }

  async function patch(id) {
    const { bytes, name } = await patchOf(id);
    if (!bytes.length) throw new HttpError(409, 'This session has no changes to export yet.');
    return { bytes, name };
  }

  // What a reviewer needs to check a patch they were sent, and nothing that says what it is about.
  async function brief(id) {
    const { session, tree, bytes, name, files, additions, deletions } = await patchOf(id);
    if (!bytes.length) throw new HttpError(409, 'This session has no changes to describe yet.');
    const digest = sha256(bytes), last = session.meta.check;
    // A result only counts for the changes it was run against.
    const check = !last ? null : { status: last.status === 'running' || last.digest === digest ? last.status : 'outdated', exitCode: last.exitCode, startedAt: last.startedAt, finishedAt: last.finishedAt };
    return { base: tree.base, filename: name, sha256: digest, bytes: bytes.length, files, additions, deletions, check };
  }

  const PREAMBLE = 'A previous candidate\'s changes are already applied in this folder, uncommitted. Review them and build on them instead of starting over.';
  const REVIEW = 'Review these changes and fix any problems you find.';

  async function handoff(id, { provider, model, mode, prompt } = {}) {
    const source = get(id);
    const meta = source.meta;
    publishing(source);
    resting(source);
    update.unfinished(source);
    if (commands.running(source)) throw new HttpError(409, COMMAND_WAIT);   // the snapshot of the worktree would take half-written files
    if (actions.writing(source)) throw new HttpError(409, ACTION_WAIT);
    const tree = changesOf(source);
    const agent = providers.get(provider);
    if (typeof provider !== 'string' || !agent) throw new HttpError(400, 'Choose an agent to hand this over to.');
    if (!agent.available) throw new HttpError(409, agent.label + ' is not installed or not configured on this machine.');
    if (mode !== undefined && !MODES.includes(mode)) throw new HttpError(400, 'Unknown permission mode.');
    if (model !== undefined && typeof model !== 'string') throw new HttpError(400, 'The model must be text.');
    if (prompt !== undefined && typeof prompt !== 'string') throw new HttpError(400, 'The prompt must be text.');
    const message = PREAMBLE + '\n\n' + (prompt && prompt.trim() ? prompt.trim() : REVIEW);
    if (message.length > 400000) throw new HttpError(413, 'That message is too long.');
    if (!isDirectory(project(meta.projectId).path)) throw new HttpError(409, 'The project folder is missing.');
    const { bytes } = await snapshotPatch(tree.path, tree.base, tree.repo);
    if (!bytes.length) throw new HttpError(409, 'This session has no changes to hand over yet.');
    publishing(source);
    resting(source);

    // A hand-off from a team's session is an ordinary session: it does not join the team's group, which is no comparison.
    const groupId = meta.teamId ? undefined : meta.groupId || newId('g_');
    let created;
    try {
      created = await branchSession({ projectId: meta.projectId, tree, title: meta.title, provider, model, mode: mode || meta.mode, patches: [bytes], extra: { groupId, parentId: meta.id }, person: true });   // the person clicked Hand off
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(409, 'The changes could not be applied to a fresh copy, so nothing was created: ' + error.message);
    }
    if (groupId && !meta.groupId) touch(source, { groupId });
    send(created.id, message);
    return created;
  }

  // A new session in a fresh worktree of `tree.repo` at `tree.base`, with `patches` applied in order as uncommitted work.
  // Used by hand-offs and by team workers (core/team.mjs). If a patch does not apply, nothing is left behind and the
  // error carries `patchIndex`, the position of the patch that failed.
  // Setup starts by itself only in a worktree that holds nothing but the project's own commit, or the changes of a candidate the person
  // chose to hand over (`person`). With changes an agent made applied and no person starting it in this step (a team's worker started
  // after another), the session waits for the person's answer instead: setup would run what the other agent wrote.
  async function branchSession({ projectId, tree, title, provider, model, mode, patches = [], extra = {}, person = false }) {
    const target = project(projectId);
    if (!isDirectory(target.path)) throw new HttpError(409, 'The project folder is missing.');
    const id = newId('s_');
    const path = join(store.worktreesDir, projectId, id);
    const branch = 'sutra/' + slug(title) + '-' + id.slice(-5);
    mkdirSync(join(store.worktreesDir, projectId), { recursive: true });
    creating.add(path);   // so a cleanup does not take the half-built folder for a leftover
    try {
      await git.addWorktree(tree.repo, path, branch, tree.base);
      for (const [index, bytes] of patches.entries()) {
        try { await applyPatch(path, bytes); } catch (error) { throw Object.assign(error, { patchIndex: index }); }
      }
    } catch (error) {
      // Leave nothing half-made: no folder, no branch, and the folder is no longer "being created".
      await git.removeWorktree(tree.repo, path, branch).catch(() => {});
      creating.delete(path);
      throw error;
    }
    const created = {
      id, projectId, title, titled: true, provider, model: (model || '').trim().slice(0, 120),
      mode, status: 'idle', cwd: join(path, within(tree.repo, target.path)), ...extra,
      createdAt: now(), updatedAt: now(), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 },
      worktree: { path, branch, base: tree.base, baseBranch: tree.baseBranch, repo: tree.repo }
    };
    const session = runtime(created);
    session.items = [];
    sessions.set(id, session);
    creating.delete(path);
    store.saveMeta(created);
    broadcast({ type: 'session', session: created });
    if (target.setup && patches.length && !person) holdSetup(session, target.setup);
    else if (target.setup) beginSetup(session, target.setup);   // on the files as handed over; its first message waits for it
    return created;
  }

  // Comments on diff lines, publishing a branch, and the pull request's status; see core/comments.mjs, publish.mjs, pull.mjs.
  const review = {
    ...createComments({ store, get, leaving, diff: sessionDiff, send }),
    ...createPublish({ get, leaving, checks, touch, diff: sessionDiff, note: (session, text) => emitter(session).info(text) }),
    ...createPull({ get })
  };
  const publish = review.publish;   // publish.mjs only knows about checks
  review.publish = async (id, body) => {
    update.unfinished(get(id));
    if (commands.running(get(id))) throw new HttpError(409, COMMAND_WAIT);
    if (actions.writing(get(id))) throw new HttpError(409, ACTION_WAIT);
    return publish(id, body);
  };
  // Creating and merging the pull request, and the optional follow-up; see core/pull-write.mjs.
  Object.assign(review, createPullWrite({ store, get, leaving, touch, pull: review.pull, publish: review.publish, send, followMs, note: (session, text) => emitter(session).info(text) }));
  for (const name of ['pullCreate', 'pullMerge']) { const inner = review[name]; review[name] = (id, body) => { update.unfinished(get(id)); return inner(id, body); }; }
  // Draft a commit message or pull request text with a model connection, on a click; see core/draft.mjs.
  Object.assign(review, createDraft({ store, get, items: id => load(get(id)), diff: sessionDiff, touch, note: (session, text) => emitter(session).info(text) }));
  review.followStart(() => sessions.values());
  // Updating the session's branch from the base branch, resolving conflicts, and undoing a merge; see core/update.mjs.
  // It writes to the session's folder, so it is refused whenever a commit or a merge would be.
  const update = createUpdate({
    store, get, leaving, touch, checkpoints, send: (id, text) => send(id, text), note: (session, text) => emitter(session).info(text),
    rest(session) {
      leaving(session);
      publishing(session);
      resting(session);
      if (checks.running(session)) throw new HttpError(409, 'Wait for the check to finish, or stop it first.');
      if (commands.running(session)) throw new HttpError(409, COMMAND_WAIT);
      if (actions.writing(session)) throw new HttpError(409, ACTION_WAIT);
    }
  });

  return {
    sandbox,
    commandRunning: id => { const found = sessions.get(id); return !!found && commands.running(found); },
    update: { status: update.status, start: update.start, abort: update.abort, ask: update.ask, resolve: update.resolve, finish: update.finish, revert: update.revert, lockRepo: update.lockRepo },
    checkpoints: { overview: checkpoints.overview, diff: checkpoints.diff, restore: checkpoints.restore },
    review, terminals, files, commands: { start: (id, line) => { if (get(id).publishing) throw new HttpError(409, 'This session\'s branch is being published. Wait for it to finish.'); return commands.start(id, line); }, state: commands.state, stop: id => commands.stop(get(id)).then(() => commands.state(id)) },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    broadcast,
    sessions: () => [...sessions.values()].map(s => s.meta),
    pendingWorktrees: () => [...creating],
    session(id) { const s = get(id); return { session: s.meta, items: load(s) }; },
    addSecret: value => { if (typeof value === 'string' && value.length >= 4) launchSecrets.add(value); terminals.addSecret(value); },
    addProject, removeProject, updateProject, createSessions, importSession, updateSession, deleteSession,
    send, interrupt, steer,
    answer(id, permissionId, decision) { settlePermission(get(id), permissionId, decision); },
    diff: sessionDiff, gitAction,
    pick, handoff, patch, brief, branchSession,
    fork: fork.fork, switchAgent: fork.switchAgent,
    setTeamServer(fn) { teamServer = fn; },
    startCheck, stopCheck, checkOutput: id => { const session = get(id); return { check: session.meta.check || null, output: checks.output(session) }; },
    actions: { list: id => actions.list(get(id)), one: (id, actionId) => actions.one(get(id), actionId), start: startAction, stop: stopAction },
    actionRunning: id => { const found = sessions.get(id); return !!found && actions.anyRunning(found); },
    setupAction, stopSetup, setupOutput: id => { const session = get(id); return { setup: session.meta.setup || null, output: plain(setups.output(session)) }; },
    // Settles once every agent has gone.
    shutdown() {
      shutDown = true;
      const closing = [];
      closing.push(review.followStop());   // a follow-up round that is running ends its program before the folders can go
      closing.push(sandbox.stopAll());
      for (const session of sessions.values()) {
        session.stopping = true;
        if (session.busy) { session.meta.status = 'idle'; store.saveMeta(session.meta); }
        flush(session);
        closing.push(Promise.resolve(session.starting).catch(() => {}), Promise.resolve(session.opening).catch(() => {}), closeDriver(session), checks.stop(session), commands.stop(session), terminals.stopSession(session.meta.id), leaveSetup(session), actions.stopSession(session));
      }
      store.flush();
      return Promise.all(closing).finally(() => { shutDown = false; });   // reset: a test shuts the hub down and uses it again
    }
  };
}
