import { HttpError, record } from './util.mjs';

// Usage is added up from session metadata only (no transcripts). A session counts on the local day
// it was created, with everything it has used so far. Cost is whatever the agent reported: many
// agents and services report none, and those sessions are counted separately and add nothing.
const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;   // old saved sessions may hold anything
export const reported = meta => count(meta.usage?.costUsd) > 0;
const pad = n => String(n).padStart(2, '0');
export const dayKey = ts => { const d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
export const startOfDay = ts => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const daysAgo = (ts, n) => { const d = new Date(ts); d.setDate(d.getDate() - n); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const startOfMonth = ts => { const d = new Date(ts); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime(); };

// What each agent has spent in a session: the agents that were replaced (kept in meta.agents when the agent was changed), then the
// one that works now (the total less what they spent). A session that never changed agent is one entry.
export function usageByAgent(meta) {
  const sum = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
  const list = (Array.isArray(meta.agents) ? meta.agents : []).map(entry => { for (const key of Object.keys(sum)) sum[key] += count(entry.usage?.[key]); return entry; });
  const total = meta.usage || sum;
  const current = Object.fromEntries(Object.keys(sum).map(key => [key, Math.max(0, +(count(total[key]) - sum[key]).toFixed(6))]));
  return [...list.map(entry => ({ provider: entry.provider, model: entry.model, usage: entry.usage })), { provider: meta.provider, model: meta.activeModel || meta.model, usage: current, current: true }];
}

const empty = () => ({ sessions: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, noCost: 0 });
function add(total, meta) {
  total.sessions++;
  total.inputTokens += count(meta.usage?.inputTokens);
  total.outputTokens += count(meta.usage?.outputTokens);
  if (reported(meta)) total.costUsd = +(total.costUsd + meta.usage.costUsd).toFixed(6); else total.noCost++;
}

// Totals for the sessions created from `since` on.
export function totalSince(metas, since) {
  const total = empty();
  for (const meta of metas) if (meta.createdAt >= since) add(total, meta);
  return total;
}

export function usageSummary(metas, { days = 30, now = Date.now(), projectName = id => id } = {}) {
  const first = daysAgo(now, days - 1);
  const perDay = new Map(), agents = {}, projects = {}, total = empty();
  for (let t = first; t <= now;) {
    perDay.set(dayKey(t), empty());
    const next = new Date(t); next.setDate(next.getDate() + 1); t = next.getTime();
  }
  for (const meta of metas) {
    if (!(meta.createdAt >= first && meta.createdAt <= now)) continue;
    const bucket = perDay.get(dayKey(meta.createdAt));
    if (!bucket) continue;
    add(bucket, meta);
    for (const slice of usageByAgent(meta)) add(agents[slice.provider || 'unknown'] ||= empty(), { usage: slice.usage });   // each agent gets what it spent, not the whole session
    add(projects[meta.projectId || 'unknown'] ||= empty(), meta);
    add(total, meta);
  }
  const list = map => Object.entries(map).map(([id, value]) => ({ id, ...value })).sort((a, b) => b.costUsd - a.costUsd || b.sessions - a.sessions);
  return {
    days, total,
    perDay: [...perDay].map(([date, value]) => ({ date, ...value })),
    agents: list(agents),
    projects: list(projects).map(entry => ({ ...entry, name: projectName(entry.id) })),
    periods: { today: totalSince(metas, startOfDay(now)), week: totalSince(metas, daysAgo(now, 6)), month: totalSince(metas, daysAgo(now, 29)) }
  };
}

// Spending limits, in US dollars: { dailyUsd, monthlyUsd }, each a positive number or null for no limit.
export function parseLimits(input, current = {}) {
  if (!record(input)) throw new HttpError(400, 'Send the limits as an object.');
  const out = { dailyUsd: current.dailyUsd ?? null, monthlyUsd: current.monthlyUsd ?? null };
  for (const key of ['dailyUsd', 'monthlyUsd']) {
    if (!(key in input)) continue;
    const given = input[key];
    if (given === null || given === '') { out[key] = null; continue; }
    const amount = typeof given === 'number' ? given : /^\d+(\.\d{1,2})?$/.test(String(given).trim()) ? Number(given) : NaN;
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e6) throw new HttpError(400, 'Enter a limit in US dollars greater than zero, or leave it empty for no limit.');
    out[key] = Math.round(amount * 100) / 100;
    if (out[key] <= 0) throw new HttpError(400, 'The smallest limit is $0.01. Leave it empty for no limit.');
  }
  return out;
}

// Why automations should not start a session right now, or null. Only reported cost counts.
export function limitReason(limits, metas, now) {
  if (!limits) return null;
  const check = (limit, since, label) => {
    if (!limit) return null;
    const spent = totalSince(metas, since).costUsd;
    return spent >= limit ? 'The ' + label + ' spending limit is reached ($' + spent.toFixed(2) + ' of $' + limit.toFixed(2) + ' reported).' : null;
  };
  return check(limits.dailyUsd, startOfDay(now), 'daily') || check(limits.monthlyUsd, startOfMonth(now), 'monthly');
}
