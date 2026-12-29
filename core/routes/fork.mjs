// Routes for forking a conversation from one of the person's messages and for continuing a session with another agent. The logic
// is in core/fork.mjs. A paired device reaches neither (they are not in DEVICE_ROUTES), and each refuses a device by itself as well.
import { HttpError } from '../util.mjs';

export async function forkRoutes({ route, id, body, hub, device }) {
  switch (route) {
    case 'POST sessions/:id/fork': {
      if (device) throw new HttpError(403, 'Forking a conversation is done at the computer, not from a paired device.');
      const session = await hub.fork(id, body);
      return { status: 201, body: { session } };
    }
    case 'POST sessions/:id/continue': {
      if (device) throw new HttpError(403, 'Changing the agent of a session is done at the computer, not from a paired device.');
      return { body: { session: await hub.switchAgent(id, body) } };
    }
    default: return undefined;
  }
}
