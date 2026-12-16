// A paired phone or tablet must never see or change automations, spending limits or usage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { cleanup, tempDir, tempRepo } from './helpers.mjs';

const { startServer } = await import('../core/server.mjs');
const PUBLIC = 'sutra.example.ts.net';
const ORIGIN = 'https://' + PUBLIC;
const localName = host => /^(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(host || '');

// One HTTP request with any Host, Origin and cookie (fetch() will not let a test choose the Host). A request that
// names the public host goes to the tunnel's port, as a tunnel would send it.
function send(app, path, { method = 'GET', host, origin, cookie, body } = {}) {
  const port = app.tunnelPort && host && !localName(host) ? app.tunnelPort : app.port;
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers = { ...(host ? { host } : {}), ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) };
    const req = request({ host: '127.0.0.1', port, path, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('a paired device gets 403 for usage, previews and every automation route, and its state has none of them', async t => {
  const app = await startServer({ port: 0, home: tempDir(t, 'sutra-home-'), demo: true, remote: { publicHost: PUBLIC } });
  cleanup(t, () => app.close());
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const asOwner = (method, path, body) => send(app, '/api/' + path, { method, body, ...owner });
  const paired = await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: ORIGIN, body: { code: (await asOwner('POST', 'devices/pairing', {})).json.code, name: 'Test phone' } });
  assert.equal(paired.status, 200, paired.text);
  const device = /agentsutra_device=([^;]+)/.exec(paired.headers['set-cookie'][0])[1];
  const asDevice = (method, path, body) => send(app, '/api/' + path, { method, body, host: PUBLIC, cookie: 'agentsutra_device=' + device, origin: method === 'GET' ? undefined : ORIGIN });

  // The owner has an automation, a limit and a session, so there is something to leak.
  const project = (await asOwner('POST', 'projects', { path: tempRepo(t) })).json;
  const made = await asOwner('POST', 'automations', { name: 'Nightly', prompt: 'Look', projectId: project.id, provider: 'demo', schedule: { type: 'interval', minutes: 60 } });
  assert.equal(made.status, 201, made.text);
  assert.equal((await asOwner('PUT', 'settings', { limits: { dailyUsd: 5, monthlyUsd: 50 } })).status, 200);
  assert.equal((await asOwner('GET', 'usage')).status, 200);
  assert.equal((await asOwner('GET', 'state')).json.automations.length, 1);

  const id = made.json.id;
  for (const [method, path, body] of [
    ['GET', 'usage'], ['GET', 'usage?days=7'], ['POST', 'automations/preview', { schedule: { type: 'interval', minutes: 30 } }],
    ['POST', 'automations', { name: 'x', prompt: 'x', projectId: project.id, provider: 'demo', schedule: { type: 'interval', minutes: 30 } }],
    ['PATCH', 'automations/' + id, { enabled: false }], ['POST', 'automations/' + id + '/run', {}], ['DELETE', 'automations/' + id],
    ['PUT', 'settings', { limits: { dailyUsd: 999, monthlyUsd: 999 } }]
  ]) {
    const response = await asDevice(method, path, body);
    assert.equal(response.status, 403, method + ' ' + path + ' ' + response.text);
    assert.match(response.json.error, /not allowed to do that/);
  }
  assert.equal((await asOwner('GET', 'state')).json.automations[0].enabled, true, 'nothing was changed');
  assert.deepEqual((await asOwner('GET', 'state')).json.settings.limits, { dailyUsd: 5, monthlyUsd: 50 });

  const state = await asDevice('GET', 'state');
  assert.equal(state.status, 200, state.text);
  assert.deepEqual(state.json.automations, []);
  assert.equal(state.json.settings.limits, undefined);
  assert.equal(state.json.usage, undefined);
  assert.doesNotMatch(state.text, /Nightly|dailyUsd|monthlyUsd|costUsd/);
});
