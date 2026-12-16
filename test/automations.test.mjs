import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createScheduler, nextRun } from '../core/scheduler.mjs';
import { limitReason, parseLimits, usageSummary } from '../core/usage.mjs';
import { cleanup, startApp, tempRepo } from './helpers.mjs';

const at = (month, day, hours = 0, minutes = 0) => new Date(2026, month - 1, day, hours, minutes).getTime();   // local time
const MIN = 60000, HOUR = 3600000;

// A scheduler on a clock the test moves, with a hub that makes sessions the test can finish.
function rig(t, { state: saved, sessions = [], start = at(6, 10, 8) } = {}) {
  const clock = { time: start };
  const state = saved || { automations: [], projects: [{ id: 'p1' }], settings: { limits: { dailyUsd: null, monthlyUsd: null } } };
  const listeners = new Set();
  let count = 0;
  const hub = {
    broadcast() {}, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }, sessions: () => sessions,
    async createSessions(options) {
      const meta = { id: 's_' + ++count + '_' + Math.random().toString(16).slice(2, 6), status: 'running', createdAt: clock.time, provider: options.agents[0].provider, projectId: options.projectId,
        automationId: options.automationId, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
      sessions.push(meta);
      return [meta];
    }
  };
  const make = () => {
    const scheduler = createScheduler({ store: { state, save() {} }, hub, clock: () => clock.time });
    cleanup(t, () => scheduler.stop());
    return scheduler;
  };
  const scheduler = make();
  // Say what happened to a session, as the app does whenever a session changes.
  const update = (meta, patch) => { Object.assign(meta, patch); for (const listener of listeners) listener({ type: 'session', session: meta }); };
  const base = { name: 'Check', prompt: 'Look', projectId: 'p1', provider: 'demo', schedule: { type: 'interval', minutes: 60 }, skipIfRunning: false };
  return { clock, state, sessions, scheduler, make, update, base, hub,
    sessionsOf: automation => sessions.filter(meta => meta.automationId === automation.id) };
}

test('interval and daily schedules still compute as before, and cron schedules are accepted', () => {
  assert.equal(nextRun({ type: 'interval', minutes: 30 }, at(6, 1, 9)), at(6, 1, 9, 30));
  assert.equal(nextRun({ type: 'daily', time: '09:30', days: [1, 3] }, at(6, 1, 10)), at(6, 3, 9, 30));
  assert.equal(nextRun({ type: 'cron', expr: '30 9 * * 1-5' }, at(6, 5, 10)), at(6, 8, 9, 30));
});

test('schedules are validated and stored in their own form', async t => {
  const { scheduler, base } = rig(t);
  const interval = scheduler.create(base);
  assert.deepEqual(interval.schedule, { type: 'interval', minutes: 60 });
  assert.deepEqual(scheduler.create({ ...base, schedule: { type: 'daily', time: '07:00' } }).schedule, { type: 'daily', time: '07:00' });
  assert.deepEqual(scheduler.create({ ...base, schedule: { type: 'cron', expr: '  */10   9 * * mon-fri ' } }).schedule, { type: 'cron', expr: '*/10 9 * * mon-fri' });
  assert.throws(() => scheduler.create({ ...base, schedule: { type: 'cron', expr: '* * *' } }), /five fields/);
  assert.throws(() => scheduler.create({ ...base, schedule: { type: 'cron', expr: '0 0 31 2 *' } }), /never runs/);
  assert.throws(() => scheduler.create({ ...base, catchUp: 'always' }), /skip missed runs or run once/);
  assert.throws(() => scheduler.create({ ...base, maxPerDay: 0 }), /whole number from 1 to 1000/);
  assert.equal(interval.catchUp, 'skip');
  assert.equal(scheduler.create({ ...base, skipIfRunning: undefined }).skipIfRunning, true, 'on unless turned off');
  assert.equal(scheduler.update(interval.id, { maxPerDay: '3', catchUp: 'once' }).maxPerDay, 3);
});

