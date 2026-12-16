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
  r.clock.time = at(6, 11, 8, 30); automation.nextRunAt = r.clock.time;   // due right now, not missed while asleep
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
  r.clock.time = at(6, 11, 12); automation.nextRunAt = r.clock.time; await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 3, 'the daily limit starts over the next day');
  r.state.settings.limits = { dailyUsd: null, monthlyUsd: 1 };
  r.clock.time = at(6, 12, 12); automation.nextRunAt = r.clock.time; await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 3, 'the monthly limit holds across days');
  assert.match(automation.history[0].note, /monthly spending limit/);
  r.state.settings.limits = { dailyUsd: null, monthlyUsd: null };
  r.clock.time = at(6, 12, 13); automation.nextRunAt = r.clock.time; await r.scheduler.tick();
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

// ---- review fixes ------------------------------------------------------------------------------

test('the most runs per day counts sessions, so holds never let a second run start, and a limit above 50 applies', async t => {
  const r = rig(t, { start: at(6, 10, 6) });
  const automation = r.scheduler.create({ ...r.base, skipIfRunning: true, maxPerDay: 1, schedule: { type: 'interval', minutes: 5 } });
  // The session is working on one tick and finished on the next, so the holds alternate between two reasons.
  for (let i = 0; i < 80; i++) {
    r.clock.time += 5 * MIN;
    const [session] = r.sessionsOf(automation);
    if (session) r.update(session, { status: i % 2 ? 'idle' : 'running' });
    await r.scheduler.tick();
  }
  assert.equal(r.sessionsOf(automation).length, 1, 'one run on a day with a limit of one');
  const runs = automation.history.filter(entry => !entry.skipped), holds = automation.history.filter(entry => entry.skipped);
  assert.equal(runs.length, 1, 'the run is still in the history');
  assert.equal(holds.length, 1, 'consecutive holds are one line whatever their reason');
  assert.equal(holds[0].count, 79);
  assert.match(holds[0].skipped, /^(running|daily-max)$/, 'the latest reason is kept');

  const big = rig(t, { start: at(6, 10, 4) });
  const many = big.scheduler.create({ ...big.base, maxPerDay: 55, schedule: { type: 'interval', minutes: 5 } });
  for (let i = 0; i < 60; i++) { big.clock.time += 5 * MIN; await big.scheduler.tick(); }
  assert.equal(big.sessionsOf(many).length, 55, 'a limit above the 50 entries of history still applies');
});

test('a hold never pushes a real run out of the history, and runs a person asked for do not count against the day', async t => {
  const r = rig(t);
  const automation = r.scheduler.create({ ...r.base, maxPerDay: 1 });
  await r.scheduler.runNow(automation.id);
  await r.scheduler.runNow(automation.id);
  r.clock.time += HOUR; await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 3, 'manual runs are not counted, so the scheduled one starts');
  // Real runs are kept under their own cap.
  const r2 = rig(t);
  const other = r2.scheduler.create(r2.base);
  for (let i = 0; i < 50; i++) { r2.clock.time += MIN; await r2.scheduler.runNow(other.id); }
  r2.state.settings.limits = { dailyUsd: 0.01, monthlyUsd: null };
  r2.sessions[0].usage.costUsd = 5;
  for (let i = 0; i < 40; i++) { r2.clock.time += HOUR; await r2.scheduler.tick(); }
  assert.equal(other.history.filter(entry => !entry.skipped).length, 50, 'all 50 runs are still listed');
  assert.ok(other.history.filter(entry => entry.skipped).length <= 20);
});

test('a due time long past (the computer slept) follows the catch-up setting instead of running as scheduled', async t => {
  const r = rig(t);
  const skip = r.scheduler.create({ ...r.base, name: 'Skip', schedule: { type: 'interval', minutes: 10 } });
  const once = r.scheduler.create({ ...r.base, name: 'Once', catchUp: 'once', schedule: { type: 'interval', minutes: 10 } });
  const prompt = r.scheduler.create({ ...r.base, name: 'On time', schedule: { type: 'interval', minutes: 10 } });
  r.clock.time += 10 * MIN + 20000;   // a normal tick, a little late
  await r.scheduler.tick();
  assert.deepEqual([skip, once, prompt].map(a => r.sessionsOf(a).length), [1, 1, 1]);
  assert.equal(skip.history[0].why, 'schedule');
  r.clock.time += 6 * HOUR;   // asleep
  await r.scheduler.tick();
  assert.equal(r.sessionsOf(skip).length, 1, 'skip: nothing runs');
  assert.equal(r.sessionsOf(once).length, 2);
  assert.equal(once.history[0].why, 'catch-up');
  assert.equal(skip.nextRunAt, r.clock.time + 10 * MIN, 'the next time is worked out from now');
  await r.scheduler.tick();
  assert.equal(r.sessionsOf(skip).length, 1);
});

