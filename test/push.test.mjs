import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { cleanup, tempDir, tempRepo } from './helpers.mjs';
import { PUSH_PER_HOUR, pushEndpoint } from '../core/push.mjs';

process.env.NODE_ENV = 'test';   // the stand-in push service is accepted only then (core/push.mjs)
const { startServer } = await import('../core/server.mjs');
const PUBLIC = 'sutra.example.ts.net';
const ORIGIN = 'https://' + PUBLIC;
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';
const poll = async (check, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = await check(); if (v) return v; if (Date.now() - t0 > ms) assert.fail('timed out'); await new Promise(r => setTimeout(r, 20)); } };

function send(app, path, { method = 'GET', host, origin, cookie, body } = {}) {
  const port = host && !/^(127\.0\.0\.1|localhost)/.test(host) ? app.tunnelPort : app.port;
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...(host ? { host } : {}), ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) } }, response => {
      const chunks = []; response.on('data', c => chunks.push(c));
      response.on('end', () => { const text = Buffer.concat(chunks).toString(); let json; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: response.statusCode, headers: response.headers, text, json }); });
    });
    req.on('error', reject); req.end(data);
  });
}

// A stand-in push service: records what it is sent and answers with whatever the test says.
async function standIn(t) {
  const received = [];
  const state = { status: 201, location: '' };
  const server = createServer((request, response) => {
    const chunks = []; request.on('data', c => chunks.push(c));
    request.on('end', () => { received.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks) }); response.writeHead(state.status, state.location ? { location: state.location } : {}); response.end(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const saved = process.env.AGENTSUTRA_PUSH_TEST_ORIGIN;
  process.env.AGENTSUTRA_PUSH_TEST_ORIGIN = origin;
  cleanup(t, () => { if (saved === undefined) delete process.env.AGENTSUTRA_PUSH_TEST_ORIGIN; else process.env.AGENTSUTRA_PUSH_TEST_ORIGIN = saved; });
  return { received, state, origin, endpoint: n => origin + '/push/subscription-' + n };
}

async function appWithDevices(t, names = ['phone']) {
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: PUBLIC }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const api = (method, path, body) => send(app, '/api/' + path, { method, body, ...owner });
  const devices = {};
  for (const name of names) {
    const code = (await api('POST', 'devices/pairing', {})).json.code;
    const claimed = await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: ORIGIN, body: { code, name } });
    assert.equal(claimed.status, 200);
    const cookie = 'agentsutra_device=' + /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])?.[1];
    devices[name] = { cookie };
  }
  return { app, home, api, devices };
}
// The paired device's own request. The cookie is replaced in the first call, because send() above does not return headers.
const asDevice = (app, device, path, options = {}) => send(app, path, { host: PUBLIC, cookie: device.cookie, origin: options.method && options.method !== 'GET' ? ORIGIN : undefined, ...options });

test('only https addresses on known push services are accepted as an endpoint', () => {
  const good = ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://web.push.apple.com/QAbc', 'https://wns2-par02p.notify.windows.com/?token=abc', 'https://a.b.push.apple.com/x'];
  for (const url of good) assert.ok(pushEndpoint(url), url);
  // A backslash is a slash to the URL parser, so this is the real fcm host with an odd path; what is sent to is what was checked.
  assert.equal(new URL(pushEndpoint('https://fcm.googleapis.com\\@evil.example/x')).hostname, 'fcm.googleapis.com');
  const bad = [
    'http://fcm.googleapis.com/fcm/send/abc',                      // not https
    'https://example.com/push', 'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x', 'https://push.apple.com/x', 'https://notify.windows.com/x',
    'https://evil.push.apple.com.example/x', 'https://fcm.googleapis.com@evil.example/x', 'https://user:pw@fcm.googleapis.com/x', 'https://user@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com:443@evil.example/x',      // a port, or a port that hides a host
    'https://127.0.0.1/x', 'https://localhost/x', 'https://[::1]/x', 'https://2130706433/x', 'https://0x7f.1/x', 'https://169.254.169.254/x', 'https://10.0.0.1/x',
    'https://fcm.googleapis.com./x', 'https://evil.example#@fcm.googleapis.com/x', 'https://evil.example/@fcm.googleapis.com',
    'https://fcm.googleapis.com/x#frag', 'https://fcm.googleapis.com/x y', 'https://fcm.googleapis.com/\u0000', 'https://fcm.góogleapis.com/x', 'ftp://fcm.googleapis.com/x',
    'javascript:alert(1)', '//fcm.googleapis.com/x', '/fcm/send/abc', '', 'https://fcm.googleapis.com/' + 'a'.repeat(3000), 42, null, {}, ['https://fcm.googleapis.com/x']
  ];
  for (const url of bad) assert.equal(pushEndpoint(url), '', String(url).slice(0, 80));
});