test('catching up runs once however many runs were missed, and skipping runs none', async t => {
  const r = rig(t);
  const once = r.scheduler.create({ ...r.base, name: 'Once', catchUp: 'once', schedule: { type: 'interval', minutes: 10 } });
  const skip = r.scheduler.create({ ...r.base, name: 'Skip', schedule: { type: 'interval', minutes: 10 } });
  const fine = r.scheduler.create({ ...r.base, name: 'Not late', catchUp: 'once', schedule: { type: 'interval', minutes: 600 } });
  const paused = r.scheduler.create({ ...r.base, name: 'Paused', catchUp: 'once', enabled: false, schedule: { type: 'interval', minutes: 10 } });
  r.clock.time += 5 * HOUR;   // the app was closed: thirty runs of the first two were missed
  const again = r.make();
  await again.start();
  assert.equal(r.sessionsOf(once).length, 1);
  assert.equal(r.sessionsOf(skip).length, 0);
  assert.equal(r.sessionsOf(fine).length, 0, 'nothing was due');
  assert.equal(r.sessionsOf(paused).length, 0, 'a paused automation is not caught up');
  assert.deepEqual(once.history.map(entry => entry.why), ['catch-up']);
  assert.equal(skip.history.length, 0);
  assert.equal(once.nextRunAt, r.clock.time + 10 * MIN, 'the schedule carries on from now');
  assert.equal(skip.nextRunAt, r.clock.time + 10 * MIN);
  await again.tick();
  assert.equal(r.sessionsOf(once).length, 1, 'nothing more is due right after catching up');
  r.clock.time += 10 * MIN;
  await again.tick();
  assert.deepEqual(once.history.map(entry => entry.why), ['schedule', 'catch-up']);
});

test('a missed run is not caught up when the app stopped and started within one interval', async t => {
  const r = rig(t);
  const automation = r.scheduler.create({ ...r.base, catchUp: 'once', schedule: { type: 'daily', time: '09:00' } });
  r.clock.time = at(6, 10, 8, 55);
  await r.make().start();
  assert.equal(r.sessionsOf(automation).length, 0);
});

test('history records why each run started, the session, how it ended and its cost', async t => {
  const r = rig(t);
  const automation = r.scheduler.create({ ...r.base });
  await r.scheduler.start();
  r.clock.time += HOUR;
  await r.scheduler.tick();
  await r.scheduler.runNow(automation.id);
  const [manual, scheduled] = automation.history;
  assert.deepEqual([manual.why, scheduled.why], ['manual', 'schedule']);
  assert.equal(scheduled.sessionId, r.sessions[0].id);
  assert.equal(scheduled.ended, 'running');
  r.update(r.sessions[0], { status: 'idle', usage: { inputTokens: 5, outputTokens: 2, costUsd: 0.25, turns: 1 } });
  assert.equal(scheduled.ended, 'finished');
  assert.equal(scheduled.costUsd, 0.25);
  r.update(r.sessions[1], { status: 'error' });
  assert.equal(manual.ended, 'failed');
  assert.equal(manual.costUsd, undefined, 'no cost is recorded when none was reported');
  r.update(r.sessions[1], { status: 'idle', stopped: true });
  assert.equal(manual.ended, 'stopped');
  r.update(r.sessions[1], { status: 'running', stopped: undefined });
  assert.equal(manual.ended, 'running');
});

test('a session that could not be started is recorded with the reason', async t => {
  const r = rig(t);
  r.hub.createSessions = async () => { throw new Error('The project folder is missing.'); };
  const automation = r.scheduler.create(r.base);
  await r.scheduler.runNow(automation.id);
  assert.equal(automation.history[0].error, 'The project folder is missing.');
  assert.equal(automation.history[0].sessionId, undefined);
  assert.equal(automation.lastError, 'The project folder is missing.');
});

test('only the last 50 runs are kept, newest first', async t => {
  const r = rig(t);
  const automation = r.scheduler.create(r.base);
  for (let i = 0; i < 60; i++) { r.clock.time += MIN; await r.scheduler.runNow(automation.id); }
  assert.equal(automation.history.length, 50);
  assert.equal(automation.history[0].at, r.clock.time);
  assert.equal(automation.history[49].at, r.clock.time - 49 * MIN);
});

