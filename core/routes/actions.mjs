// Routes for a project's actions: list them with their state in a session, run one, read its output, stop it.
// Closed to paired devices (they are refused every route not listed in core/remote.mjs). Nothing here takes a command:
// an action runs the program the person saved in the project (PATCH /api/projects/:id), and the request body is ignored.
export async function actionsRoutes({ route, id, sub, hub }) {
  switch (route) {
    case 'GET sessions/:id/actions': return { body: hub.actions.list(id) };
    case 'GET sessions/:id/actions/:id': return { body: hub.actions.one(id, sub) };
    case 'POST sessions/:id/actions/:id': return { status: 202, body: await hub.actions.start(id, sub) };
    case 'DELETE sessions/:id/actions/:id': return { body: await hub.actions.stop(id, sub) };
    default: return undefined;
  }
}
