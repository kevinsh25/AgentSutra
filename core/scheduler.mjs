import { HttpError, newId, now, record } from './util.mjs';

const MODES = ['ask', 'auto-edit', 'plan', 'full'];

// When an automation should next fire, in local time.
export function nextRun(schedule, from = now()) {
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

function parseSchedule(input) {
  if (!record(input)) throw new HttpError(400, 'Choose a schedule.');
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

// Automations start a fresh session on a schedule while the app is running.
export function createScheduler({ store, hub }) {
  let timer = null;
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
    if (body.enabled !== undefined) next.enabled = !!body.enabled;
    if (body.schedule !== undefined) next.schedule = parseSchedule(body.schedule);
    return next;
  }

  async function fire(automation) {
    automation.lastRunAt = now();
    automation.nextRunAt = nextRun(automation.schedule);
    try {
      const [session] = await hub.createSessions({
        projectId: automation.projectId, agents: [{ provider: automation.provider, model: automation.model }],
        mode: automation.mode, isolate: automation.isolate, prompt: automation.prompt,
        title: automation.name + ' · ' + new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        automationId: automation.id
      });
      automation.lastSessionId = session.id;
      automation.lastError = undefined;
    } catch (error) {
      automation.lastError = error.message;
    }
    changed();
    return automation;
  }

  function tick() {
    for (const automation of list()) {
      if (automation.enabled && automation.nextRunAt && automation.nextRunAt <= now()) fire(automation);
    }
  }

  return {
    create(body) {
      const automation = fields({ mode: 'auto-edit', isolate: false, enabled: true, model: '', ...body });
      for (const key of ['name', 'prompt', 'projectId', 'provider', 'schedule']) {
        if (!automation[key]) throw new HttpError(400, 'Missing ' + key + '.');
      }
      automation.id = newId('a_');
      automation.createdAt = now();
      automation.nextRunAt = nextRun(automation.schedule);
      list().push(automation);
      changed();
      return automation;
    },
    update(id, body) {
      const automation = find(id);
      Object.assign(automation, fields(body, automation));
      if (body.schedule !== undefined || body.enabled === true) automation.nextRunAt = nextRun(automation.schedule);
      changed();
      return automation;
    },
    remove(id) {
      find(id);
      store.state.automations = list().filter(entry => entry.id !== id);
      changed();
    },
    runNow: id => fire(find(id)),
    start() {
      // A run that was due while the app was closed is skipped, not replayed.
      for (const automation of list()) if (automation.enabled) automation.nextRunAt = nextRun(automation.schedule);
      timer = setInterval(tick, 20000);
      timer.unref();
    },
    stop() { clearInterval(timer); }
  };
}
