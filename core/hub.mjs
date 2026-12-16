import { mkdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createChecks, parseCheck } from './checks.mjs';
import * as git from './git.mjs';
import { enabledServers } from './mcp.mjs';
import { applyPatch, patchName, sha256, snapshotPatch } from './patch.mjs';
import { createSetups, parseSetup, setupUnsettled } from './setup.mjs';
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

export function createHub({ store, providers }) {
  const listeners = new Set();
  const sessions = new Map();   // id -> runtime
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
    sessions.set(meta.id, runtime(meta));
  }

  function runtime(meta) {
    return { meta, items: null, index: new Map(), driver: null, queue: [], permissions: new Map(), dirty: new Set(), busy: false, stopping: false, seq: 0 };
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
      for (const item of session.items) if (item.queued) { item.queued = false; item.dropped = true; }
    }
    return session.items;
  }
  function touch(session, patch = {}) {
    Object.assign(session.meta, patch, { updatedAt: now() });
    if (session.gone) return;   // a turn can end after its session was deleted: nothing is written or announced for it
    store.saveMeta(session.meta);
    broadcast({ type: 'session', session: session.meta });
  }
  const checks = createChecks({ store, touch });
  const setups = createSetups({ store, touch });
  function project(id) {
    const found = store.state.projects.find(p => p.id === id);
    if (!found) throw new HttpError(404, 'That project no longer exists.');
    return found;
  }

  // ---- transcript ---------------------------------------------------------
  function upsert(session, item, { persist = true } = {}) {
    load(session);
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
  function requestPermission(session, request) {
    return new Promise(resolvePermission => {
      const id = newId('p_');
      const item = upsert(session, { id, type: 'permission', status: 'pending', ...request });
      session.permissions.set(id, { item, resolve: resolvePermission });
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
    pending.resolve({ allow, always: decision.decision === 'always', answers: decision.answers, message: decision.message, cancelled: !!decision.cancelled });
  }
  function cancelPermissions(session) {
    for (const id of [...session.permissions.keys()]) settlePermission(session, id, { decision: 'deny', cancelled: true });
  }

  // ---- turns --------------------------------------------------------------
  function context(session) {
    const meta = session.meta;
    return {
      session: meta,
      cwd: meta.cwd,
      mode: meta.mode,
      model: meta.model,
      settings: store.state.settings,
      dataDir: store.sessionDir(meta.id),
      home: store.root,
      mcpServers: store.state.settings.shareMcp ? enabledServers(store.manifestPath) : new Map(),
      emit: emitter(session),
      requestPermission: request => requestPermission(session, request),
      cancelPermission(toolId) {
        for (const [id, pending] of session.permissions) {
          if (pending.item.toolId === toolId) settlePermission(session, id, { decision: 'deny', cancelled: true });
        }
      }
    };
  }

  async function runTurn(session, text, userItemId) {
    session.busy = true;
    session.stopping = false;
    touch(session, { status: 'running', note: undefined, lastError: undefined });
    if (userItemId) upsert(session, { id: userItemId, queued: false });
    let failed = null;
    try {
      await checks.stop(session);   // the agent is about to change the files the check is reading
      leaving(session);
      if (session.meta.check) { checks.forget(session); touch(session, { check: undefined }); }   // its result was for the files as they were
      if (!isDirectory(session.meta.cwd)) throw new Error('The working folder ' + session.meta.cwd + ' no longer exists.');
      if (!session.driver) {
        const driver = await providers.open(session.meta.provider, context(session));
        // The session may have been deleted while the agent was starting. Nothing else would ever stop it.
        if (session.removing || session.gone) { try { await driver.close(); } catch { /* already gone */ } leaving(session); }
        session.driver = driver;
      }
      await session.driver.send(text);
    } catch (error) {
      if (!session.stopping) failed = error;
    }
    cancelPermissions(session);
    for (const item of load(session)) {
      if (item.type === 'tool' && (item.status === 'running' || item.status === 'pending')) { item.status = 'cancelled'; session.dirty.add(item.id); broadcast({ type: 'item', sessionId: session.meta.id, item }); }
      if (item.streaming) { item.streaming = false; session.dirty.add(item.id); broadcast({ type: 'item', sessionId: session.meta.id, item }); }
    }
    flush(session);
    if (failed) emitter(session).error(failed.message || String(failed));
    else if (session.stopping) emitter(session).info('Stopped.');
    session.busy = false;
    const next = session.stopping ? null : session.queue.shift();
    if (session.stopping) {
      for (const queued of session.queue.splice(0)) upsert(session, { id: queued.id, queued: false, dropped: true });
    }
    touch(session, { status: failed ? 'error' : 'idle', pending: 0, lastError: failed ? clip(failed.message, 300) : undefined,
      unread: !failed || undefined });
    broadcast({ type: 'turn', sessionId: session.meta.id, ok: !failed });
    if (next) runTurn(session, next.text, next.id);
    else if (!failed && !session.stopping) autoCheck(session);
  }

  // A session whose folder is being removed takes no new work: an agent or a check started now would
  // sit in that folder, and nothing would stop it once the session is gone.
  function leaving(session) {
    if (session.removing || session.gone) throw new HttpError(409, 'This session is being removed.');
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
      try { digest = sha256((await snapshotPatch(tree.path, tree.base)).bytes); } catch { /* unknown: a brief will then call the result outdated */ }
    }
    if (session.busy || session.removing || session.gone || session.meta.closed || checks.running(session) || !isDirectory(session.meta.cwd)) return false;
    checks.start(session, check, { digest });
    return true;
  }
  async function startCheck(id) {
    const session = get(id);
    const check = project(session.meta.projectId).check;
    leaving(session);
    resting(session);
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
    if (next) runTurn(session, next.text, next.id);
    else touch(session, { status: 'idle' });
  }
  // Leaves the setup phase without sending anything. Settles once the setup program has gone: until
  // then Windows will not let its folder be removed. Callers set `stopping` or `removing` first.
  function leaveSetup(session) {
    if (session.preparing && !setups.running(session)) endSetup(session, false);   // it was waiting for an answer
    return setups.stop(session);   // a running one ends the phase itself, as soon as its program has gone
  }
  // Refuses work that needs the session at rest, and says what it is busy with.
  function resting(session) {
    if (!session.busy) return;
    throw new HttpError(409, !session.preparing ? 'Wait for the agent to finish, or stop it first.'
      : setups.running(session) ? 'Wait for setup to finish, or stop it first.' : 'Setup did not finish. Run it again or continue without it first.');
  }

  // The person's answer to a setup that did not finish: run it again, or let the agent start without it.
  function setupAction(id, { action } = {}) {
    const session = get(id);
    const { meta } = session;
    leaving(session);
    if (action !== 'retry' && action !== 'continue') throw new HttpError(400, 'Send action as "retry" or "continue".');
    if (setups.running(session)) throw new HttpError(409, action === 'retry' ? 'Setup is already running.' : 'Setup is still running. Stop it first.');
    if (!session.preparing) resting(session);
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

  function send(id, text) {
    const session = get(id);
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'Write a message first.');
    if (text.length > 400000) throw new HttpError(413, 'That message is too long.');
    if (session.meta.closed) throw new HttpError(409, 'This session is closed because its worktree was removed.');
    leaving(session);
    const itemId = newId('u_');
    if (!session.meta.titled) touch(session, { title: titleFrom(text), titled: true });
    const hold = !session.busy && setupUnsettled(session.meta);   // an earlier setup still needs the person's answer
    if (session.busy || hold) {
      upsert(session, { id: itemId, type: 'user', text, queued: true, ...(hold || session.preparing ? { heldFor: 'setup' } : {}) });
      session.queue.push({ id: itemId, text });
      if (hold) awaitSetup(session);
      return session.meta;
    }
    upsert(session, { id: itemId, type: 'user', text });
    checks.stop(session);   // runTurn waits for it to be gone
    runTurn(session, text);
    return session.meta;
  }

  async function interrupt(id) {
    const session = get(id);
    if (!session.busy) return session.meta;
    session.stopping = true;
    if (session.preparing) { await leaveSetup(session); return session.meta; }
    cancelPermissions(session);
    try { await session.driver?.interrupt(); } catch { /* the driver is already gone */ }
    return session.meta;
  }

  // Settles once the agent's processes have gone, or after a few seconds if one will not leave.
  // Callers that remove the session folder wait for this: Windows keeps a folder that a process is using.
  function closeDriver(session) {
    const driver = session.driver;
    session.driver = null;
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
    const info = await git.repoInfo(full);
    const entry = { id: newId('pr_'), name: (name || basename(full) || full).slice(0, 80), path: full, git: info.git, createdAt: now() };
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

  // Only the person can set a check or a setup command, and they are all a project patch may change.
  // This is the one place either is written. Nothing in a repository, a session request or an agent's
  // output is read for them.
  function updateProject(id, patch) {
    const target = project(id);
    if (!record(patch) || !('check' in patch || 'setup' in patch)) throw new HttpError(400, 'Nothing to change.');
    const next = {};   // both are validated before either is saved
    if ('check' in patch) next.check = parseCheck(patch.check);
    if ('setup' in patch) next.setup = parseSetup(patch.setup);
    for (const [key, value] of Object.entries(next)) if (value) target[key] = value; else delete target[key];
    store.save();
    broadcast({ type: 'projects', projects: store.state.projects });
    return target;
  }

  async function createSessions({ projectId, agents, mode, isolate, prompt, title, automationId }) {
    const target = project(projectId);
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
        mode, status: 'idle', cwd: target.path, groupId, automationId, createdAt: now(), updatedAt: now(),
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
    if (prompt && prompt.trim()) for (const meta of created) send(meta.id, prompt);
    return created;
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
    session.removing = true;
    session.stopping = true;
    session.queue.length = 0;
    cancelPermissions(session);
    try {
      await Promise.all([closeDriver(session), checks.stop(session), leaveSetup(session)]);
      const tree = session.meta.worktree;
      if (tree && !tree.removed) await git.removeWorktree(tree.repo, tree.path, tree.branch);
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
    return { ...result, worktree: meta.worktree ? { branch: meta.worktree.branch, baseBranch: meta.worktree.baseBranch, merged: !!meta.worktree.merged } : null };
  }

  async function gitAction(id, { action, message }) {
    const session = get(id);
    const meta = session.meta;
    leaving(session);
    if (!(action === 'discard' && session.preparing)) resting(session);   // a worktree can be discarded while it is still being set up
    // A check may be writing files at this moment; committing or merging now would take them along.
    if (action !== 'discard' && checks.running(session)) throw new HttpError(409, 'Wait for the check to finish, or stop it first.');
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
        const result = await git.mergeBranch(tree.repo, tree.branch);
        // Remember where the branch stood, so work done after the merge can be told apart from what was merged.
        const mergedAt = (await git.repoInfo(tree.path)).head || undefined;
        touch(session, { worktree: { ...tree, merged: true, mergedAt } });
        emitter(session).info('Merged ' + tree.branch + ' into ' + (tree.baseBranch || 'the project') + '.');
        return result;
      }
      if (action === 'discard') {
        session.removing = true;
        try {
          await Promise.all([closeDriver(session), checks.stop(session), leaveSetup(session)]);
          await git.removeWorktree(tree.repo, tree.path, tree.merged ? null : tree.branch);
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
    const patch = await snapshotPatch(tree.path, tree.base);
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
    resting(source);
    const tree = changesOf(source);
    const agent = providers.get(provider);
    if (typeof provider !== 'string' || !agent) throw new HttpError(400, 'Choose an agent to hand this over to.');
    if (!agent.available) throw new HttpError(409, agent.label + ' is not installed or not configured on this machine.');
    if (mode !== undefined && !MODES.includes(mode)) throw new HttpError(400, 'Unknown permission mode.');
    if (model !== undefined && typeof model !== 'string') throw new HttpError(400, 'The model must be text.');
    if (prompt !== undefined && typeof prompt !== 'string') throw new HttpError(400, 'The prompt must be text.');
    const message = PREAMBLE + '\n\n' + (prompt && prompt.trim() ? prompt.trim() : REVIEW);
    if (message.length > 400000) throw new HttpError(413, 'That message is too long.');
    const target = project(meta.projectId);
    if (!isDirectory(target.path)) throw new HttpError(409, 'The project folder is missing.');
    const { bytes } = await snapshotPatch(tree.path, tree.base);
    if (!bytes.length) throw new HttpError(409, 'This session has no changes to hand over yet.');
    resting(source);

    const newSessionId = newId('s_');
    const path = join(store.worktreesDir, meta.projectId, newSessionId);
    const branch = 'sutra/' + slug(meta.title) + '-' + newSessionId.slice(-5);
    mkdirSync(join(store.worktreesDir, meta.projectId), { recursive: true });
    creating.add(path);   // so a cleanup does not take the half-built folder for a leftover
    try {
      await git.addWorktree(tree.repo, path, branch, tree.base);
      await applyPatch(path, bytes);
    } catch (error) {
      // Leave nothing half-made: no folder, no branch, and the folder is no longer "being created".
      await git.removeWorktree(tree.repo, path, branch).catch(() => {});
      creating.delete(path);
      throw error instanceof HttpError ? error : new HttpError(409, 'The changes could not be applied to a fresh copy, so nothing was created: ' + error.message);
    }

    const groupId = meta.groupId || newId('g_');
    const created = {
      id: newSessionId, projectId: meta.projectId, title: meta.title, titled: true, provider, model: (model || '').trim().slice(0, 120),
      mode: mode || meta.mode, status: 'idle', cwd: join(path, within(tree.repo, target.path)), groupId, parentId: meta.id,
      createdAt: now(), updatedAt: now(), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 },
      worktree: { path, branch, base: tree.base, baseBranch: tree.baseBranch, repo: tree.repo }
    };
    const session = runtime(created);
    session.items = [];
    sessions.set(newSessionId, session);
    creating.delete(path);
    store.saveMeta(created);
    if (!meta.groupId) touch(source, { groupId });
    broadcast({ type: 'session', session: created });
    if (target.setup) beginSetup(session, target.setup);   // on the files as handed over; the message below waits for it
    send(newSessionId, message);
    return created;
  }

  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    broadcast,
    sessions: () => [...sessions.values()].map(s => s.meta),
    pendingWorktrees: () => [...creating],
    session(id) { const s = get(id); return { session: s.meta, items: load(s) }; },
    addProject, removeProject, updateProject, createSessions, updateSession, deleteSession,
    send, interrupt,
    answer(id, permissionId, decision) { settlePermission(get(id), permissionId, decision); },
    diff: sessionDiff, gitAction,
    pick, handoff, patch, brief,
    startCheck, stopCheck, checkOutput: id => { const session = get(id); return { check: session.meta.check || null, output: checks.output(session) }; },
    setupAction, stopSetup, setupOutput: id => { const session = get(id); return { setup: session.meta.setup || null, output: setups.output(session) }; },
    // Settles once every agent has gone.
    shutdown() {
      const closing = [];
      for (const session of sessions.values()) {
        session.stopping = true;
        if (session.busy) { session.meta.status = 'idle'; store.saveMeta(session.meta); }
        flush(session);
        closing.push(closeDriver(session), checks.stop(session), leaveSetup(session));
      }
      store.flush();
      return Promise.all(closing);
    }
  };
}
