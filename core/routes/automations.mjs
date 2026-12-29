// Routes for usage totals and for previewing a schedule. Like the other route modules, return
// { status, body } to answer or undefined to pass. Only a person's browser calls these; paired
// devices are refused by the default-deny list in core/remote.mjs.
import { nextRuns, parseSchedule } from '../scheduler.mjs';
import { startOfDay, startOfMonth, totalSince, usageSummary } from '../usage.mjs';
import { HttpError, now } from '../util.mjs';

export async function automationRoutes({ method, parts, url, body, store, hub, scheduler }) {
  // A webhook automation's secret is in the reply that made it, once, and nowhere else.
  const withSecret = (automation, status = 200) => {
    const webhookSecret = scheduler.takeSecret(automation.id);
    return { status, body: webhookSecret ? { ...automation, webhookSecret } : automation };
  };
  if (method === 'POST' && parts.length === 1 && parts[0] === 'automations') return withSecret(scheduler.create(body), 201);
  if (method === 'PATCH' && parts.length === 2 && parts[0] === 'automations') return withSecret(scheduler.update(parts[1], body));
  if (method === 'POST' && parts.length === 3 && parts[0] === 'automations' && parts[2] === 'secret') {
    scheduler.rotateSecret(parts[1]);
    return withSecret(scheduler.update(parts[1], {}));
  }
  if (method === 'GET' && parts.length === 1 && parts[0] === 'usage') {
    const asked = Number(url.searchParams.get('days') ?? 30);
    if (!Number.isInteger(asked) || asked < 1 || asked > 366) throw new HttpError(400, 'Ask for between 1 and 366 days.');
    const t = now(), metas = hub.sessions();
    const names = new Map(store.state.projects.map(project => [project.id, project.name]));
    return { body: {
      ...usageSummary(metas, { days: asked, now: t, projectName: id => names.get(id) || 'Removed project' }),
      limits: store.state.settings.limits,
      // What the spending limits are measured against: today and this calendar month.
      spent: { today: totalSince(metas, startOfDay(t)), month: totalSince(metas, startOfMonth(t)) }
    } };
  }
  if (method === 'POST' && parts.length === 2 && parts[0] === 'automations' && parts[1] === 'preview') {
    // A schedule that cannot be used is an answer, not a failure: the form shows it while the person types.
    try { return { body: { runs: nextRuns(parseSchedule(body.schedule), now(), 3) } }; }
    catch (error) { if (error instanceof HttpError) return { body: { runs: [], error: error.message } }; throw error; }
  }
  return undefined;
}
