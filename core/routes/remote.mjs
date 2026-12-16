// Routes for paired devices. They exist only when started with --remote; otherwise
// every one of them answers like an unknown route. A paired device never reaches
// this module, because the route allowlist in core/remote.mjs refuses it first.
import { DEVICE_DAYS } from '../remote.mjs';
import { HttpError } from '../util.mjs';

export async function remoteRoutes({ method, parts, remote, device }) {
  if (!remote || parts[0] !== 'devices') return undefined;
  if (device) throw new HttpError(403, 'This device is not allowed to do that. Use the computer.');
  const reply = body => ({ body });
  if (parts.length === 1 && method === 'GET') {
    return reply({ publicOrigin: remote.publicHost ? 'https://' + remote.publicHost : null, days: DEVICE_DAYS, devices: remote.list(), log: remote.readLog() });
  }
  if (parts.length === 1 && method === 'DELETE') return reply({ ok: true, removed: remote.revokeAll() });
  if (parts.length === 2 && parts[1] === 'pairing' && method === 'POST') return { status: 201, body: remote.createCode() };
  if (parts.length === 2 && method === 'DELETE') {
    if (!remote.revoke(parts[1])) throw new HttpError(404, 'That device is already gone.');
    return reply({ ok: true });
  }
  return undefined;
}
