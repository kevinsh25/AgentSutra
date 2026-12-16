// Routes for the project dashboard. Return { status, body } to answer a
// request, or undefined to let the next handler look at it. The logic lives in
// core/dashboard.mjs.
import { dashboardFor } from '../dashboard.mjs';

export async function dashboardRoutes(ctx) {
  const { method, parts } = ctx;
  if (parts[0] !== 'dashboard') return undefined;
  if (method === 'GET' && parts.length === 1) {
    return { body: await dashboardFor(ctx).overview({ fresh: ctx.url.searchParams.get('fresh') === '1' }) };
  }
  if (method === 'POST' && parts.length === 2 && parts[1] === 'cleanup') {
    return { body: await dashboardFor(ctx).cleanup(ctx.body) };
  }
  return undefined;
}
