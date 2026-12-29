import { randomBytes } from 'node:crypto';
import { nextCron, parseCron } from './cron.mjs';
import { createSecrets } from './secrets.mjs';
import { setupUnsettled } from './setup.mjs';
import { repoInfo } from './git.mjs';
import { DEFAULT_MAX_PER_DAY, MAX_ISSUE_PAGES, MAX_STARTS_PER_POLL, POLL_MS, SEEN_LIMIT, checksPrompt, failedChecks, issuePrompt, kindOf, listIssues, parseTrigger, pickIssues, triggerOf, webhookPrompt } from './triggers.mjs';
import { limitReason, startOfDay } from './usage.mjs';
import { HttpError, newId, now, record } from './util.mjs';

const MODES = ['ask', 'auto-edit', 'plan', 'full'];

// When an automation should next fire, in local time.
export function nextRun(schedule, from = now()) {
  if (schedule.type === 'cron') return nextCron(schedule.expr, from);
  if (schedule.type === 'interval') return from + Math.max(5, schedule.minutes) * 60000;
  const [hours, minutes] = schedule.time.split(':').map(Number);
  const next = new Date(from);
  next.setHours(hours, minutes, 0, 0);
  if (next.getTime() <= from) next.setDate(next.getDate() + 1);
  if (Array.isArray(schedule.days) && schedule.days.length) {
    for (let i = 0; i < 7 && !schedule.days.includes(next.getDay()); i++) next.setDate(next.getDate() + 1);
  }
  return next.getTime();
}

export const HISTORY = 50;   // runs kept in an automation's history
export const HOLDS = 20;     // lines for held-back runs, kept apart so that they never push a real run out
const LATE = 60000;          // a run due this long ago was missed (the computer slept): three ticks
export const MIN_CRON_GAP = 5;   // minutes, as for the interval schedule
export const nextRuns = (schedule, from, count = 3) => {
  const out = [];
  for (let at = from; out.length < count;) { at = nextRun(schedule, at); if (!at) break; out.push(at); }
  return out;
};

// The fewest minutes between two runs on one day, from the times of day the expression allows (and across midnight when every day matches).
function shortestGap(cron) {
  const times = cron.hours.flatMap(hour => cron.minutes.map(minute => hour * 60 + minute)).sort((a, b) => a - b);
  let gap = Infinity;
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, times[i] - times[i - 1]);
  if (times.length && cron.days.size === 31 && cron.weekdays.size === 7 && cron.months.size === 12) gap = Math.min(gap, times[0] + 1440 - times.at(-1));
  return gap;
}