test('history and sessions survive a restart, and the history is brought up to date at start', async t => {
  const r = rig(t);
  const automation = r.scheduler.create({ ...r.base, catchUp: 'once' });
  await r.scheduler.runNow(automation.id);
  await r.scheduler.runNow(automation.id);
  const [second, first] = automation.history;
  r.scheduler.stop();
  const state = JSON.parse(JSON.stringify(r.state));   // what state.json holds
  const [kept, gone] = r.sessions;
  const sessions = [{ ...kept, status: 'idle', note: 'The app restarted while this session was working. Send a message to continue.' }];   // the other was deleted
  r.clock.time += 3 * HOUR;
  const second2 = rig(t, { state, sessions, start: r.clock.time });
  await second2.scheduler.start();
  const restored = state.automations[0];
  assert.equal(restored.history.length, 3, 'the two earlier runs and the catch-up');
  assert.equal(restored.history.find(entry => entry.sessionId === kept.id).ended, 'stopped');
  assert.equal(restored.history.find(entry => entry.sessionId === gone.id).ended, 'removed');
  assert.equal(restored.history[0].why, 'catch-up');
  assert.ok(second && first);
});

test('the most runs per day holds back scheduled runs, not manual ones, and starts over the next day', async t => {
  const r = rig(t, { start: at(6, 10, 8) });
  const automation = r.scheduler.create({ ...r.base, maxPerDay: 2, schedule: { type: 'interval', minutes: 60 } });
  for (let i = 0; i < 4; i++) { r.clock.time += HOUR; await r.scheduler.tick(); }
  assert.equal(r.sessionsOf(automation).length, 2);
  assert.equal(automation.history[0].skipped, 'daily-max');
  assert.match(automation.history[0].note, /most allowed/);
  assert.equal(automation.history[0].count, 2, 'the two held-back runs share one line');
  await r.scheduler.runNow(automation.id);
  assert.equal(r.sessionsOf(automation).length, 3, 'a person asking is never held back');
  r.clock.time = at(6, 11, 8, 30);
  await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 4, 'a new day');
});

test('a run does not start while the previous one is still working, unless that is turned off', async t => {
  const r = rig(t);
  const guarded = r.scheduler.create({ ...r.base, name: 'Guarded', skipIfRunning: true });
  const free = r.scheduler.create({ ...r.base, name: 'Free', skipIfRunning: false });
  await r.scheduler.start();
  for (let i = 0; i < 3; i++) { r.clock.time += HOUR; await r.scheduler.tick(); }
  assert.equal(r.sessionsOf(guarded).length, 1);
  assert.equal(r.sessionsOf(free).length, 3);
  assert.equal(guarded.history[0].skipped, 'running');
  assert.match(guarded.history[0].note, /still working/);
  r.update(r.sessionsOf(guarded)[0], { status: 'waiting' });
  r.clock.time += HOUR; await r.scheduler.tick();
  assert.match(guarded.history[0].note, /waiting for approval/);
  r.update(r.sessionsOf(guarded)[0], { status: 'idle' });
  r.clock.time += HOUR; await r.scheduler.tick();
  assert.equal(r.sessionsOf(guarded).length, 2, 'the previous run ended');
  assert.equal(guarded.history[0].why, 'schedule');
});

test('a spending limit stops automations from starting sessions, never a person and never a running session', async t => {
  const r = rig(t, { start: at(6, 10, 12) });
  const automation = r.scheduler.create({ ...r.base, name: 'Limited' });
  r.state.settings.limits = { dailyUsd: 1, monthlyUsd: 20 };
  // A session a person started this morning, which reported $0.80, and one that reported nothing.
  r.sessions.push({ id: 's_person1', status: 'running', createdAt: at(6, 10, 9), usage: { costUsd: 0.8, inputTokens: 1, outputTokens: 1, turns: 1 } },
    { id: 's_person2', status: 'idle', createdAt: at(6, 10, 9), usage: { costUsd: 0, inputTokens: 1, outputTokens: 1, turns: 1 } });
  r.clock.time += HOUR; await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 1, 'under the limit');
  r.update(r.sessions.find(meta => meta.id === 's_person1'), { usage: { costUsd: 1.05, inputTokens: 1, outputTokens: 1, turns: 2 } });
  r.clock.time += HOUR; await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 1, 'over the daily limit');
  assert.equal(automation.history[0].skipped, 'spend');
  assert.match(automation.history[0].note, /daily spending limit is reached \(\$1\.05 of \$1\.00 reported\)/);
  assert.equal(r.sessions.find(meta => meta.id === 's_person1').status, 'running', 'nothing is stopped');
  await r.scheduler.runNow(automation.id);
  assert.equal(r.sessionsOf(automation).length, 2, 'a run a person asks for is never blocked');
  r.clock.time = at(6, 11, 12); await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 3, 'the daily limit starts over the next day');
  r.state.settings.limits = { dailyUsd: null, monthlyUsd: 1 };
  r.clock.time = at(6, 12, 12); await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 3, 'the monthly limit holds across days');
  assert.match(automation.history[0].note, /monthly spending limit/);
  r.state.settings.limits = { dailyUsd: null, monthlyUsd: null };
  r.clock.time = at(6, 12, 13); await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 4, 'no limit set');
});

