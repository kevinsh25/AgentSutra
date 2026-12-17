// Routes for paired devices. They exist only when started with --remote; otherwise
// every one of them answers like an unknown route. A paired device never reaches
// this module, because the route allowlist in core/remote.mjs refuses it first.
import { DEVICE_DAYS } from '../remote.mjs';
import { HttpError } from '../util.mjs';

export async function remoteRoutes({ method, parts, remote, device, body }) {
  if (!remote) return undefined;
  // A device manages its own notifications and nobody else's: which device is decided by its cookie, not by anything in the request.
  if (parts[0] === 'push' && parts.length === 1) {
    if (!device) throw new HttpError(403, 'Notifications are turned on from the paired device itself. To turn one off, use Settings, Devices.');
    // Reading makes nothing: the key is made when a device actually turns notifications on (POST), so a page that is merely opened leaves no file.
    if (method === 'GET') { const mine = remote.list().find(d => d.id === device.id); return { body: { publicKey: remote.push.publicKey(), enabled: !!mine?.notifications, broken: !!mine?.notificationsBroken } }; }
    if (method === 'POST') return { body: { publicKey: remote.push.ensureKey().publicKey } };
    if (method === 'PUT') {
      const endpoint = remote.pushEndpoint(body.endpoint);
      if (!endpoint) throw new HttpError(400, 'That is not the address of a push service this app can send to. Notifications stay off.');
      if (!remote.push.keyId()) throw new HttpError(409, 'Notifications were not prepared on this computer. Turn them on again.');
      remote.setPush(device.id, endpoint, remote.push.keyId());
      return { body: { ok: true } };
    }
    if (method === 'DELETE') { remote.setPush(device.id, ''); return { body: { ok: true } }; }
    return undefined;
  }
  if (parts[0] !== 'devices') return undefined;
  if (device) throw new HttpError(403, 'This device is not allowed to do that. Use the computer.');
  const reply = body => ({ body });
  if (parts.length === 1 && method === 'GET') {
    return reply({ publicOrigin: remote.publicHost ? 'https://' + remote.publicHost : null, days: DEVICE_DAYS, devices: remote.list(), pushKey: remote.push.status(), log: remote.readLog() });
  }
  if (parts.length === 1 && method === 'DELETE') return reply({ ok: true, removed: remote.revokeAll() });
  if (parts.length === 2 && parts[1] === 'pairing' && method === 'POST') return { status: 201, body: remote.createCode() };
  if (parts.length === 3 && parts[2] === 'push' && method === 'DELETE') {
    if (!remote.setPush(parts[1], '')) throw new HttpError(404, 'That device is already gone.');
    return reply({ ok: true });
  }
  if (parts.length === 2 && method === 'DELETE') {
    if (!remote.revoke(parts[1])) throw new HttpError(404, 'That device is already gone.');
    return reply({ ok: true });
  }
  return undefined;
}
