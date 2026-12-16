// The person's routes for team runs: start a team, see it, stop it or one worker. The logic lives in core/team.mjs.
// The token, Host and Origin checks happen before any route runs, and none of these is open to a paired device.
// The lead's own routes (/api/team-mcp/...) are not here: they take the team's capability instead, see serve() there.
export async function teamRoutes({ route, id, sub, body, teams }) {
  switch (route) {
    case 'GET teams': return { body: { teams: await teams.list(), leads: teams.leads() } };
    case 'POST teams': return { status: 201, body: await teams.create(body) };
    case 'GET teams/:id': return { body: await teams.view(id) };
    case 'POST teams/:id/stop': return { body: await teams.stop(id) };
    case 'POST teams/:id/workers/:id/stop': return { body: await teams.stopWorker(id, sub) };
    default: return undefined;
  }
}
