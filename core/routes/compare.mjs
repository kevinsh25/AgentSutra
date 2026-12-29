// Routes for project checks and setup commands, picking a candidate, handing a session over and exporting its patch.
// The logic lives in core/hub.mjs; the token, Host and Origin checks happen before any route runs.
export async function compareRoutes({ route, id, body, hub }) {
  switch (route) {
    case 'PATCH projects/:id': return { body: await hub.updateProject(id, body) };
    case 'GET sessions/:id/check': return { body: hub.checkOutput(id) };
    case 'POST sessions/:id/check': return { status: 202, body: await hub.startCheck(id) };
    case 'DELETE sessions/:id/check': return { body: await hub.stopCheck(id) };
    case 'GET sessions/:id/setup': return { body: hub.setupOutput(id) };
    case 'POST sessions/:id/setup': return { status: 202, body: hub.setupAction(id, body) };
    case 'DELETE sessions/:id/setup': return { body: await hub.stopSetup(id) };
    case 'POST sessions/:id/pick': return { body: hub.pick(id, body.picked) };
    case 'POST sessions/:id/handoff': return { status: 201, body: { session: await hub.handoff(id, body) } };
    case 'GET sessions/:id/brief': return { body: await hub.brief(id) };
    case 'GET sessions/:id/patch': {
      const { bytes, name } = await hub.patch(id);
      return { bytes, headers: { 'content-type': 'text/x-diff; charset=utf-8', 'content-disposition': 'attachment; filename="' + name + '"', 'x-content-type-options': 'nosniff' } };
    }
    default: return undefined;
  }
}
