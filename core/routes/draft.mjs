// Routes for "Draft": a commit message or a pull request text written by one of the person's model connections, on a click.
// Owner only: none of these is in DEVICE_ROUTES, so a paired device is refused before it gets here, and no automation calls them.
export async function draftRoutes({ route, id, body, hub }) {
  switch (route) {
    case 'GET sessions/:id/draft': return { body: hub.review.draftInfo(id) };
    case 'POST sessions/:id/draft': return { body: await hub.review.draftWrite(id, body) };
  }
  return undefined;
}
