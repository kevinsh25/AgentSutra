// Routes for the files panel: list one folder of a session, read one file. Read-only. Closed to paired devices
// (they are refused every route not listed in core/remote.mjs), so a phone never sees a folder or a file.
import { HttpError } from '../util.mjs';

export async function filesRoutes({ route, id, url, hub }) {
  switch (route) {
    case 'GET sessions/:id/files': return { body: hub.files.list(id, url.searchParams.get('path') ?? '') };
    case 'GET sessions/:id/file': {
      const path = url.searchParams.get('path');
      if (!path) throw new HttpError(400, 'Say which file to show: ?path=relative/path.');
      return hub.files.read(id, path, { raw: url.searchParams.get('raw') === '1' });
    }
    default: return undefined;
  }
}
