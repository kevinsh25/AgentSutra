// Routes for the per-message checkpoints of a session: what each turn changed, and putting the files back.
// The logic is in core/checkpoints.mjs. A paired device reaches none of these (they are not in DEVICE_ROUTES), and restoring
// refuses a device by itself as well.
import { HttpError } from '../util.mjs';

export async function checkpointRoutes({ route, id, sub, hub, device }) {
  switch (route) {
    case 'GET sessions/:id/checkpoints': return { body: await hub.checkpoints.overview(id) };
    case 'GET sessions/:id/checkpoints/:id/diff': return { body: await hub.checkpoints.diff(id, Number(sub)) };
    case 'POST sessions/:id/checkpoints/:id/restore':
      if (device) throw new HttpError(403, 'Restoring files is done at the computer, not from a paired device.');
      return { body: await hub.checkpoints.restore(id, Number(sub)) };
    default: return undefined;
  }
}