test('limits count only reported cost, say so, and are validated', () => {
  const metas = [{ createdAt: at(6, 10, 9), usage: { costUsd: 0 } }, { createdAt: at(6, 10, 10), usage: {} }, { createdAt: at(6, 10, 11) }];
  assert.equal(limitReason({ dailyUsd: 0.01 }, metas, at(6, 10, 12)), null, 'sessions that reported no cost add nothing');
  assert.deepEqual(parseLimits({ dailyUsd: '2.5', monthlyUsd: null }), { dailyUsd: 2.5, monthlyUsd: null });
  assert.deepEqual(parseLimits({ monthlyUsd: 40 }, { dailyUsd: 3, monthlyUsd: null }), { dailyUsd: 3, monthlyUsd: 40 });
  assert.deepEqual(parseLimits({ dailyUsd: '' }, { dailyUsd: 3 }), { dailyUsd: null, monthlyUsd: null });
  for (const bad of ['abc', -1, 0, '1e3', '$5', 1e9]) assert.throws(() => parseLimits({ dailyUsd: bad }), /US dollars greater than zero/, String(bad));
});

test('usage is added up per day, agent and project from session metadata', () => {
  const now = at(6, 10, 15);
  const meta = (day, hour, provider, projectId, costUsd, inputTokens = 100, outputTokens = 10) => ({ createdAt: at(6, day, hour), provider, projectId, usage: { costUsd, inputTokens, outputTokens, turns: 1 } });
  const metas = [meta(10, 9, 'claude', 'p1', 0.5), meta(10, 10, 'codex', 'p1', 0), meta(9, 9, 'claude', 'p2', 1.25), meta(1, 9, 'claude', 'p1', 4), meta(10, 11, 'gemini', 'p2', 0, 7, 3)];
  const summary = usageSummary(metas, { days: 7, now, projectName: id => 'Project ' + id });
  assert.equal(summary.perDay.length, 7);
  assert.deepEqual(summary.perDay.at(-1), { date: '2026-06-10', sessions: 3, inputTokens: 207, outputTokens: 23, costUsd: 0.5, noCost: 2 });
  assert.equal(summary.perDay.at(-2).costUsd, 1.25);
  assert.equal(summary.total.sessions, 4, 'the session from the 1st is outside seven days');
  assert.equal(summary.total.noCost, 2);
  assert.deepEqual(summary.agents.map(a => [a.id, a.sessions, a.costUsd, a.noCost]), [['claude', 2, 1.75, 0], ['codex', 1, 0, 1], ['gemini', 1, 0, 1]]);
  assert.deepEqual(summary.projects.map(p => [p.name, p.sessions, p.costUsd]), [['Project p2', 2, 1.25], ['Project p1', 2, 0.5]]);
  assert.deepEqual([summary.periods.today.sessions, summary.periods.week.sessions, summary.periods.month.sessions], [3, 4, 5]);
  assert.equal(summary.periods.month.costUsd, 5.75);
});

