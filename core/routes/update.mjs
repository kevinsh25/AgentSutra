// Routes for bringing a session's branch up to date with its base branch, and for undoing a merge. The logic is in core/update.mjs.
// A paired device sees that an update is waiting (the diff says so) but reaches none of these: they are not in DEVICE_ROUTES, and
// each refuses a device by itself as well.
import { HttpError } from '../util.mjs';

const ACTIONS = new Set(['abort', 'ask', 'finish', 'resolve']);

export async function updateRoutes({ route, id, sub, body, hub, device }) {
  const closed = () => { if (device) throw new HttpError(403, 'Updating a branch and undoing a merge are done at the computer, not from a paired device.'); };
  switch (route) {
    case 'GET sessions/:id/update': closed(); return { body: await hub.update.status(id) };
    case 'POST sessions/:id/update': closed(); return { body: await hub.update.start(id) };
    case 'POST sessions/:id/update/:id':
      closed();
      if (!ACTIONS.has(sub)) throw new HttpError(404, 'Unknown update action.');
      if (sub === 'resolve') return { body: await hub.update.resolve(id, body.file) };
      if (sub === 'finish') return { body: await hub.update.finish(id, { includeOthers: body.includeOthers === true }) };
      return { body: await hub.update[sub](id) };
    case 'POST sessions/:id/revert': closed(); return { body: await hub.update.revert(id) };
    default: return undefined;
  }
}
