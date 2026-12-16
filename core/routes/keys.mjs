// Where saved API keys are kept: a file in the data folder, or the system's own store. See core/secrets.mjs.
// Closed to paired devices (they are refused every route not listed in core/remote.mjs). The reply says where keys
// are kept and never contains one. The route name is "keys/storage", which the server's route matching reads as
// "keys/:id", so it is matched on the path parts here.
import { keyStorage, switchKeys } from '../secrets.mjs';
import { HttpError, record } from '../util.mjs';

export async function keysRoutes({ method, parts, body, store }) {
  if (parts[0] !== 'keys' || parts[1] !== 'storage' || parts.length !== 2) return undefined;
  if (method === 'GET') return { body: await keyStorage(store.root) };
  if (method === 'PUT') {
    if (!record(body) || Object.keys(body).some(key => key !== 'where')) throw new HttpError(400, 'Send {"where": "file"} or {"where": "keychain"} and nothing else.');
    const result = await switchKeys(store.root, body.where);
    return { body: { ...(await keyStorage(store.root)), moved: result.moved, leftover: result.leftover } };
  }
  return undefined;
}
