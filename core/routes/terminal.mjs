// Routes for the terminal panel. Closed to paired devices (core/remote.mjs lists the only routes a device may use).
// The one route that puts bytes into a terminal is the POST below, which takes them from a JSON body the person's
// own browser sent with the launch token. No other module in the app writes to a terminal.
import { HttpError, record } from '../util.mjs';

const only = (body, ...keys) => { if (!record(body) || Object.keys(body).some(key => !keys.includes(key))) throw new HttpError(400, 'Send only ' + keys.map(key => '"' + key + '"').join(', ') + '.'); };

export async function terminalRoutes({ route, id, sub, body, hub, request, response }) {
  switch (route) {
    case 'GET sessions/:id/terminals': return { body: await hub.terminals.state(id) };
    case 'POST sessions/:id/terminals': {
      only(body, 'rows', 'cols');
      return { status: 201, body: { terminal: await hub.terminals.start(id, body) } };
    }
    case 'GET sessions/:id/terminals/:id/stream': hub.terminals.stream(id, sub, request, response); return { stream: true };
    case 'POST sessions/:id/terminals/:id/input': {
      only(body, 'data', 'bin');
      if (typeof body.data === 'string' === (typeof body.bin === 'string')) throw new HttpError(400, 'Send the typed text as "data" or, for raw bytes, "bin".');
      hub.terminals.write(id, sub, typeof body.data === 'string' ? Buffer.from(body.data, 'utf8') : Buffer.from(body.bin, 'latin1'));
      return { body: { ok: true } };
    }
    case 'POST sessions/:id/terminals/:id/resize': {
      only(body, 'rows', 'cols');
      hub.terminals.resize(id, sub, body.rows, body.cols);
      return { body: { ok: true } };
    }
    case 'DELETE sessions/:id/terminals/:id': await hub.terminals.close(id, sub); return { body: { ok: true } };
    default: return undefined;
  }
}
