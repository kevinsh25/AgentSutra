import { nextCron, parseCron } from './cron.mjs';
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

const running = meta => meta?.status === 'running' || meta?.status === 'waiting';
// How a session that an automation started has ended, from its metadata.
export function outcomeOf(meta) {
  if (running(meta)) return 'running';
  if (meta.status === 'error') return 'failed';
  if (meta.stopped || /^The app restarted/.test(meta.note || '')) return 'stopped';
  return 'finished';
}

// Automations start a fresh session on a schedule while the app is running. `clock` can be replaced in tests.
export function createScheduler({ store, hub, clock = now }) {
  let timer = null, unsubscribe = null;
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
    if (body.schedule !== undefined) next.schedule = parseSchedule(body.schedule);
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
      if (running(meta)) return { code: 'running', note: meta.status === 'waiting' ? 'The previous run is waiting for approval.' : 'The previous run is still working.' };
    }
    if (automation.maxPerDay) {
      if (startedToday(automation, t) >= automation.maxPerDay) return { code: 'daily-max', note: 'Already started ' + automation.maxPerDay + (automation.maxPerDay === 1 ? ' run' : ' runs') + ' today, the most allowed.' };
    }
    const spend = limitReason(store.state.settings.limits, hub.sessions(), t);
    return spend && { code: 'spend', note: spend };
  }

  // `why` is 'schedule', 'catch-up' or 'manual'. Only runs a person did not ask for are held back by the guards.
  async function fire(automation, why = 'manual') {
    const t = clock();
    automation.nextRunAt = nextRun(automation.schedule, t);
    const held = why === 'manual' ? null : guard(automation, t);
    if (held) {
      const last = automation.history?.[0];
      if (last?.skipped) Object.assign(last, { at: t, why, skipped: held.code, note: held.note, count: (last.count || 1) + 1 });   // one line for consecutive holds, with the latest reason
      else log(automation, { at: t, why, skipped: held.code, note: held.note });
      changed();
      return automation;
    }
    automation.lastRunAt = t;
    const entry = log(automation, { at: t, why });
    try {
      const [session] = await hub.createSessions({
        projectId: automation.projectId, agents: [{ provider: automation.provider, model: automation.model }],
        mode: automation.mode, isolate: automation.isolate, prompt: automation.prompt,
        title: automation.name + ' · ' + new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        automationId: automation.id
      });
      automation.lastSessionId = session.id;
      automation.lastError = undefined;
      entry.sessionId = session.id;
      entry.ended = outcomeOf(session);
      if ((session.usage?.costUsd || 0) > 0) entry.costUsd = session.usage.costUsd;
    } catch (error) {
      automation.lastError = entry.error = error.message;
    }
    changed();
    return automation;
  }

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
    const t = clock();
    const due = list().filter(automation => automation.enabled && automation.nextRunAt && automation.nextRunAt <= t);
    let skipped = false;
    const runs = due.map(automation => {
      if (t - automation.nextRunAt <= LATE) return fire(automation, 'schedule');
      // The computer slept (or the app was frozen) past the time: that run was missed, so catch-up applies as it does at start.
      if (automation.catchUp === 'once') return fire(automation, 'catch-up');
      automation.nextRunAt = nextRun(automation.schedule, t);
      skipped = true;
    });
    if (skipped) changed();
    return Promise.all(runs);
  }

  return {
    create(body) {
      const automation = fields({ mode: 'auto-edit', isolate: false, enabled: true, model: '', catchUp: 'skip', skipIfRunning: true, maxPerDay: null, ...body });
      for (const key of ['name', 'prompt', 'projectId', 'provider', 'schedule']) {
        if (!automation[key]) throw new HttpError(400, 'Missing ' + key + '.');
      }
      automation.catchUp ??= 'skip';
      automation.skipIfRunning ??= true;
      automation.id = newId('a_');
      automation.createdAt = clock();
      automation.history = [];
      automation.nextRunAt = nextRun(automation.schedule, clock());
      list().push(automation);
      changed();
      return automation;
    },
    update(id, body) {
      const automation = find(id);
      const wasOn = automation.enabled;
      Object.assign(automation, fields(body, automation));
      if (body.schedule !== undefined || (automation.enabled && !wasOn)) automation.nextRunAt = nextRun(automation.schedule, clock());
      changed();
      return automation;
    },
    remove(id) {
      find(id);
      store.state.automations = list().filter(entry => entry.id !== id);
      changed();
    },
    runNow: id => fire(find(id), 'manual'),
    tick,
    start() {
      // A run that was due while the app was closed is skipped, unless the automation asks to catch up once.
      const t = clock();
      const missed = list().filter(automation => {
        if (!automation.enabled) return false;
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
    stop() { clearInterval(timer); unsubscribe?.(); }
  };
}