test('enabled must be true or false, turning an automation on works out the next run, and the day limit must be a whole number', async t => {
  const r = rig(t);
  const automation = r.scheduler.create({ ...r.base, schedule: { type: 'interval', minutes: 10 } });
  r.scheduler.update(automation.id, { enabled: false });
  for (const bad of [1, 0, 'true', 'false', null, [], {}]) assert.throws(() => r.scheduler.update(automation.id, { enabled: bad }), /true or false/, JSON.stringify(bad));
  assert.throws(() => r.scheduler.create({ ...r.base, enabled: 1 }), /true or false/);
  assert.equal(automation.enabled, false);
  r.clock.time += 5 * HOUR;
  r.scheduler.update(automation.id, { name: 'Renamed' });   // any other change while off leaves it off
  assert.equal(automation.nextRunAt < r.clock.time, true, 'still the old time while paused');
  r.scheduler.update(automation.id, { enabled: true });
  assert.equal(automation.nextRunAt, r.clock.time + 10 * MIN, 'the stale time is replaced when it is turned on');
  await r.scheduler.tick();
  assert.equal(r.sessionsOf(automation).length, 0, 'no run fires at once');
  r.scheduler.update(automation.id, { enabled: false, name: 'x' });
  r.clock.time += HOUR;
  r.scheduler.update(automation.id, { enabled: true, name: 'y' });
  assert.equal(automation.nextRunAt, r.clock.time + 10 * MIN, 'also when other fields change in the same request');

  for (const bad of [true, false, [7], '7x', 1.5, 0, 1001, {}, '1e2', ' ']) assert.throws(() => r.scheduler.update(automation.id, { maxPerDay: bad }), /whole number from 1 to 1000/, JSON.stringify(bad));
  assert.equal(r.scheduler.update(automation.id, { maxPerDay: 7 }).maxPerDay, 7);
  assert.equal(r.scheduler.update(automation.id, { maxPerDay: ' 8 ' }).maxPerDay, 8);
  assert.equal(r.scheduler.update(automation.id, { maxPerDay: '' }).maxPerDay, null);
});

test('a spending limit that rounds to nothing is refused instead of being stored as no limit', () => {
  for (const tiny of [0.004, 0.001, 1e-9]) assert.throws(() => parseLimits({ dailyUsd: tiny }), /smallest limit is \$0\.01/);
  assert.equal(parseLimits({ dailyUsd: 0.005 }).dailyUsd, 0.01);
  assert.equal(parseLimits({ dailyUsd: 0.01 }).dailyUsd, 0.01);
  assert.throws(() => parseLimits({ dailyUsd: 0 }), /greater than zero/);
});

test('cron schedules that run more often than every 5 minutes are refused, whatever the hour', async t => {
  const { scheduler, base } = rig(t);
  const make = expr => scheduler.create({ ...base, schedule: { type: 'cron', expr } });
  for (const expr of ['* * * * *', '*/2 * * * *', '*/4 * * * *', '0,3 9 * * *', '0-4 9 * * *', '58,59 23 * * *', '0,59 0,23 * * *', '1,4 */2 * * *']) {
    assert.throws(() => make(expr), /at least 5 minutes between runs/, expr);
  }
  for (const expr of ['*/5 * * * *', '0,5,10 9 * * *', '0 * * * *', '55 23 * * *', '0 0 * * *', '30 9 * * mon-fri', '0 */2 * * *', '57,2 23,0 * * *']) {
    assert.equal(make(expr).schedule.type, 'cron', expr);
  }
});

test('usage numbers from agents are coerced where they enter, so a string or NaN cannot break the totals', async t => {
  const { app, call } = await startApp(t);
  const project = await call('POST', 'projects', { path: tempRepo(t) });
  let emit;
  app.providers.open = async (id, context) => { emit = context.emit; return { async send() { }, async close() { } }; };
  const { sessions } = await call('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: false, prompt: 'hi' });
  const id = sessions[0].id;
  for (let i = 0; i < 50 && !emit; i++) await new Promise(resolve => setTimeout(resolve, 20));
  emit.usage({ inputTokens: '5', outputTokens: NaN, costUsd: '0.5' });
  emit.usage({ inputTokens: 7, outputTokens: -3, costUsd: Infinity });
  emit.usage({ inputTokens: 3, outputTokens: 4, costUsd: 0.25 });
  emit.usage(undefined);
  const usage = (await call('GET', 'sessions/' + id)).session.usage;
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.costUsd], [10, 4, 0.25]);
  const summary = await call('GET', 'usage');
  assert.equal(summary.total.costUsd, 0.25);
  // Old saved sessions may hold anything: the summary does not throw on them either.
  app.hub.sessions().find(meta => meta.id === id).usage = { inputTokens: '9', outputTokens: null, costUsd: '1.5', turns: 1 };
  assert.deepEqual([(await call('GET', 'usage')).total.costUsd, (await call('GET', 'usage')).total.noCost], [0, 1]);
});

test('a history entry left without a session by a crash is marked as not started, and stops counting as a run', async t => {
  const r = rig(t);
  const automation = r.scheduler.create({ ...r.base, maxPerDay: 1 });
  automation.history.unshift({ at: r.clock.time, why: 'schedule' });   // logged, then the app died before the session was saved
  automation.history.unshift({ at: r.clock.time, why: 'schedule', skipped: 'running', note: 'x' }, { at: r.clock.time, why: 'manual', error: 'no folder' });
  assert.equal((await r.scheduler.tick(), r.sessionsOf(automation).length), 0);
  r.scheduler.stop();
  const state = JSON.parse(JSON.stringify(r.state));
  const again = rig(t, { state, start: r.clock.time });
  await again.scheduler.start();
  const entries = state.automations[0].history;
  assert.match(entries.find(entry => entry.why === 'schedule' && !entry.skipped).error, /closed before the session was created/);
  r.clock.time += HOUR;
  again.clock.time = r.clock.time;
  await again.scheduler.tick();
  assert.equal(again.sessionsOf(state.automations[0]).length, 1, 'the day limit of one is not used up by the entry that never started');
});