test('GET /api/usage reports totals and the sessions with no reported cost, and limits are saved from settings', async t => {
  const repo = tempRepo(t);
  const { call, start, until, app } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [a, b] = [(await start(project.id, 'one', { mode: 'full' }))[0], (await start(project.id, 'two', { mode: 'full' }))[0]];
  await until(a.id, v => v.session.status === 'idle');
  await until(b.id, v => v.session.status === 'idle');
  for (const meta of app.hub.sessions()) meta.usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 };   // the demo agent reports nothing
  Object.assign(app.hub.sessions().find(meta => meta.id === a.id).usage, { inputTokens: 1200, outputTokens: 300, costUsd: 0.4 });
  const usage = await call('GET', 'usage?days=7');
  assert.equal(usage.days, 7);
  assert.equal(usage.total.sessions, 2);
  assert.equal(usage.total.costUsd, 0.4);
  assert.equal(usage.total.noCost, 1);
  assert.equal(usage.total.inputTokens, 1200);
  assert.equal(usage.perDay.at(-1).sessions, 2);
  assert.equal(usage.agents[0].id, 'demo');
  assert.equal(usage.projects[0].name, project.name);
  assert.equal(usage.spent.today.noCost, 1);
  assert.deepEqual(usage.limits, { dailyUsd: null, monthlyUsd: null });
  for (const days of ['0', '400', 'x', '1.5']) await assert.rejects(call('GET', 'usage?days=' + days), /400/, days);

  const saved = await call('PUT', 'settings', { limits: { dailyUsd: '5', monthlyUsd: 50 } });
  assert.deepEqual(saved.limits, { dailyUsd: 5, monthlyUsd: 50 });
  assert.deepEqual((await call('GET', 'state')).settings.limits, { dailyUsd: 5, monthlyUsd: 50 });
  await assert.rejects(call('PUT', 'settings', { limits: { dailyUsd: 'lots' } }), /400/);
  assert.deepEqual((await call('GET', 'usage')).limits, { dailyUsd: 5, monthlyUsd: 50 }, 'a refused change leaves the limits alone');
});

test('an automation made through the API keeps its guards and shows its history in the state', async t => {
  const repo = tempRepo(t);
  const { call, until } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const automation = await call('POST', 'automations', { name: 'Nightly', prompt: 'Look', projectId: project.id, provider: 'demo', mode: 'full',
    schedule: { type: 'cron', expr: '0 3 * * *' }, catchUp: 'once', maxPerDay: 4 });
  assert.equal(automation.catchUp, 'once');
  assert.equal(automation.maxPerDay, 4);
  assert.equal(automation.skipIfRunning, true);
  const preview = await call('POST', 'automations/preview', { schedule: { type: 'cron', expr: '0 3 * * *' } });
  assert.equal(preview.runs.length, 3);
  assert.equal(preview.runs[0], automation.nextRunAt);
  assert.ok(preview.runs[1] - preview.runs[0] >= 23 * HOUR && preview.runs[1] - preview.runs[0] <= 25 * HOUR);
  assert.equal((await call('POST', 'automations/preview', { schedule: { type: 'interval', minutes: 10 } })).runs.length, 3);
  assert.match((await call('POST', 'automations/preview', { schedule: { type: 'cron', expr: 'nope' } })).error, /five fields/);
  const ran = await call('POST', 'automations/' + automation.id + '/run', {});
  await until(ran.lastSessionId, v => v.session.status === 'idle');
  const state = await call('GET', 'state');
  assert.equal(state.automations[0].history[0].why, 'manual');
  assert.equal(state.automations[0].history[0].sessionId, ran.lastSessionId);
  assert.equal(state.automations[0].history[0].ended, 'finished');
});

test('the usage, preview and settings routes check the token, the Host and the Origin', async t => {
  const { app, base } = await startApp(t);
  const cookie = 'agentsutra_session=' + app.token;
  const send = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port: app.port, path, method, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } },
      response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    req.on('error', reject);
    req.end(data);
  });
  const routes = [['GET', '/api/usage', undefined], ['POST', '/api/automations/preview', { schedule: { type: 'interval', minutes: 10 } }], ['PUT', '/api/settings', { limits: { dailyUsd: 1 } }]];
  for (const [method, path, body] of routes) {
    const label = method + ' ' + path;
    assert.equal(await send(method, path, { body, headers: { host: '127.0.0.1:' + app.port, cookie } }), 200, label);
    assert.equal(await send(method, path, { body, headers: { host: '127.0.0.1:' + app.port } }), 401, label + ' without the token');
    assert.equal(await send(method, path, { body, headers: { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=wrong' } }), 401, label + ' with a wrong token');
    assert.equal(await send(method, path, { body, headers: { host: 'evil.example', cookie } }), 403, label + ' with a foreign Host');
    assert.equal(await send(method, path, { body, headers: { host: '127.0.0.1:' + app.port, cookie, origin: 'http://evil.example' } }), 403, label + ' with a foreign Origin');
  }
  assert.ok(base);
});
