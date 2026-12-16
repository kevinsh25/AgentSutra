// Routes for comments on diff lines, publishing a session's branch and reading its pull request.
// The logic lives in core/comments.mjs, core/publish.mjs and core/pull.mjs; the token, Host and Origin checks run before any of this.
export async function reviewRoutes({ route, id, sub, body, hub }) {
  const { review } = hub;
  switch (route) {
    case 'GET sessions/:id/comments': return { body: await review.list(id) };
    case 'POST sessions/:id/comments': return { status: 201, body: await review.create(id, body) };
    case 'POST sessions/:id/comments/:id': if (sub === 'send') return { body: await review.send(id, body) }; break;
    case 'PATCH sessions/:id/comments/:id': return { body: review.edit(id, sub, body) };
    case 'DELETE sessions/:id/comments/:id': return { body: review.remove(id, sub) };
    case 'GET sessions/:id/publish': return { body: await review.plan(id) };
    case 'POST sessions/:id/publish': return { body: await review.publish(id, body) };
    case 'GET sessions/:id/pull': return { body: await review.pull(id) };
  }
  return undefined;
}