test('the test stand-in address is read only under NODE_ENV=test and only as an exact origin', t => {
  process.env.AGENTSUTRA_PUSH_TEST_ORIGIN = 'http://127.0.0.1:9';
  cleanup(t, () => { delete process.env.AGENTSUTRA_PUSH_TEST_ORIGIN; process.env.NODE_ENV = 'test'; });
  assert.ok(pushEndpoint('http://127.0.0.1:9/x'));
  assert.equal(pushEndpoint('http://127.0.0.1:10/x'), '');
  assert.equal(pushEndpoint('http://user@127.0.0.1:9/x'), '');
  process.env.NODE_ENV = 'production';
  assert.equal(pushEndpoint('http://127.0.0.1:9/x'), '');
});

test('the VAPID key is made on first use, kept at mode 0600, and never in state.json or a reply to a device', { skip: process.platform === 'win32' && 'file modes are not enforced on Windows' }, async t => {
  const { app, home, devices } = await appWithDevices(t);
  const file = join(home, 'push-vapid.json');
  assert.throws(() => statSync(file), 'nothing is made until a device asks');
  const answer = await asDevice(app, devices.phone, '/api/push');
  assert.equal(answer.status, 200);
  assert.equal(answer.json.enabled, false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(saved.d);
  // Only the public key reaches the browser: not in this reply, not in the state a device is given, not in the owner's state or in any file but this one.
  for (const text of [answer.text, (await asDevice(app, devices.phone, '/api/state')).text, (await send(app, '/api/state', { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token })).text,
    read(join(home, 'state.json')), readFileSync(join(home, 'devices.json'), 'utf8')]) assert.ok(!text.includes(saved.d), 'the private key is not there');
  assert.equal(answer.json.publicKey.length, 87);   // a 65 byte point in base64url
  // It is the same key after a restart.
  assert.equal(app.remote.push.publicKey(), answer.json.publicKey);
});

test('the signed token verifies with the public key, names the push service and is short lived', async t => {
  const { app, devices } = await appWithDevices(t);
  const { publicKey } = (await asDevice(app, devices.phone, '/api/push')).json;
  const audience = 'https://fcm.googleapis.com';
  const now = Date.now();
  const jwt = app.remote.push.token(audience, now);
  const [head, claims, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  const parsed = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(parsed.aud, audience);
  assert.ok(parsed.exp > now / 1000 && parsed.exp - now / 1000 <= 3600, 'valid for less than an hour');
  assert.match(parsed.sub, /^https:\/\//);
  const point = Buffer.from(publicKey, 'base64url');
  assert.equal(point.length, 65);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.equal(verify('sha256', Buffer.from(head + '.' + claims), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true);
  assert.equal(verify('sha256', Buffer.from(head + '.' + claims + 'x'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), false);
});

const subscribe = (app, device, endpoint) => asDevice(app, device, '/api/push', { method: 'PUT', body: { endpoint } });

test('a device turns notifications on with a push service address, and the app refuses any other', async t => {
  const { app, api, devices } = await appWithDevices(t);
  const service = await standIn(t);
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://example.com/x', 'https://fcm.googleapis.com:444/x', 'https://u:p@fcm.googleapis.com/x', 'https://127.0.0.1/x', 'not a url', '']) {
    const refused = await subscribe(app, devices.phone, endpoint);
    assert.equal(refused.status, 400, endpoint);
  }
  assert.equal((await asDevice(app, devices.phone, '/api/push', { method: 'PUT', body: { endpoint: service.endpoint(1), extra: 1 } })).status, 403, 'nothing but the address may be sent');
  assert.equal((await api('GET', 'devices')).json.devices[0].notifications, false);
  assert.equal((await subscribe(app, devices.phone, 'https://fcm.googleapis.com/fcm/send/abc')).status, 200);
  const listed = await api('GET', 'devices');
  assert.equal(listed.json.devices[0].notifications, true);
  assert.ok(!listed.text.includes('fcm/send/abc'), 'the address is never shown');
  assert.ok(!(await asDevice(app, devices.phone, '/api/state')).text.includes('fcm/send/abc'));
  assert.ok(!read(join(app.store.root, 'state.json')).includes('fcm/send/abc'));
  assert.equal((await asDevice(app, devices.phone, '/api/push')).json.enabled, true);
  assert.equal((await asDevice(app, devices.phone, '/api/push', { method: 'DELETE' })).status, 200);
  assert.equal((await api('GET', 'devices')).json.devices[0].notifications, false);
  assert.ok(!readFileSync(join(app.store.root, 'devices.json'), 'utf8').includes('fcm/send/abc'), 'turning it off deletes the address');
});

test('the computer cannot turn a device on, and a device cannot reach the owner route', async t => {
  const { app, api, devices } = await appWithDevices(t);
  assert.equal((await api('PUT', 'push', { endpoint: 'https://fcm.googleapis.com/x' })).status, 403);
  assert.equal((await api('GET', 'push')).status, 403);
  const id = (await api('GET', 'devices')).json.devices[0].id;
  assert.equal((await asDevice(app, devices.phone, '/api/devices/' + id + '/push', { method: 'DELETE' })).status, 403);
});

test('a push is an empty, signed request that carries nothing about the session', async t => {
  const service = await standIn(t);
  const { app, api, devices } = await appWithDevices(t);
  assert.equal((await subscribe(app, devices.phone, service.endpoint('a'))).status, 200);
  const repo = tempRepo(t);
  const project = (await api('POST', 'projects', { path: repo })).json;
  const { sessions: [session] } = (await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true, prompt: 'Add a secret-sounding note' })).json;
  await poll(() => service.received.length);
  const request = service.received[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/push/subscription-a');
  assert.equal(request.body.length, 0, 'no body');
  assert.equal(request.headers['content-length'], '0');
  assert.equal(request.headers.topic, 'needs-you');
  assert.equal(request.headers.urgency, 'high');
  assert.ok(Number(request.headers.ttl) > 0);
  const [, jwt, key] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(request.headers.authorization) ?? [];
  assert.equal(key, app.remote.push.publicKey());
  assert.equal(JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')).aud, service.origin);
  const everything = JSON.stringify(request.headers) + request.url;
  for (const word of [session.id, session.title, project.name, repo, 'secret-sounding']) assert.ok(!everything.includes(word), 'nothing about the session: ' + word);
  assert.ok(Object.keys(request.headers).every(name => ['host', 'authorization', 'ttl', 'urgency', 'topic', 'content-length', 'connection'].includes(name)), Object.keys(request.headers).join());
});

test('no device that did not subscribe is sent anything', async t => {
  const service = await standIn(t);
  const { app, api, devices } = await appWithDevices(t, ['phone', 'tablet']);
  assert.equal((await subscribe(app, devices.phone, service.endpoint('p'))).status, 200);
  await app.remote.push.notify('approval');
  assert.equal(service.received.length, 1);
  assert.equal(service.received[0].url, '/push/subscription-p');
  assert.equal((await api('GET', 'devices')).json.devices.filter(d => d.notifications).length, 1);
});

test('a device manages only its own subscription, and removing a device deletes it', async t => {
  const service = await standIn(t);
  const { app, api, devices } = await appWithDevices(t, ['phone', 'tablet']);
  assert.equal((await subscribe(app, devices.phone, service.endpoint('p'))).status, 200);
  assert.equal((await subscribe(app, devices.tablet, service.endpoint('t'))).status, 200);
  assert.equal((await asDevice(app, devices.tablet, '/api/push', { method: 'DELETE' })).status, 200);
  const [phone, tablet] = (await api('GET', 'devices')).json.devices;
  assert.equal(phone.notifications, true, 'the other device is untouched');
  assert.equal(tablet.notifications, false);
  await app.remote.push.notify('approval');
  assert.deepEqual(service.received.map(r => r.url), ['/push/subscription-p']);
  // The owner can turn one off from the Devices page.
  assert.equal((await api('DELETE', 'devices/' + phone.id + '/push')).status, 200);
  assert.equal((await api('GET', 'devices')).json.devices.some(d => d.notifications), false);
  assert.equal((await api('DELETE', 'devices/d_nope/push')).status, 404);
  // Removing a device removes its record and the address with it.
  assert.equal((await subscribe(app, devices.phone, service.endpoint('p2'))).status, 200);
  assert.ok(readFileSync(join(app.store.root, 'devices.json'), 'utf8').includes('subscription-p2'));
  assert.equal((await api('DELETE', 'devices/' + phone.id)).status, 200);
  assert.ok(!readFileSync(join(app.store.root, 'devices.json'), 'utf8').includes('subscription-p2'));
  service.received.length = 0;
  await app.remote.push.notify('approval');
  assert.equal(service.received.length, 0);
});

test('a push service that answers 404 or 410 ends the subscription; other failures do not', async t => {
  const service = await standIn(t);
  const { app, api, devices } = await appWithDevices(t);
  assert.equal((await subscribe(app, devices.phone, service.endpoint(1))).status, 200);
  for (const status of [500, 429, 403]) {
    service.state.status = status;
    await app.remote.push.notify('turn');
    assert.equal((await api('GET', 'devices')).json.devices[0].notifications, true, String(status));
  }
  service.state.status = 410;
  await app.remote.push.notify('turn');
  assert.equal((await api('GET', 'devices')).json.devices[0].notifications, false);
  assert.ok(!readFileSync(join(app.store.root, 'devices.json'), 'utf8').includes('subscription-1'));
  assert.ok((await api('GET', 'devices')).json.log.some(entry => entry.event === 'push-expired'));
  assert.equal((await subscribe(app, devices.phone, service.endpoint(2))).status, 200);
  service.state.status = 404;
  await app.remote.push.notify('turn');
  assert.equal((await api('GET', 'devices')).json.devices[0].notifications, false);
});

test('a redirect from the push service is not followed', async t => {
  const target = await standIn(t);
  const trap = createServer((request, response) => { response.writeHead(307, { location: target.origin + '/stolen' }); response.end(); });
  await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise(resolve => { trap.closeAllConnections(); trap.close(resolve); }));
  const { app, api, devices } = await appWithDevices(t);
  assert.equal((await subscribe(app, devices.phone, target.origin + '/ok')).status, 200);
  // Point the stored address at the redirecting server, as an exact stand-in origin cannot name two servers.
  const recorded = app.remote.list();
  assert.equal(recorded.length, 1);
  process.env.AGENTSUTRA_PUSH_TEST_ORIGIN = 'http://127.0.0.1:' + trap.address().port;
  assert.equal((await subscribe(app, devices.phone, process.env.AGENTSUTRA_PUSH_TEST_ORIGIN + '/redirect')).status, 200);
  const before = target.received.length;
  await app.remote.push.notify('approval');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(target.received.length, before, 'the redirect target was never contacted');
  assert.equal((await api('GET', 'devices')).json.devices[0].notifications, true, 'a redirect is a failure, not an expiry');
});

test('a push service that does not answer is dropped after a short time', { timeout: 20000 }, async t => {
  const hang = createServer(() => { /* never answers */ });
  await new Promise(resolve => hang.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise(resolve => { hang.closeAllConnections(); hang.close(resolve); }));
  process.env.AGENTSUTRA_PUSH_TEST_ORIGIN = 'http://127.0.0.1:' + hang.address().port;
  cleanup(t, () => { delete process.env.AGENTSUTRA_PUSH_TEST_ORIGIN; });
  const { app, devices } = await appWithDevices(t);
  assert.equal((await subscribe(app, devices.phone, process.env.AGENTSUTRA_PUSH_TEST_ORIGIN + '/slow')).status, 200);
  const started = Date.now();
  await app.remote.push.notify('approval');
  assert.ok(Date.now() - started < 10000);
});

test('at most a fixed number of pushes go to one device in an hour', async t => {
  const service = await standIn(t);
  const { app, api, devices } = await appWithDevices(t, ['phone', 'tablet']);
  assert.equal((await subscribe(app, devices.phone, service.endpoint('p'))).status, 200);
  for (let i = 0; i < PUSH_PER_HOUR + 10; i++) await app.remote.push.notify('turn');
  assert.equal(service.received.length, PUSH_PER_HOUR);
  assert.ok((await api('GET', 'devices')).json.log.some(entry => entry.event === 'push-limited'));
  // The cap is per device: another device still gets its pushes.
  assert.equal((await subscribe(app, devices.tablet, service.endpoint('t'))).status, 200);
  await app.remote.push.notify('turn');
  assert.equal(service.received.filter(r => r.url.endsWith('-t')).length, 1);
});

test('with no device subscribed nothing is sent, and a stored address that fails the rules is dropped, not used', async t => {
  const service = await standIn(t);
  const { app, api, devices } = await appWithDevices(t);
  await app.remote.push.notify('approval');
  assert.equal(service.received.length, 0);
  assert.equal((await subscribe(app, devices.phone, service.endpoint('x'))).status, 200);
  delete process.env.AGENTSUTRA_PUSH_TEST_ORIGIN;   // the rules no longer allow the stand-in: as if the file had been edited by hand
  await app.remote.push.notify('approval');
  assert.equal(service.received.length, 0);
  assert.equal((await api('GET', 'devices')).json.devices[0].notifications, false);
});

test('the paired page and the service worker are served only to a signed-in device, and the worker shows a fixed line', async t => {
  const { app, devices } = await appWithDevices(t);
  assert.equal((await send(app, '/sw.js', { host: PUBLIC })).status, 401);
  const served = await asDevice(app, devices.phone, '/sw.js');
  assert.equal(served.status, 200);
  assert.match(served.text, /A session needs you/);
  assert.ok(!/fetch\(|caches\./.test(served.text), 'it caches and intercepts nothing');
});

test('without --remote the push routes answer like unknown routes', async t => {
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => app.close());
  const response = await send(app, '/api/push', { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token });
  assert.equal(response.status, 404);
});