export function parseSchedule(input) {
  if (!record(input)) throw new HttpError(400, 'Choose a schedule.');
  if (input.type === 'cron') {
    let cron;
    try { cron = parseCron(input.expr); } catch (error) { throw new HttpError(400, error.message); }
    if (nextCron(cron, now()) === null) throw new HttpError(400, 'That schedule never runs: no day in it exists. Check the day of month and month.');
    const gap = shortestGap(cron);
    if (gap < MIN_CRON_GAP) throw new HttpError(400, 'That schedule can run ' + (gap === 1 ? 'every minute' : 'only ' + gap + ' minutes after the last run') + '. Automations start whole agent sessions, so use at least ' + MIN_CRON_GAP + ' minutes between runs, as for the interval schedule.');
    return { type: 'cron', expr: String(input.expr).trim().split(/\s+/).join(' ') };
  }
  if (input.type === 'interval') {
    const minutes = Math.round(Number(input.minutes));
    if (!Number.isFinite(minutes) || minutes < 5 || minutes > 60 * 24 * 30) throw new HttpError(400, 'Repeat between every 5 minutes and every 30 days.');
    return { type: 'interval', minutes };
  }
  if (input.type === 'daily') {
    if (typeof input.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new HttpError(400, 'Use a time such as 09:30.');
    const days = Array.isArray(input.days) ? [...new Set(input.days.filter(day => Number.isInteger(day) && day >= 0 && day <= 6))].sort() : [];
    return { type: 'daily', time: input.time, ...(days.length && days.length < 7 ? { days } : {}) };
  }
  throw new HttpError(400, 'Unknown schedule type.');
}

// A setup that is not running and has not passed or been answered: nobody is there to run it again or continue, so the run did not finish.
const setupStuck = meta => !!meta && setupUnsettled(meta) && meta.setup.status !== 'running';
const running = meta => meta?.status === 'running' || meta?.status === 'waiting' || setupStuck(meta);   // "no overlap" counts a run stuck in setup as not finished
// How a session that an automation started has ended, from its metadata.
export function outcomeOf(meta) {
  if (setupStuck(meta)) return 'setup';   // before 'running': the session waits under Needs you, and the run still counts as not finished
  if (running(meta)) return 'running';
  if (meta.status === 'error') return 'failed';
  if (meta.stopped || /^The app restarted/.test(meta.note || '')) return 'stopped';
  return 'finished';
}

// Automations start a fresh session on a schedule while the app is running. `clock` can be replaced in tests.
export const hookKey = id => 'hook-' + id;   // where a webhook's secret is kept in secrets.json
const newSecret = () => 'whsec_' + randomBytes(24).toString('base64url');

export function createScheduler({ store, hub, clock = now }) {
  let timer = null, unsubscribe = null;
  const secrets = store.root ? createSecrets(store.root) : null;
  const revealed = new Map();   // a new webhook secret, held until it has been shown once
  const polling = new Set();
  // A webhook is acknowledged before createSessions finishes. Stop accepting launches
  // immediately on close, then drain any accepted work before the hub shuts down.
  const pending = new Set();
  let stopped = false;
  function track(promise) {
    pending.add(promise);
    return promise.finally(() => pending.delete(promise));
  }
  const list = () => store.state.automations;
  const find = id => {
    const automation = list().find(entry => entry.id === id);
    if (!automation) throw new HttpError(404, 'That automation no longer exists.');
    return automation;
  };
  const changed = () => { store.save(); hub.broadcast({ type: 'automations', automations: list() }); };

  function fields(body, current = {}) {
    const next = { ...current };
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'Give the automation a name.');
      next.name = body.name.trim().slice(0, 80);
    }
    if (body.prompt !== undefined) {
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new HttpError(400, 'Write the instructions the agent should follow.');
      next.prompt = body.prompt.slice(0, 20000);
    }
    if (body.projectId !== undefined) {
      if (!store.state.projects.some(project => project.id === body.projectId)) throw new HttpError(400, 'Choose a project.');
      next.projectId = body.projectId;
    }
    if (body.provider !== undefined) next.provider = String(body.provider).slice(0, 64);
    if (body.model !== undefined) next.model = String(body.model).slice(0, 120);
    if (body.mode !== undefined) {
      if (!MODES.includes(body.mode)) throw new HttpError(400, 'Unknown permission mode.');
      next.mode = body.mode;
    }
    if (body.isolate !== undefined) next.isolate = !!body.isolate;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Send enabled as true or false.');
      next.enabled = body.enabled;
    }
    if (body.trigger !== undefined) next.trigger = parseTrigger(body.trigger);
    if (body.schedule !== undefined) {
      if (kindOf(next) !== 'schedule') throw new HttpError(400, 'This automation is not started by a schedule.');
      next.schedule = parseSchedule(body.schedule);
    }
    if (kindOf(next) !== 'schedule') { delete next.schedule; delete next.nextRunAt; }
    if (body.catchUp !== undefined) {
      if (!['skip', 'once'].includes(body.catchUp)) throw new HttpError(400, 'Choose whether to skip missed runs or run once when the app starts.');
      next.catchUp = body.catchUp;
    }
    if (body.skipIfRunning !== undefined) next.skipIfRunning = !!body.skipIfRunning;
    if (body.maxPerDay !== undefined) {
      const given = body.maxPerDay;
      if (given === null || given === '') next.maxPerDay = null;
      else if ((typeof given === 'number' || (typeof given === 'string' && /^\d+$/.test(given.trim()))) && Number.isInteger(Number(given)) && Number(given) >= 1 && Number(given) <= 1000) next.maxPerDay = Number(given);
      else throw new HttpError(400, 'Use a whole number from 1 to 1000 for the most runs per day, or leave it empty.');
    }
    return next;
  }

  // Real runs and held-back lines have separate caps, so a hold never pushes a run out.
  const log = (automation, entry) => {
    let runs = 0, holds = 0;
    automation.history = [entry, ...(automation.history || [])].filter(item => item.skipped ? ++holds <= HOLDS : ++runs <= HISTORY);
    return entry;
  };
  // Runs that count against the most runs per day: the sessions this automation started today (manual ones excluded), and runs that are
  // being started right now and have no session yet.
  const startedToday = (automation, t) => {
    const manual = new Set((automation.history || []).filter(entry => entry.why === 'manual' && entry.sessionId).map(entry => entry.sessionId));
    const sessions = hub.sessions().filter(meta => meta.automationId === automation.id && meta.createdAt >= startOfDay(t) && !manual.has(meta.id)).length;
    const starting = (automation.history || []).filter(entry => !entry.sessionId && !entry.skipped && !entry.error && entry.why !== 'manual' && entry.at >= startOfDay(t)).length;
    return sessions + starting;
  };

  // Why a run that nobody asked for now should not start, as { code, note }, or null.
  function guard(automation, t) {
    const history = automation.history || [];
    if (automation.skipIfRunning !== false) {
      const last = history.find(entry => entry.sessionId);
      const meta = last && hub.sessions().find(entry => entry.id === last.sessionId);
      if (running(meta)) return { code: 'running', note: setupStuck(meta) ? 'The previous run\'s setup did not finish and is waiting for you.' : meta.status === 'waiting' ? 'The previous run is waiting for approval.' : 'The previous run is still working.' };
    }
    if (automation.maxPerDay) {
      if (startedToday(automation, t) >= automation.maxPerDay) return { code: 'daily-max', note: 'Already started ' + automation.maxPerDay + (automation.maxPerDay === 1 ? ' run' : ' runs') + ' today, the most allowed.' };
    }
    const spend = limitReason(store.state.settings.limits, hub.sessions(), t);
    return spend && { code: 'spend', note: spend };
  }

  // `why` is 'schedule', 'catch-up', 'manual', 'webhook', 'issue' or 'checks'. Only runs a person did not ask for are held back by the guards.
  // Resolves to 'held', 'started' or 'failed'. `extra` can carry a prompt (the person's, with a marked block of outside text) and a short label.
  function launch(automation, why, extra) {
    return stopped ? Promise.resolve('held') : track(startSession(automation, why, extra));
  }
  async function startSession(automation, why, extra = {}) {
    const t = clock();
    if (kindOf(automation) === 'schedule') automation.nextRunAt = nextRun(automation.schedule, t);
    const held = why === 'manual' ? null : guard(automation, t);
    if (held) {
      const last = automation.history?.[0];
      if (last?.skipped) Object.assign(last, { at: t, why, skipped: held.code, note: held.note, count: (last.count || 1) + 1 });   // one line for consecutive holds, with the latest reason
      else log(automation, { at: t, why, skipped: held.code, note: held.note });
      changed();
      return 'held';
    }
    automation.lastRunAt = t;
    const entry = log(automation, { at: t, why, ...(extra.label ? { label: extra.label } : {}) });
    let outcome = 'started';
    try {
      const [session] = await hub.createSessions({
        projectId: automation.projectId, agents: [{ provider: automation.provider, model: automation.model }],
        mode: automation.mode, isolate: automation.isolate, prompt: extra.prompt ?? automation.prompt,
        title: automation.name + ' · ' + (extra.label || new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
        automationId: automation.id
      });
      automation.lastSessionId = session.id;
      automation.lastError = undefined;
      entry.sessionId = session.id;
      entry.ended = outcomeOf(session);
      if ((session.usage?.costUsd || 0) > 0) entry.costUsd = session.usage.costUsd;
    } catch (error) {
      automation.lastError = entry.error = error.message;
      outcome = 'failed';
    }
    changed();
    return outcome;
  }
  const fire = async (automation, why = 'manual', extra) => { await launch(automation, why, extra); return automation; };

  // Keeps the history in step with the sessions it points at.
  function settle(meta) {
    const automation = meta.automationId && list().find(entry => entry.id === meta.automationId);
    const entry = automation?.history?.find(item => item.sessionId === meta.id);
    if (!entry) return false;
    const ended = outcomeOf(meta), cost = (meta.usage?.costUsd || 0) > 0 ? meta.usage.costUsd : undefined;
    if (entry.ended === ended && entry.costUsd === cost) return false;
    entry.ended = ended;
    if (cost === undefined) delete entry.costUsd; else entry.costUsd = cost;
    return true;
  }
  function reconcile() {
    const metas = new Map(hub.sessions().map(meta => [meta.id, meta]));
    let any = false;
    for (const automation of list()) for (const entry of automation.history || []) {
      if (!entry.sessionId) continue;
      const meta = metas.get(entry.sessionId);
      if (meta) any = settle(meta) || any;
      else if (entry.ended !== 'removed') { entry.ended = 'removed'; any = true; }
    }
    if (any) changed();
  }

  function tick() {
    if (stopped) return Promise.resolve([]);
    const t = clock();
    const due = list().filter(automation => automation.enabled && kindOf(automation) === 'schedule' && automation.nextRunAt && automation.nextRunAt <= t);
    let skipped = false;
    const runs = due.map(automation => {
      if (t - automation.nextRunAt <= LATE) return fire(automation, 'schedule');
      // The computer slept (or the app was frozen) past the time: that run was missed, so catch-up applies as it does at start.
      if (automation.catchUp === 'once') return fire(automation, 'catch-up');
      automation.nextRunAt = nextRun(automation.schedule, t);
      skipped = true;
    });
    if (skipped) changed();
    const polls = list().filter(automation => automation.enabled && kindOf(automation).startsWith('github-') && !polling.has(automation.id)
      && !(automation.triggerState?.lastPollAt > t - POLL_MS)).map(automation => track(poll(automation)));
    return Promise.all([...runs, ...polls]);
  }

  // ---- triggers that ask GitHub ---------------------------------------------------------------------------
  // Each poll reads through the person's own gh. A run that the guards hold back is not marked as handled, so it is tried again at the next poll.
  const bound = seen => [...seen].slice(-SEEN_LIMIT);
  async function poll(automation) {
    polling.add(automation.id);
    const state = automation.triggerState = { ...automation.triggerState, lastPollAt: clock() };
    const trigger = triggerOf(automation);
    const alive = () => !stopped && list().includes(automation) && automation.triggerState === state;   // removed, or its settings changed, while gh was working
    try {
      const project = store.state.projects.find(entry => entry.id === automation.projectId);
      if (!project) { state.error = 'The project was removed from AgentSutra.'; return; }
      if (trigger.kind === 'github-issue') {
        const seen = new Set(state.seen || []);
        // Before the first poll finished, or for a state saved before the mark existed, what was handled marks the edge.
        if (state.primed && state.mark === undefined) state.mark = Math.max(0, ...seen);
        const mark = state.mark || 0;
        const got = await listIssues(project.path, state.primed ? { pages: MAX_ISSUE_PAGES, stop: issue => issue.number <= mark || seen.has(issue.number) } : {});
        if (!alive()) return;
        if (got.error) { state.error = got.error; return; }
        state.error = undefined;
        if (got.capped) console.warn('AgentSutra: "' + automation.name + '" read ' + MAX_ISSUE_PAGES + ' pages of issues without reaching one it had seen; older new issues wait for the next poll.');
        if (!state.primed) {   // the issues that are open now are not new, and neither is anything older than the newest of them
          for (const issue of got.issues) seen.add(issue.number);
          state.mark = Math.max(0, ...got.issues.map(issue => issue.number));
          state.primed = true; state.seen = bound(seen);
          return;
        }
        const { start, refused } = pickIssues(got.issues, trigger, seen, mark);
        for (const issue of refused) seen.add(issue.number);
        for (const issue of start.slice(0, MAX_STARTS_PER_POLL)) {
          if (await launch(automation, 'issue', { prompt: issuePrompt(automation, issue), label: '#' + issue.number }) === 'held') break;
          seen.add(issue.number);
        }
        state.seen = bound(seen);
      } else {
        const got = await failedChecks(project.path, trigger.branch);
        if (!alive()) return;
        if (got.error) { state.error = got.error; return; }
        state.error = undefined;
        state.branch = got.branch;
        const seen = new Set(state.seen || []);
        // Commits that sessions of this automation produced are not news: a run that pushes to the watched branch would otherwise start the next one.
        const mine = hub.sessions().filter(meta => meta.automationId === automation.id);
        if (mine.some(running)) { state.seen = bound(seen); return; }   // the previous run has not finished: look again at the next poll
        const own = new Set(state.own || []), done = new Set(state.ownSessions || []);
        for (const meta of mine) {
          if (done.has(meta.id)) continue;
          done.add(meta.id);
          const head = (await repoInfo(meta.worktree?.path || project.path).catch(() => ({}))).head;
          if (head) own.add(head.toLowerCase());
        }
        state.own = [...own].slice(-SEEN_LIMIT); state.ownSessions = [...done].slice(-SEEN_LIMIT);
        if (!alive()) return;
        if (!state.primed) {   // a commit that has already failed is not news; one that is still running may yet fail
          if (got.failed.length) seen.add(got.sha);
          state.primed = true; state.seen = bound(seen);
          return;
        }
        if (got.sha && got.failed.length && own.has(got.sha)) seen.add(got.sha);
        if (got.sha && got.failed.length && !seen.has(got.sha)) {
          if (await launch(automation, 'checks', { prompt: checksPrompt(automation, got), label: got.sha.slice(0, 7) }) !== 'held') seen.add(got.sha);
        }
        state.seen = bound(seen);
      }
    } finally {
      polling.delete(automation.id);
      if (list().includes(automation)) changed();
    }
  }

  // A webhook call that passed its signature check (core/hooks.mjs). The body is used only if the person turned that on.
  async function receive(id, payload) {
    const automation = list().find(entry => entry.id === id);
    if (!automation || !automation.enabled || kindOf(automation) !== 'webhook') return;
    await launch(automation, 'webhook', { prompt: webhookPrompt(automation, payload) });
  }

  // The webhook secret is made here and kept only in secrets.json. It is handed over once, to the reply that made it.
  const issueSecret = id => {
    if (!secrets) throw new HttpError(500, 'Webhooks need the data folder.');
    const secret = newSecret();
    secrets.set(hookKey(id), secret);
    revealed.set(id, secret);
    return secret;
  };
  const dropSecret = id => { secrets?.remove(hookKey(id)); revealed.delete(id); };

  return {
    create(body) {
      const automation = fields({ mode: 'auto-edit', isolate: false, enabled: true, model: '', catchUp: 'skip', skipIfRunning: true, maxPerDay: null, ...body });
      for (const key of ['name', 'prompt', 'projectId', 'provider', ...kindOf(automation) === 'schedule' ? ['schedule'] : []]) {
        if (!automation[key]) throw new HttpError(400, 'Missing ' + key + '.');
      }
      automation.catchUp ??= 'skip';
      automation.skipIfRunning ??= true;
      if (kindOf(automation) !== 'schedule' && !automation.maxPerDay) automation.maxPerDay = DEFAULT_MAX_PER_DAY;   // only at creation: saved automations keep what they have
      automation.id = newId('a_');
      automation.createdAt = clock();
      automation.history = [];
      if (kindOf(automation) === 'schedule') automation.nextRunAt = nextRun(automation.schedule, clock());
      if (kindOf(automation) === 'webhook') issueSecret(automation.id);
      list().push(automation);
      changed();
      return automation;
    },
    update(id, body) {
      const automation = find(id);
      const wasOn = automation.enabled, before = JSON.stringify([triggerOf(automation), automation.projectId]), wasKind = kindOf(automation);
      Object.assign(automation, fields(body, automation));
      if (kindOf(automation) !== 'schedule') { delete automation.schedule; delete automation.nextRunAt; }
      if (kindOf(automation) === 'schedule' && (body.schedule !== undefined || (automation.enabled && !wasOn) || wasKind !== 'schedule')) automation.nextRunAt = nextRun(automation.schedule, clock());
      if (kindOf(automation) === 'webhook' && wasKind !== 'webhook') issueSecret(id);
      if (kindOf(automation) !== 'webhook' && wasKind === 'webhook') dropSecret(id);
      // New settings, or a resumed automation, start from what is there now: what is open already is not new.
      if (before !== JSON.stringify([triggerOf(automation), automation.projectId]) || (automation.enabled && !wasOn)) delete automation.triggerState;
      changed();
      return automation;
    },
    remove(id) {
      find(id);
      store.state.automations = list().filter(entry => entry.id !== id);
      dropSecret(id);
      changed();
    },
    runNow: id => fire(find(id), 'manual'),
    // For a webhook: whether this automation can be called, and from where. `receive` starts a run for a call that passed its signature check.
    hookTarget(id) { const automation = list().find(entry => entry.id === id); return automation && kindOf(automation) === 'webhook' ? { tunnel: !!automation.trigger.tunnel, enabled: automation.enabled } : null; },
    receive,
    // Whether any webhook automation accepts calls from the tunnel (core/hooks.mjs refuses the rest before reading a body).
    hookTunnelOpen: () => list().some(entry => kindOf(entry) === 'webhook' && entry.trigger.tunnel),
    // A new webhook secret, once. It is kept in secrets.json and cannot be read again.
    rotateSecret(id) { if (kindOf(find(id)) !== 'webhook') throw new HttpError(400, 'Only a webhook automation has a secret.'); return issueSecret(id); },
    takeSecret(id) { const secret = revealed.get(id); revealed.delete(id); return secret; },
    tick,
    start() {
      stopped = false;
      // A run that was due while the app was closed is skipped, unless the automation asks to catch up once.
      const t = clock();
      const missed = list().filter(automation => {
        if (!automation.enabled || kindOf(automation) !== 'schedule') return false;
        const late = !!automation.nextRunAt && automation.nextRunAt <= t;
        automation.nextRunAt = nextRun(automation.schedule, t);
        return late && automation.catchUp === 'once';
      });
      // An entry with no session and no error was logged just before a crash: nothing started, so it must not count as a run.
      for (const automation of list()) for (const entry of automation.history || []) {
        if (!entry.sessionId && !entry.skipped && !entry.error) entry.error = 'The app closed before the session was created.';
      }
      reconcile();
      unsubscribe = hub.subscribe?.(event => { if (event.type === 'session' && settle(event.session)) changed(); });
      timer = setInterval(tick, 20000);
      timer.unref();
      return Promise.all(missed.map(automation => fire(automation, 'catch-up')));   // the server does not wait for these
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      unsubscribe?.();
      return Promise.allSettled([...pending]);
    }
  };
}
