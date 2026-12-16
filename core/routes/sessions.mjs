// Routes for searching sessions, exporting one as Markdown, files attached to prompts and a connection's
// context window. The token, Host and Origin checks happen before any route runs.
import { exportMarkdown, exportName, savedKeys } from '../export.mjs';
import { loadAttachment, removeAttachment, saveAttachment } from '../attachments.mjs';
import { searchSessions } from '../search.mjs';
import { checkWindow, WINDOW_RANGE } from '../sutra/compact.mjs';
import { HttpError } from '../util.mjs';

const ascii = name => name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'file';

export async function sessionRoutes({ route, method, parts, id, sub, body, url, store, hub, providers }) {
  switch (route) {
    case 'GET search': {
      const agents = new Map(providers.list().map(provider => [provider.id, provider.label]));
      return { body: await searchSessions({ query: url.searchParams.get('q'), sessions: hub.sessions(), dir: store.sessionDir, projects: store.state.projects, agents, keys: savedKeys(store) }) };
    }
    case 'GET sessions/:id/export': {
      const { session, items } = hub.session(id);
      const flag = name => url.searchParams.get(name) === '1';
      const text = exportMarkdown({ session, items, project: store.state.projects.find(project => project.id === session.projectId),
        agent: providers.get(session.provider)?.label, keys: savedKeys(store), thinking: flag('thinking'), output: flag('output') });
      return { bytes: Buffer.from(text), headers: { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': 'attachment; filename="' + ascii(exportName(session)) + '"', 'x-content-type-options': 'nosniff' } };
    }
    case 'POST sessions/:id/attachments': {
      const session = hub.sessions().find(meta => meta.id === id);
      if (!session) throw new HttpError(404, 'That session no longer exists.');
      if (providers.get(session.provider)?.kind !== 'sutra') throw new HttpError(409, 'Attachments are not supported for this agent yet. Only the built-in agent can read them.');
      return { status: 201, body: saveAttachment(store.sessionDir(id), body) };
    }
    case 'GET sessions/:id/attachments/:id': {
      if (!hub.sessions().some(meta => meta.id === id)) throw new HttpError(404, 'That session no longer exists.');
      const found = loadAttachment(store.sessionDir(id), parts[3]);
      if (!found) throw new HttpError(404, 'That attachment no longer exists.');
      const image = found.meta.kind === 'image';
      return { bytes: found.bytes, headers: {
        'content-type': found.meta.type, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'content-disposition': (image ? 'inline' : 'attachment') + '; filename="' + ascii(found.meta.name) + '"' } };
    }
    case 'DELETE sessions/:id/attachments/:id': {
      if (!hub.sessions().some(meta => meta.id === id)) throw new HttpError(404, 'That session no longer exists.');
      // Any message that names the file, even one that was queued or not sent, keeps it.
      const sent = hub.session(id).items.some(item => item.type === 'user' && item.attachments?.some(file => file.id === parts[3]));
      removeAttachment(store.sessionDir(id), parts[3], sent);
      return { body: { ok: true } };
    }
    default: break;
  }
  // The window the built-in agent assumes for a model connection (or for the plain built-in agent), in tokens.
  if (method === 'PUT' && (parts[0] === 'models' || parts[0] === 'sutra') && parts.at(-1) === 'context-window') {
    const value = body.contextWindow;
    if (!checkWindow(value)) throw new HttpError(400, 'The context window must be a whole number of tokens from ' + WINDOW_RANGE[0] + ' to ' + WINDOW_RANGE[1] + ', or null to use the default.');
    const target = parts[0] === 'sutra' ? store.state.settings.sutra : (store.state.settings.models || []).find(entry => entry.id === parts[1]);
    if (!target) throw new HttpError(404, 'That model connection no longer exists.');
    if (value === null) delete target.contextWindow; else target.contextWindow = value;
    store.save();
    return { body: { contextWindow: value } };
  }
  return undefined;
}
