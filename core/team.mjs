import { randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { savedKeys } from './export.mjs';
import * as git from './git.mjs';
import { MODES } from './hub.mjs';
import { snapshotPatch } from './patch.mjs';
import { isLoopbackAddress } from './remote.mjs';
import { addLiveSecret, redact } from './secrets.mjs';
import { setupUnsettled } from './setup.mjs';
import { nameOf } from './sutra/subagents.mjs';
import { limitReason, parseLimits } from './usage.mjs';
import { HttpError, clip, newId, now, record, titleFrom } from './util.mjs';

// Team runs: one agent (the lead) starts other sessions (workers), watches them and reads their results through
// six MCP tools. The tools are a small program (cli/team-mcp.mjs) that the app adds to the lead's session only.
// It reaches the app over loopback with a capability made for that one team: a random secret kept in memory here
// and never saved to state.json. While the team lives it is also one of the values removed wherever saved keys
// are removed (core/secrets.mjs): transcript items as they are written and sent, exports, search, command output.
// The terminal is exempt: its screen is not read by the app. The capability opens only /api/team-mcp/<team>/<action>,
// and those routes accept nothing else. The lead is not trusted: it may have read a hostile file. Everything it
// sends is checked against what the person chose when the team started; it can start, read, message, wait on and
// stop this team's workers, and nothing more. Workers are ordinary sessions: their permission requests go to the
// person, they count toward usage and the spending limits, and nothing is merged, published or picked by an agent.
// Workers are not given the team tools, but that is a matter of what the app hands them, not a wall: a worker with
// shell access runs as the same user and could find the capability (in the lead's environment) and call the
// tools. What it could then do is bounded by the team's limits: workers in total and at a time, the messages the
// lead may send, the optional spending cap, and the agents and mode the person chose. A team ends by itself when
// the lead is idle and no worker is left running, and then the capability is gone.

const entry = fileURLToPath(new URL('../agentsutra.mjs', import.meta.url));
export const SERVER_NAME = 'agentsutra_team';
export const LIMITS = { concurrent: [3, 8], total: [8, 24], messages: 200, waitSeconds: 100, prompt: 100000, message: 4000, files: 200, agents: 20, goal: 100000 };
export const ACTIONS = ['start_worker', 'list_workers', 'read_worker', 'message_worker', 'wait', 'stop_worker'];
const RANK = { plan: 0, ask: 1, 'auto-edit': 2, full: 3 };   // from the most careful permission mode to the least
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

// Which agents can lead: those whose driver passes MCP servers on to the agent. Every driver does today
// (core/providers: claude --mcp-config, codex -c mcp_servers, ACP session/new, the built-in agent's own client).
const PASSES_MCP = { claude: true, codex: true, acp: true, sutra: true };
export function leadSupport(provider) {
  if (!provider) return { ok: false, reason: 'Unknown agent.' };
  if (!PASSES_MCP[provider.kind]) return { ok: false, reason: 'AgentSutra cannot give this agent MCP servers, so it cannot be given the team tools.' };
  if (!provider.available) return { ok: false, reason: provider.reason || 'Not available on this machine.' };
  return { ok: true, note: provider.kind === 'acp' ? 'Gets the team tools only if the agent starts the MCP servers it is given.' : undefined };
}

const SETTLE_MS = 10000;   // how long the lead must be idle with no worker left running before the team ends
const WORKER_PREFACE = 'This task was written by another agent, the lead of a team the person started in AgentSutra. You work alone in this folder, your own Git worktree. Do not merge, push or publish anything: the person reviews your changes. When you finish, end with a short summary of what you changed and anything left undone.\n\n';
const LEAD_NOTE = 'Message from the team lead:\n\n';

function leadPrompt(team, goal, labels) {
  const agents = team.limits.agents.map(id => id + (labels.get(id) && labels.get(id) !== id ? ' (' + labels.get(id) + ')' : '')).join(', ');
  return 'You are the lead of a team of coding agents that the person started in AgentSutra. You have tools from the MCP server "' + SERVER_NAME + '": start_worker, list_workers, read_worker, message_worker, wait and stop_worker.\n\n' +
    '- Each worker is a separate agent session in its own Git worktree, started from the same commit as your folder. Workers do not see your folder or each other\'s. You see their work only through read_worker.\n' +
    '- Give each worker a self-contained prompt: it has none of this conversation. Use `after` when a worker needs the changes of other workers; it then starts once they have finished, with their changes applied.\n' +
    '- Use wait instead of calling list_workers in a loop.\n' +
    '- You cannot merge, commit to the project, publish or pick a result. The person reviews each worker and decides. Propose; do not claim that anything was merged.\n' +
    '- Workers may use: ' + agents + '. At most ' + team.limits.concurrent + ' at a time and ' + team.limits.total + ' in total. Their permission mode is ' + team.limits.mode + '; their permission requests go to the person. You may send at most ' + team.limits.messages + ' messages to workers' + (team.limits.budgetUsd ? ' and the team\'s reported cost may not pass $' + team.limits.budgetUsd.toFixed(2) : '') + '.\n' +
    '- The team ends when you have finished your turn and no worker is left running. Do not end your turn while a worker you need is still working: call wait.\n' +
    '- When the workers are done, end with a summary for the person: which worker did what, what the results show, and which results you propose to keep.\n\nThe person\'s goal:\n\n' + goal;
}

const int = (value, [fallback, max], label) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new HttpError(400, label + ' must be a whole number from 1 to ' + max + '.');
  return value;
};

