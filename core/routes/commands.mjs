// Routes for the commands panel: run a command a person typed, read the output and history, stop it.
// Closed to paired devices (they are refused every route not listed in core/remote.mjs). The command is
// taken only from a JSON string in the request body; see core/commands.mjs.
import { HttpError, record } from '../util.mjs';

export async function commandsRoutes({ route, id, body, hub, url }) {
  switch (route) {
    case 'GET sessions/:id/commands': return { body: hub.commands.state(id, { runningOnly: url.searchParams.get('running') === '1' }) };
    case 'POST sessions/:id/commands': {
      if (!record(body) || Object.keys(body).some(key => key !== 'command')) throw new HttpError(400, 'Send {"command": "..."} and nothing else.');
      return { status: 202, body: { run: hub.commands.start(id, body.command) } };
    }
    case 'DELETE sessions/:id/commands': return { body: await hub.commands.stop(id) };
    default: return undefined;
  }
}
