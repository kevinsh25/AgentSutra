// Routes for model providers, saved keys and the built-in agent's notes and
// skills. Return { status, body } to answer a request, or undefined to let the
// next handler look at it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ID_PATTERN, checkKey, createConnection, originOf, publicConnection, testConnection, updateConnection } from '../models.mjs';
import { findSkills } from '../providers/sutra.mjs';
import { createSecrets } from '../secrets.mjs';
import { CATALOG, GROUPS } from '../sutra/catalog.mjs';
import { HttpError, record, writeAtomic } from '../util.mjs';

// The agent reads at most this much of memory.md, so longer notes would be cut off.
export const MEMORY_LIMIT = 8000;

export async function modelRoutes(ctx) {
  const { method, parts, body, store, hub, providers } = ctx;
  const area = parts[0];
  if (area !== 'models' && !(area === 'sutra' && (parts[1] === 'memory' || parts[1] === 'skills'))) return undefined;

  const secrets = createSecrets(store.root);
  const list = () => (store.state.settings.models ??= []);
  const reply = (status, payload) => ({ status, body: payload });
  const changed = async () => { store.save(); await providers.detect(); hub.broadcast({ type: 'state' }); };
  const find = id => {
    if (!ID_PATTERN.test(id || '')) throw new HttpError(404, 'No such model connection.');
    const connection = list().find(entry => entry.id === id);
    if (!connection) throw new HttpError(404, 'That model connection no longer exists.');
    return connection;
  };

  // ---- the built-in agent's memory and skills -------------------------------
  if (area === 'sutra') {
    const memoryPath = join(store.root, 'memory.md');
    if (parts.length === 2 && parts[1] === 'memory' && method === 'GET') {
      let text = '';
      if (existsSync(memoryPath)) { try { text = readFileSync(memoryPath, 'utf8'); } catch { /* unreadable reads as empty */ } }
      return reply(200, { text, limit: MEMORY_LIMIT, path: memoryPath });
    }
    if (parts.length === 2 && parts[1] === 'memory' && method === 'PUT') {
      if (typeof body.text !== 'string') throw new HttpError(400, 'Send the notes as text.');
      if (body.text.length > MEMORY_LIMIT) throw new HttpError(400, 'The notes are ' + body.text.length + ' characters. The agent reads at most ' + MEMORY_LIMIT + ', so shorten them first.');
      writeAtomic(memoryPath, body.text, 0o600);
      return reply(200, { ok: true, length: body.text.length });
    }
    if (parts.length === 2 && parts[1] === 'skills' && method === 'GET') {
      const dir = join(store.root, 'skills');
      return reply(200, { dir, skills: findSkills([dir]).map(({ name, description, file }) => ({ name, description, path: file })) });
    }
    return undefined;
  }

  // ---- model connections ----------------------------------------------------
  const id = parts[1];
  if (parts.length === 1) {
    if (method === 'GET') {
      return reply(200, { groups: GROUPS, catalog: CATALOG, connections: list().map(entry => publicConnection(entry, secrets)) });
    }
    if (method === 'POST') {
      const connection = createConnection(body, list());
      list().push(connection);
      await changed();
      return reply(201, publicConnection(connection, secrets));
    }
    return undefined;
  }
  if (parts.length === 2) {
    if (method === 'PATCH') {
      const connection = find(id);
      const before = originOf(connection.baseUrl);
      Object.assign(connection, updateConnection(connection, body));
      // A saved key belongs to the service it was saved for. Moving the address to another
      // service would send it there, so it is removed and the person adds one for the new service.
      const moved = !!before && originOf(connection.baseUrl) !== before && secrets.remove(id);
      await secrets.flush();
      await changed();
      return reply(200, { ...publicConnection(connection, secrets), ...(moved ? { keyRemoved: true } : {}) });
    }
    if (method === 'DELETE') {
      find(id);
      store.state.settings.models = list().filter(entry => entry.id !== id);
      secrets.remove(id);
      await secrets.flush();
      delete store.state.settings.agents?.[id];
      await changed();
      return reply(200, { ok: true });
    }
    return undefined;
  }
  if (parts.length === 3 && parts[2] === 'key') {
    const connection = find(id);
    if (method === 'PUT') {
      secrets.set(id, checkKey(record(body) ? body.key : undefined));
      await secrets.flush();
      await changed();
      return reply(200, publicConnection(connection, secrets));
    }
    if (method === 'DELETE') {
      secrets.remove(id);
      await secrets.flush();
      await changed();
      return reply(200, publicConnection(connection, secrets));
    }
    return undefined;
  }
  if (parts.length === 3 && parts[2] === 'test' && method === 'POST') {
    return reply(200, await testConnection(find(id), secrets));
  }
  return undefined;
}