export function createTeams({ store, hub, providers, address, settleMs = SETTLE_MS, waitSeconds = LIMITS.waitSeconds }) {
  if (!Array.isArray(store.state.teams)) store.state.teams = [];
  const keys = new Map();        // team id -> capability; in memory only, gone when the app stops
  const unseal = new Map();      // team id -> removes the capability from the values hidden everywhere, see core/secrets.mjs
  const settling = new Map();    // team id -> timer: the lead is idle and no worker is left running
  const seen = new Map();        // session id -> the last status seen, to tell a new turn from a change inside one
  const prompts = new Map();     // worker id -> its prompt, while it waits to start
  const launching = new Map();   // team id -> workers being created right now
  const waiters = new Set();
  const stats = new Map();       // session id -> { at, value }: changed files, worked out again when the session changes

  // A team that was running when the app stopped is shown as stopped. Its workers keep their work.
  let changed = false;
  for (const team of store.state.teams) {
    if (team.status !== 'running') continue;
    team.status = 'stopped';
    team.note = 'The app restarted, which stops a team. Its workers kept their work.';
    team.stoppedAt = now();
    for (const worker of team.workers) if (worker.state === 'waiting' || worker.state === 'launching') { worker.state = 'stopped'; worker.note = 'Not started: the app restarted.'; }
    changed = true;
  }
  if (changed) store.save();

  const grant = team => { const key = randomBytes(32).toString('base64url'); keys.set(team.id, key); unseal.set(team.id, addLiveSecret(key)); };
  const revoke = id => { keys.delete(id); unseal.get(id)?.(); unseal.delete(id); };
  const teamOf = id => store.state.teams.find(team => team.id === id);
  const metaOf = id => id ? hub.sessions().find(meta => meta.id === id) : undefined;
  const save = () => { store.save(); hub.broadcast({ type: 'team' }); };
  // Paths of this computer never go to the lead: only paths inside a worker's own folder, written relative to it.
  const hide = text => {
    let out = redact(String(text ?? ''), ...savedKeys(store));
    for (const team of store.state.teams) if (team.repo) out = out.split(team.repo).join('<project>');
    return out.split(store.root).join('<data folder>');
  };

  // ---- worker states ------------------------------------------------------------------
  function stateOf(worker) {
    if (worker.state === 'waiting' || worker.state === 'launching') return 'waiting_to_start';
    if (!worker.sessionId) return worker.state === 'failed' ? 'failed' : 'stopped';
    const meta = metaOf(worker.sessionId);
    if (!meta) return 'stopped';
    // The project's setup command: running it is not the agent working, and one that did not finish needs the person (only they can retry or skip it).
    if (setupUnsettled(meta)) return meta.setup.status === 'running' ? 'waiting_for_setup' : 'needs_person';
    if (meta.status === 'waiting') return 'needs_person';
    if (meta.status === 'running') return 'working';
    if (meta.status === 'error') return 'failed';
    if (meta.stopped || worker.state === 'stopped') return 'stopped';
    return 'finished';
  }
  const busy = meta => meta?.status === 'running' || meta?.status === 'waiting';
  const inTurn = team => busy(metaOf(team.leadId));
  const spent = team => +[team.leadId, ...team.workers.map(worker => worker.sessionId)].reduce((sum, id) => {
    const cost = metaOf(id)?.usage?.costUsd;
    return sum + (typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : 0);
  }, 0).toFixed(6);
  const active = team => team.workers.filter(worker => ['working', 'needs_person', 'waiting_for_setup'].includes(stateOf(worker))).length + (launching.get(team.id) || 0);
  const noteOf = worker => {
    if (worker.note) return worker.note;
    const meta = worker.sessionId && metaOf(worker.sessionId);
    if (worker.sessionId && !meta) return 'Its session was deleted.';
    if (meta && setupUnsettled(meta) && meta.setup.reason) return meta.setup.reason;
    if (meta?.status === 'error' && meta.lastError) return clip(hide(meta.lastError), 300);
    return undefined;
  };

  async function changes(meta) {
    if (!meta?.worktree || meta.worktree.removed) return null;
    const cached = stats.get(meta.id);
    if (cached && cached.at === meta.updatedAt) return cached.value;
    let value = null;
    try {
      const diff = await hub.diff(meta.id);
      if (diff.git) value = { files: diff.files.map(file => ({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions })), additions: diff.additions, deletions: diff.deletions };
    } catch { /* the folder went away */ }
    stats.set(meta.id, { at: meta.updatedAt, value });
    return value;
  }

  async function summary(team, worker) {
    const found = await changes(metaOf(worker.sessionId));
    return { id: worker.id, title: worker.title, agent: worker.agent, state: stateOf(worker), after: worker.after,
      files: found ? found.files.length : 0, additions: found?.additions || 0, deletions: found?.deletions || 0, note: noteOf(worker) };
  }

  // ---- the lead's MCP server ------------------------------------------------------------
  // Added by the hub to the lead's session only, while its team runs. The app does not hand it to workers.
  hub.setTeamServer(meta => {
    if (meta.teamRole !== 'lead') return null;
    const team = teamOf(meta.teamId);
    if (!team || team.status !== 'running' || team.leadId !== meta.id || !keys.has(team.id)) return null;
    const launch = { command: process.execPath, args: [entry, 'team-mcp'] };
    return { name: SERVER_NAME, ...launch, launch, cwd: dirname(entry), envVars: [], timeoutSec: waitSeconds + 30,
      env: { AGENTSUTRA_TEAM_URL: address(), AGENTSUTRA_TEAM_ID: team.id, AGENTSUTRA_TEAM_KEY: keys.get(team.id) } };
  });

  // ---- starting the team (the person) -------------------------------------------------------
  async function create(body) {
    if (!record(body)) throw new HttpError(400, 'Expected a JSON object.');
    const project = store.state.projects.find(entry => entry.id === body.projectId);
    if (!project) throw new HttpError(404, 'That project no longer exists.');
    const lead = record(body.lead) ? body.lead : {};
    const provider = providers.get(lead.provider);
    const support = leadSupport(provider);
    if (!support.ok) throw new HttpError(409, (provider?.label || 'That agent') + ' cannot lead a team: ' + support.reason);
    if (!MODES.includes(body.mode)) throw new HttpError(400, 'Choose a permission mode for the lead.');
    const workerMode = body.workerMode ?? body.mode;
    if (!MODES.includes(workerMode)) throw new HttpError(400, 'Choose a permission mode for the workers.');
    if (RANK[workerMode] > RANK[body.mode]) throw new HttpError(400, 'Workers cannot have a more permissive mode than the lead. Choose ' + body.mode + ' or a more careful mode for them.');
    if (typeof body.goal !== 'string' || !body.goal.trim()) throw new HttpError(400, 'Write the goal first.');
    if (body.goal.length > LIMITS.goal) throw new HttpError(413, 'That goal is too long.');
    const agents = body.agents === undefined ? [provider.id] : body.agents;
    if (!Array.isArray(agents) || !agents.length || agents.length > LIMITS.agents || agents.some(id => typeof id !== 'string')) throw new HttpError(400, 'Choose the agents workers may use.');
    for (const id of agents) {
      const agent = providers.get(id);
      if (!agent || !agent.available) throw new HttpError(409, (agent?.label || id) + ' is not installed or not configured on this machine.');
    }
    const concurrent = int(body.concurrent, LIMITS.concurrent, 'The most workers at a time');
    const total = int(body.total, LIMITS.total, 'The most workers in total');
    const messages = int(body.messages, [Math.min(3 * total, LIMITS.messages), LIMITS.messages], 'The most messages to workers');
    const budgetUsd = body.budgetUsd === undefined || body.budgetUsd === null || body.budgetUsd === '' ? null : parseLimits({ dailyUsd: body.budgetUsd }).dailyUsd;
    const info = await git.repoInfo(project.path);
    if (!(info.git && info.head)) throw new HttpError(409, 'A team needs a Git repository with at least one commit, so the lead and each worker get their own worktree.');

    const team = {
      id: newId('t_'), projectId: project.id, title: titleFrom(body.goal), goal: clip(body.goal.trim(), 4000), status: 'running', createdAt: now(),
      repo: info.root, base: info.head, baseBranch: info.branch,
      limits: { agents: [...new Set(agents)], concurrent, total: Math.max(total, 1), messages, budgetUsd, mode: workerMode }, messages: 0, workers: []
    };
    store.state.teams.push(team);
    grant(team);
    let meta;
    try {
      meta = await hub.branchSession({ projectId: project.id, tree: { repo: info.root, base: info.head, baseBranch: info.branch }, title: team.title,
        provider: provider.id, model: typeof lead.model === 'string' ? lead.model : '', mode: body.mode, extra: { groupId: team.id, teamId: team.id, teamRole: 'lead' } });
    } catch (error) {
      revoke(team.id);
      store.state.teams = store.state.teams.filter(entry => entry !== team);
      store.save();
      throw error instanceof HttpError ? error : new HttpError(409, error.message);
    }
    team.leadId = meta.id;
    save();
    const labels = new Map(providers.list().map(entry => [entry.id, entry.label]));
    hub.send(meta.id, leadPrompt(team, body.goal.trim(), labels));
    return { team: await view(team), lead: metaOf(meta.id) };
  }

  // ---- what the lead can do ------------------------------------------------------------------
  const only = (body, allowed, tool) => {
    if (!record(body)) throw new HttpError(400, tool + ' takes a JSON object.');
    const extra = Object.keys(body).filter(key => !allowed.includes(key));
    if (extra.length) throw new HttpError(400, tool + ' takes ' + (allowed.length ? allowed.join(', ') : 'nothing') + ', not ' + extra.map(key => nameOf(key)).join(', ') + '.');
  };
  const workerOf = (team, id) => {
    const worker = typeof id === 'string' && team.workers.find(entry => entry.id === id);
    if (!worker) throw new HttpError(404, 'This team has no worker ' + (typeof id === 'string' ? nameOf(id) : 'with that id') + '. Call list_workers to see the ids.');
    return worker;
  };
  const running = team => {
    if (team.status === 'finished') throw new HttpError(409, 'The team has ended. Start a new team to do more.');
    if (team.status !== 'running') throw new HttpError(409, 'The team was stopped.');
  };
  const budget = team => {
    const used = spent(team);
    if (team.limits.budgetUsd && used >= team.limits.budgetUsd) {
      throw new HttpError(409, 'The team\'s spending cap is reached ($' + used.toFixed(2) + ' of $' + team.limits.budgetUsd.toFixed(2) + ' reported). No worker can be started or messaged until the person starts a new team.');
    }
  };
  const spending = () => {
    const reason = limitReason(store.state.settings.limits, hub.sessions(), now());
    if (reason) throw new HttpError(409, reason + ' No worker can be started or messaged until the person raises the limit.');
  };
  const slot = team => {
    if (active(team) >= team.limits.concurrent) throw new HttpError(409, active(team) + ' workers are working, the most the person allows at a time is ' + team.limits.concurrent + '. Call wait, then try again.');
  };

  async function startWorker(team, body) {
    only(body, ['title', 'prompt', 'agent', 'after'], 'start_worker');
    running(team);
    if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'Give the worker a title.');
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new HttpError(400, 'Give the worker a prompt.');
    if (body.prompt.length > LIMITS.prompt) throw new HttpError(413, 'That prompt is too long.');
    const lead = metaOf(team.leadId);
    const agent = body.agent === undefined ? (team.limits.agents.includes(lead?.provider) ? lead.provider : team.limits.agents[0]) : body.agent;
    if (typeof agent !== 'string' || !team.limits.agents.includes(agent)) {
      throw new HttpError(403, 'The person did not allow ' + (typeof agent === 'string' ? nameOf(agent) : 'that agent') + ' for workers. Allowed: ' + team.limits.agents.join(', ') + '.');
    }
    if (!providers.get(agent)?.available) throw new HttpError(409, agent + ' is not available on this machine right now.');
    const after = body.after === undefined ? [] : body.after;
    if (!Array.isArray(after) || after.length > LIMITS.total[1] || new Set(after).size !== after.length) throw new HttpError(400, '`after` must be a list of different worker ids.');
    const preds = after.map(id => workerOf(team, id));
    if (team.workers.length >= team.limits.total) throw new HttpError(409, 'This team has started ' + team.workers.length + ' workers, the most the person allows in total.');
    spending();
    budget(team);
    for (const pred of preds) {
      const state = stateOf(pred);
      if (state === 'failed' || state === 'stopped') throw new HttpError(409, 'Worker ' + pred.id + ' ended as ' + state + ', so a worker that waits for it would never start.');
    }
    const ready = preds.every(pred => stateOf(pred) === 'finished');
    if (ready) slot(team);
    const worker = { id: newId('w_'), title: nameOf(body.title), agent, after: preds.map(pred => pred.id), state: 'waiting', createdAt: now() };
    team.workers.push(worker);
    prompts.set(worker.id, body.prompt.trim());
    save();
    if (!ready) return { id: worker.id, state: 'waiting_to_start', after: worker.after };
    await launch(team, worker);
    return { id: worker.id, state: stateOf(worker) };
  }

  // Creates the worker's worktree from the team's base commit, applies its predecessors' changes in the order
  // they were named (the hand-off code in core/hub.mjs), and sends it its task. On failure the worker is marked
  // failed with the reason, and the error is thrown on for the caller to report.
  async function launch(team, worker) {
    worker.state = 'launching';
    launching.set(team.id, (launching.get(team.id) || 0) + 1);
    const sources = [];
    try {
      const lead = metaOf(team.leadId);
      if (!lead) throw new HttpError(409, 'The lead\'s session was deleted.');
      spending();
      budget(team);
      const patches = [];
      for (const id of worker.after) {
        const pred = workerOf(team, id);
        const meta = metaOf(pred.sessionId);
        if (!meta?.worktree || meta.worktree.removed) throw new HttpError(409, 'Worker ' + pred.id + ' (' + pred.title + ') has no folder any more, so its changes cannot be applied.');
        const { bytes } = await snapshotPatch(meta.worktree.path, meta.worktree.base, meta.worktree.repo);
        if (bytes.length) { patches.push(bytes); sources.push(pred); }
      }
      const mode = RANK[team.limits.mode] <= RANK[lead.mode] ? team.limits.mode : lead.mode;   // never more permissive than the lead is now
      const created = await hub.branchSession({ projectId: team.projectId, tree: { repo: team.repo, base: team.base, baseBranch: team.baseBranch },
        title: worker.title, provider: worker.agent, model: worker.agent === lead.provider ? lead.model : '', mode, patches,
        extra: { groupId: team.id, teamId: team.id, teamRole: 'worker', workerId: worker.id } });
      worker.sessionId = created.id;
      if (team.status !== 'running' || worker.cancelled) {
        worker.state = 'stopped';
        worker.note = (worker.cancelled ? 'Stopped' : 'The team was stopped') + ' while this worker was being created. It was not given its task.';
        return;
      }
      worker.state = 'started';
      const applied = sources.length ? 'The changes of ' + sources.map(pred => 'worker ' + pred.id + ' (' + pred.title + ')').join(', ') + ' are already applied in this folder, uncommitted. Build on them.\n\n' : '';
      hub.send(created.id, WORKER_PREFACE + applied + 'Your task:\n\n' + prompts.get(worker.id));
    } catch (error) {
      worker.state = 'failed';
      const failed = error.patchIndex !== undefined ? sources[error.patchIndex] : null;
      worker.note = failed
        ? 'Not started: the changes of worker ' + failed.id + ' (' + failed.title + ') did not apply on top of ' + (error.patchIndex ? 'the earlier ones' : 'the base commit') + ': ' + clip(hide(error.message), 300)
        : 'Not started: ' + clip(hide(error.message), 300);
      throw new HttpError(409, worker.note);
    } finally {
      prompts.delete(worker.id);
      launching.set(team.id, (launching.get(team.id) || 1) - 1);
      save();
      wake(team);
      consider(team);
    }
  }

  // Starts waiting workers whose predecessors have finished, while there is room.
  function advance(team) {
    if (team.status !== 'running') return;
    for (const worker of team.workers) {
      if (worker.state !== 'waiting') continue;
      const states = worker.after.map(id => stateOf(team.workers.find(entry => entry.id === id) || {}));
      const ended = worker.after.find((id, index) => states[index] === 'failed' || states[index] === 'stopped');
      if (ended) {
        worker.state = 'failed';
        worker.note = 'Not started: worker ' + ended + ' ended as ' + states[worker.after.indexOf(ended)] + '.';
        prompts.delete(worker.id);
        save();
        continue;
      }
      if (states.every(state => state === 'finished') && active(team) < team.limits.concurrent) launch(team, worker).catch(() => {});
    }
  }

  async function readWorker(team, body) {
    only(body, ['id'], 'read_worker');
    const worker = workerOf(team, body.id);
    const meta = metaOf(worker.sessionId);
    const out = await summary(team, worker);
    if (!meta) return out;
    const last = hub.session(meta.id).items.filter(item => item.type === 'assistant' && !item.parentId && item.text).at(-1);
    const text = last ? hide(last.text) : '';
    const found = await changes(meta);
    return { ...out, lastMessage: text.length > LIMITS.message ? '[cut: the start of a longer message]\n' + text.slice(-LIMITS.message) : text,
      changedFiles: (found?.files || []).slice(0, LIMITS.files), check: meta.check ? { status: meta.check.status, exitCode: meta.check.exitCode } : null };
  }

  function messageWorker(team, body) {
    only(body, ['id', 'text'], 'message_worker');
    running(team);
    const worker = workerOf(team, body.id);
    if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'Write the message first.');
    if (body.text.length > LIMITS.prompt) throw new HttpError(413, 'That message is too long.');
    const meta = metaOf(worker.sessionId);
    if (!meta) throw new HttpError(409, 'This worker has no session' + (worker.sessionId ? ' any more.' : ' yet.'));
    if (setupUnsettled(meta)) throw new HttpError(409, 'This worker is waiting for its setup command' + (meta.setup.status === 'running' ? ' to finish.' : meta.setup.status === 'held' ? ', which did not run because this worktree contains changes made by another agent. Only the person can run it or continue without it.' : ', which did not finish. Only the person can run it again or continue without it.') + ' Call wait, then try again.');
    if (meta.status !== 'idle' && meta.status !== 'error') throw new HttpError(409, 'This worker is busy. Call wait until it has finished, then send the message.');
    if ((team.messages || 0) >= team.limits.messages) throw new HttpError(409, 'You have sent ' + (team.messages || 0) + ' messages to workers, the most the person allows for this team. The limit is reached: do not send more. Read the workers\' results and end with your summary.');
    slot(team);
    spending();
    budget(team);
    worker.state = 'started';
    team.messages = (team.messages || 0) + 1;
    hub.send(meta.id, LEAD_NOTE + body.text.trim());
    save();
    return { id: worker.id, state: stateOf(worker) };
  }

  async function stopWorker(team, id) {
    const worker = workerOf(team, id);
    let note;
    if (worker.state === 'waiting') {
      worker.state = 'stopped';
      worker.note = 'Stopped before it started.';
      prompts.delete(worker.id);
    } else if (worker.state === 'launching') {
      worker.cancelled = true;   // launch() sees it once the worktree is made, and does not send the task
    } else if (worker.sessionId) {
      // Only a worker that is in a turn is marked stopped. One that has finished stays as it is: the mark would
      // outlast its next turn. A new turn clears the mark (see the subscription below).
      const meta = metaOf(worker.sessionId);
      if (busy(meta)) {
        worker.state = 'stopped';
        seen.set(meta.id, meta.status);
        await hub.interrupt(meta.id);
      } else note = 'This worker is not working (it is ' + stateOf(worker) + '), so there was nothing to stop.';
    }
    save();
    wake(team);
    consider(team);
    return { id: worker.id, state: stateOf(worker), ...(note ? { note } : {}) };
  }

  // Returns when any of the named workers (or any worker) changes state, the team stops, or the time runs out.
  function wait(team, body, response) {
    only(body, ['ids', 'seconds'], 'wait');
    const seconds = body.seconds === undefined ? Math.min(30, waitSeconds) : body.seconds;
    if (typeof seconds !== 'number' || !(seconds > 0)) throw new HttpError(400, 'seconds must be a number above zero.');
    const ids = body.ids === undefined ? team.workers.map(worker => worker.id) : body.ids;
    if (!Array.isArray(ids)) throw new HttpError(400, 'ids must be a list of worker ids.');
    const watched = ids.map(id => workerOf(team, id));
    const states = () => watched.map(stateOf).join();
    const before = states();
    return new Promise(resolveWait => {
      const waiter = { team, finish: null };
      const done = async reason => {
        if (!waiters.has(waiter)) return;
        waiters.delete(waiter);
        clearTimeout(timer);
        resolveWait({ changed: reason === 'changed', teamStopped: team.status !== 'running' || undefined, workers: await Promise.all(watched.map(worker => summary(team, worker))) });
      };
      waiter.check = () => { if (team.status !== 'running' || !inTurn(team) || states() !== before) done('changed'); };
      const timer = setTimeout(() => done('time'), Math.min(seconds, waitSeconds) * 1000);
      waiters.add(waiter);
      // The caller went away (the MCP program ended, or its request timed out): nothing is left to answer.
      response.on('close', () => { if (waiters.has(waiter)) { waiters.delete(waiter); clearTimeout(timer); resolveWait(null); } });
      waiter.check();
    });
  }
  function wake(team) { for (const waiter of [...waiters]) if (waiter.team === team) waiter.check(); }

  // ---- stopping and ending ----------------------------------------------------------------
  // The capability stops working at once and waiting workers are not started. The person's stop also ends every
  // agent of the team; when the lead's session is deleted or closed, or the team ends by itself, the workers
  // carry on until the person stops them. 'finished' is a team that ended without the person stopping it.
  async function stop(team, note, { agents = true, status = 'stopped' } = {}) {
    revoke(team.id);
    clearTimeout(settling.get(team.id));
    settling.delete(team.id);
    if (team.status === 'running') {
      team.status = status;
      team.stoppedAt = now();
      team.note = note;
      for (const worker of team.workers) if (worker.state === 'waiting') { worker.state = 'stopped'; worker.note = 'Not started: the team ' + (status === 'finished' ? 'ended' : 'was stopped') + '.'; prompts.delete(worker.id); }
    }
    save();
    wake(team);
    if (agents) {
      for (const id of [team.leadId, ...team.workers.map(worker => worker.sessionId)]) {
        if (id && metaOf(id)) await hub.interrupt(id).catch(() => {});
      }
    }
  }
  const finish = (team, note) => stop(team, note, { agents: false, status: 'finished' });

  // The team ends when the lead has been idle, with no worker working, waiting for you or waiting to start, for a
  // short settle time. Someone who messages the lead afterwards does not reopen it: the tools are gone, and the
  // lead says so when it tries one. A new team is a new team.
  const quiet = team => {
    if (team.status !== 'running') return false;
    const lead = metaOf(team.leadId);
    if (!lead || busy(lead) || (launching.get(team.id) || 0) > 0) return false;
    return team.workers.every(worker => ['finished', 'failed', 'stopped'].includes(stateOf(worker)));
  };
  function consider(team) {
    const timer = settling.get(team.id);
    if (!quiet(team)) { clearTimeout(timer); settling.delete(team.id); return; }
    if (timer) return;
    const next = setTimeout(() => {
      settling.delete(team.id);
      if (quiet(team)) finish(team, 'The lead finished its turn and no worker was left running, so the team ended. Its tools are gone; a new team is a new team.').catch(() => {});
    }, settleMs);
    next.unref?.();
    settling.set(team.id, next);
  }

  hub.subscribe(event => {
    if (event.type === 'session' && event.session?.teamId) {
      const team = teamOf(event.session.teamId);
      const meta = event.session;
      const before = seen.get(meta.id);
      seen.set(meta.id, meta.status);
      if (team) {
        // A worker that was stopped and then gets a new turn (the person messaged it) is no longer stopped.
        const worker = team.workers.find(entry => entry.sessionId === meta.id);
        if (worker?.state === 'stopped' && meta.status === 'running' && before !== 'running' && before !== 'waiting') { worker.state = 'started'; save(); }
        if (meta.teamRole === 'lead' && meta.closed && team.status === 'running') finish(team, 'The lead\'s session was closed, so the team ended.');
        advance(team); wake(team); consider(team);
      }
    } else if (event.type === 'session.deleted') {
      seen.delete(event.sessionId);
      for (const team of [...store.state.teams]) {
        if (team.leadId === event.sessionId) stop(team, 'The lead\'s session was deleted.', { agents: false });
        else if (team.workers.some(worker => worker.sessionId === event.sessionId)) { save(); wake(team); consider(team); }
        // A team whose sessions are all gone has nothing left to show.
        if (!metaOf(team.leadId) && team.workers.every(worker => !metaOf(worker.sessionId))) {
          revoke(team.id);
          store.state.teams = store.state.teams.filter(entry => entry !== team);
          save();
        }
      }
    }
  });

  // ---- what the person sees ------------------------------------------------------------------
  async function view(team) {
    const workers = await Promise.all(team.workers.map(async worker => {
      const out = await summary(team, worker);
      const meta = metaOf(worker.sessionId);
      const stuck = meta && setupUnsettled(meta) && meta.setup.status !== 'running';
      const pending = stuck ? [meta.setup.status === 'held' ? 'Setup did not run: this worktree contains changes made by another agent. Run setup or continue without it.' : 'Setup did not finish. Run it again or continue without it.']
        : meta?.status === 'waiting' ? hub.session(meta.id).items.filter(item => item.type === 'permission' && item.status === 'pending').map(item => clip(String(item.title || 'A permission request'), 200)) : [];
      return { ...out, sessionId: meta ? meta.id : undefined, check: meta?.check ? { status: meta.check.status, exitCode: meta.check.exitCode } : null, pending };
    }));
    const { repo, ...shown } = team;
    return { ...shown, active: active(team), spentUsd: spent(team), workers };
  }

  // ---- the capability's own routes --------------------------------------------------------------
  // Reached only from this computer: a loopback connection with a loopback Host, never a paired device or the
  // tunnel's port, no Origin (a browser always sends one with a POST), and the team's capability as a bearer token.
  // Any other credential, including the launch cookie, opens nothing here; the capability opens nothing else.
  const sameKey = (given, key) => {
    const a = Buffer.from(String(given || '')), b = Buffer.from(String(key || ''));
    return key && a.length === b.length && timingSafeEqual(a, b);
  };
  async function serve(request, response, url, { owner, port, readBody }) {
    const header = String(request.headers.host || '').toLowerCase();
    const match = /^(\[[^\]]*\]|[^:]+)(?::(\d+))?$/.exec(header);
    const name = match ? match[1].replace(/^\[|\]$/g, '') : '';
    if (!owner || !isLoopbackAddress(request.socket.remoteAddress) || !LOOPBACK_NAMES.has(name) || (match?.[2] && match[2] !== String(port))) {
      throw new HttpError(403, 'Team tools work only from this computer.');
    }
    if (request.headers.origin !== undefined) throw new HttpError(403, 'Cross-site requests are not allowed.');
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (!(request.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
    const parts = url.pathname.split('/');
    const [, , , teamId, action] = parts;
    const team = parts.length === 5 ? teamOf(teamId) : null;
    const given = /^Bearer (\S+)$/.exec(request.headers.authorization || '')?.[1];
    if (!team || !sameKey(given, keys.get(team.id))) throw new HttpError(401, 'The team tools are gone: this team was stopped or has ended, or the app restarted. Tell the person; a new team is a new team.');
    if (!ACTIONS.includes(action)) throw new HttpError(404, 'No such team tool.');
    // The tools work only while the lead is in a turn. A call that arrives when it is not comes from something else.
    if (!inTurn(team)) throw new HttpError(409, 'The lead is not working on a turn right now, so the team tools are closed. Message the lead to start a turn.');
    const body = await readBody(request, 512 * 1024);
    let result;
    switch (action) {
      case 'start_worker': result = await startWorker(team, body); break;
      case 'list_workers': only(body, [], 'list_workers'); result = { team: team.status, workers: await Promise.all(team.workers.map(worker => summary(team, worker))) }; break;
      case 'read_worker': result = await readWorker(team, body); break;
      case 'message_worker': result = messageWorker(team, body); break;
      case 'wait': result = await wait(team, body, response); break;
      case 'stop_worker': only(body, ['id'], 'stop_worker'); result = await stopWorker(team, body.id); break;
    }
    if (response.destroyed) return;
    const text = JSON.stringify(result);
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-length': Buffer.byteLength(text) });
    response.end(text);
  }

  function get(id) {
    const team = teamOf(id);
    if (!team) throw new HttpError(404, 'That team no longer exists.');
    return team;
  }

  return {
    serve, create,
    list: () => Promise.all(store.state.teams.map(view)),
    view: id => view(get(id)),
    stop: async id => { const team = get(id); await stop(team, 'Stopped by you.'); return view(team); },
    stopWorker: async (id, workerId) => { const team = get(id); await stopWorker(team, workerId); return view(team); },
    leads: () => providers.list().map(provider => ({ id: provider.id, ...leadSupport(provider) })),
    // For tests and shutdown: whether the team's capability still exists.
    hasKey: id => keys.has(id),
    waiting: () => waiters.size,
    close() { for (const timer of settling.values()) clearTimeout(timer); settling.clear(); }
  };
}
