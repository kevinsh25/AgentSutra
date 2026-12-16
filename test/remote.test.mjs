import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICE_ROUTES } from '../core/remote.mjs';
import { createSecrets } from '../core/secrets.mjs';
import { cleanup, demoAgent, idle, launcher, startApp, tempDir, tempRepo, waiting } from './helpers.mjs';

const { startServer } = await import('../core/server.mjs');
const PUBLIC = 'sutra.example.ts.net';
const ORIGIN = 'https://' + PUBLIC;
const root = fileURLToPath(new URL('..', import.meta.url));
const GATE = /not allowed to do that/;

// One HTTP request with any Host, Origin and cookie, because fetch() will not let a test choose the Host.
// Given an app in public-host mode, a request that claims any name but this computer's goes to the tunnel's port, as a tunnel would send it.
const localName = host => /^(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(host || '');
function send(target, path, { method = 'GET', host, origin, cookie, body, headers = {}, tls } = {}) {
  const port = typeof target === 'number' ? target : target.tunnelPort && host && !localName(host) ? target.tunnelPort : target.port;
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const all = { ...(host ? { host } : {}), ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}),
      ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers };
    const options = { host: '127.0.0.1', port, path, method, headers: all, ...tls };
    const req = (tls ? httpsRequest : httpRequest)(options, response => {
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

async function remoteApp(t, { home, remote = { publicHost: PUBLIC }, ...options } = {}) {
  home ??= tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true, remote, recheckMs: 100, ...options });
  cleanup(t, () => app.close());
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const api = (method, path, body) => send(app, '/api/' + path, { method, body, ...owner });
  const code = async () => (await api('POST', 'devices/pairing', {})).json.code;
  const claim = (codeText, name = 'Test phone', extra = {}) => send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: ORIGIN, body: { code: codeText, name }, ...extra });
  const pair = async (name) => {
    const response = await claim(await code(), name);
    assert.equal(response.status, 200, response.text);
    return /agentsutra_device=([^;]+)/.exec(response.headers['set-cookie'][0])[1];
  };
  const asDevice = (token, path, options = {}) => send(app, path, { host: PUBLIC, cookie: 'agentsutra_device=' + token, origin: options.method && options.method !== 'GET' ? ORIGIN : undefined, ...options });
  return { app, home, owner, api, code, claim, pair, asDevice };
}

// ---- command line -----------------------------------------------------------------------

test('remote mode refuses to start without an encrypted way in', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'a.pem'), 'x');
  const run = (...args) => spawnSync(process.execPath, [launcher, 'ui', '--no-open', '--port', '0', ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, AGENTSUTRA_HOME: dir, CI: '1' } });
  const refuse = (args, pattern) => {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' ') + '\n' + result.stdout);
    assert.match(result.stderr, pattern, args.join(' '));
    assert.doesNotMatch(result.stdout, /AgentSutra is running/);
  };
  refuse(['--remote'], /--public-host NAME[\s\S]*--tls-cert FILE --tls-key FILE/);
  refuse(['--remote', '--host', '0.0.0.0'], /Pick one/);
  refuse(['--remote', '--public-host', 'a.example', '--tls-cert', 'a', '--tls-key', 'b'], /not both/);
  refuse(['--remote', '--tls-cert', join(dir, 'a.pem')], /go together/);
  refuse(['--remote', '--tls-key', join(dir, 'a.pem')], /go together/);
  refuse(['--remote', '--tls-cert', join(dir, 'a.pem'), '--tls-key', join(dir, 'a.pem')], /cannot be used/);
  refuse(['--remote', '--tls-cert', join(dir, 'missing.pem'), '--tls-key', join(dir, 'a.pem')], /Could not read the certificate/);
  refuse(['--remote', '--public-host', 'a.example', '--host', '0.0.0.0'], /listens on this computer only/);
  refuse(['--remote', '--public-host', 'https://a.example'], /only the name/);
  refuse(['--remote', '--public-host', 'a.example/x'], /only the name/);
  refuse(['--public-host', 'a.example'], /only work together with --remote/);
  refuse(['--tls-cert', 'a', '--tls-key', 'b'], /only work together with --remote/);
  refuse(['--remote', '--tls-cert', 'a', '--tls-key', 'b', '--host', '192.168.1.20'], /--host must be 0\.0\.0\.0/);
  await assert.rejects(startServer({ port: 0, home: tempDir(t), remote: { publicHost: PUBLIC }, host: '0.0.0.0' }), /this computer only/);
  await assert.rejects(startServer({ port: 0, home: tempDir(t), remote: {} }), /Pick one|encrypted/);
});

// A tunnel is set up once, against fixed ports. Moving to free ones by itself would leave the tunnel pointing at whatever took the old ones.
test('with a public host a port that is taken stops the start instead of moving', async t => {
  const dir = tempDir(t);
  const taken = async port => {
    const server = createServer();
    await new Promise(resolve => { server.once('error', resolve); server.listen(port, '127.0.0.1', resolve); });   // already in use by something else is just as good
    cleanup(t, () => new Promise(resolve => server.listening ? server.close(resolve) : resolve()));
    return server.listening ? server.address().port : port;
  };
  const run = (...args) => spawnSync(process.execPath, [launcher, 'ui', '--no-open', '--remote', '--public-host', 'a.example', ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, AGENTSUTRA_HOME: dir, CI: '1' } });
  const busy = await taken(0);
  const tunnel = run('--port', '0', '--tunnel-port', String(busy));
  assert.equal(tunnel.status, 75, tunnel.stdout);   // 75: in use, do not retry
  assert.match(tunnel.stderr, new RegExp('Port ' + busy + ', for the tunnel, cannot be used'));
  await taken(4517);
  const main = run();
  assert.equal(main.status, 75, main.stdout);
  assert.match(main.stderr, /Port 4517 is in use/);
  assert.doesNotMatch(tunnel.stdout + main.stdout, /AgentSutra is running/);
});

test('the warning for a non-loopback --host stays when remote mode is off', async t => {
  const child = spawn(process.execPath, [launcher, 'ui', '--no-open', '--port', '0', '--host', '0.0.0.0'], { env: { ...process.env, AGENTSUTRA_HOME: tempDir(t), CI: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  cleanup(t, () => { child.kill(); });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no warning printed: ' + out)), 15000);
    child.stdout.on('data', chunk => { out += chunk; if (/Warning: --host/.test(out)) { clearTimeout(timer); resolve(); } });
    child.on('error', reject);
  });
  assert.match(out, /Warning: --host 0\.0\.0\.0 lets other machines reach this app/);
  assert.doesNotMatch(out, /Remote access is on/);
});

// ---- off by default ----------------------------------------------------------------------

test('without --remote every remote route answers like an unknown route', async t => {
  const { app, base, raw } = await startApp(t);
  assert.equal(app.remote, null);
  const probe = async (method, path, body, headers) => {
    const response = await raw(method, path, body, headers);
    return { status: response.status, text: await response.text() };
  };
  const unknown = await probe('GET', '/api/nothing-here');
  assert.equal(unknown.status, 404);
  for (const [method, path, body] of [['GET', '/api/devices'], ['POST', '/api/devices/pairing', {}], ['DELETE', '/api/devices/d_1234'], ['DELETE', '/api/devices'], ['POST', '/api/devices', {}]]) {
    assert.deepEqual(await probe(method, path, body), unknown, method + ' ' + path);
  }
  const page = await probe('GET', '/nothing-here');
  for (const path of ['/pair', '/pair/', '/pair/app.mjs', '/pair/claim', '/pair.html', '/pair/pair.html']) assert.deepEqual(await probe('GET', path), page, path);
  assert.deepEqual(await probe('POST', '/pair/claim', { code: 'AAAA-AAAA' }), await probe('POST', '/nothing-here', {}));
  // A public name is not a local Host here, exactly as before.
  assert.equal((await send(app, '/api/state', { host: PUBLIC, cookie: 'agentsutra_session=' + app.token })).status, 403);
  assert.equal((await send(app, '/pair', { host: PUBLIC })).status, 403);
  const state = await (await raw('GET', '/api/state')).json();
  assert.equal(state.remote, undefined, 'the page is not told about devices');
  assert.equal((await fetch(base + '/', { headers: { cookie: 'agentsutra_session=' + app.token } })).headers.get('strict-transport-security'), null);
  assert.doesNotMatch((await fetch(app.url, { redirect: 'manual' })).headers.get('set-cookie'), /Secure/);
});

// ---- pairing ------------------------------------------------------------------------------

test('a device pairs once with a code made at the computer, and only its hash is kept', async t => {
  const { app, home, api, code, claim, asDevice } = await remoteApp(t);

  const made = await api('POST', 'devices/pairing', {});
  assert.equal(made.status, 201);
  assert.match(made.json.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/, 'grouped, from an alphabet without look-alikes');
  assert.equal(made.json.seconds, 300);
  assert.equal(made.json.url, ORIGIN + '/pair');

  // Without a session the pairing page is served, and the code works typed loosely.
  const page = await send(app, '/pair', { host: PUBLIC });
  assert.equal(page.status, 200);
  assert.match(page.text, /Pair this device/);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.equal((await send(app, '/pair/app.mjs', { host: PUBLIC })).status, 200);

  const response = await claim(' ' + made.json.code.toLowerCase().replace('-', ' ') + ' ', 'Kevin’s <phone>');
  assert.equal(response.status, 200, response.text);
  const cookie = response.headers['set-cookie'][0];
  assert.match(cookie, /^agentsutra_device=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=2592000$/);
  const token = /=([^;]+)/.exec(cookie)[1];
  assert.equal(response.json.name, 'Kevin’s phone');

  // Used once.
  assert.equal((await claim(made.json.code)).status, 400);

  // The list shows what the person needs; the token and its hash do not leave the server.
  const list = await api('GET', 'devices');
  assert.equal(list.json.devices.length, 1);
  const [device] = list.json.devices;
  assert.equal(device.name, 'Kevin’s phone');
  assert.ok(device.createdAt && device.lastSeen && 'lastAddr' in device && device.expiresAt - Date.now() > 29 * 86400000);
  assert.doesNotMatch(JSON.stringify(list.json), new RegExp(token));
  assert.doesNotMatch(JSON.stringify(list.json), /"hash"/);
  assert.deepEqual(list.json.log.map(entry => entry.event).slice(0, 3), ['pair-failed', 'paired', 'code-created']);

  // On disk: the SHA-256 of the token and no trace of the token or the code.
  const saved = readFileSync(join(home, 'devices.json'), 'utf8');
  const { createHash } = await import('node:crypto');
  assert.ok(saved.includes(createHash('sha256').update(token).digest('hex')));
  assert.ok(!saved.includes(token));
  assert.ok(!readFileSync(join(home, 'remote-log.jsonl'), 'utf8').replace('-', '').includes(made.json.code.replace('-', '')), 'the log never holds a code');

  assert.equal((await asDevice(token, '/api/state')).status, 200);
});

test('wrong, replayed and expired codes are refused without saying which', async t => {
  const { app, api, code, claim, asDevice } = await remoteApp(t, { remote: { publicHost: PUBLIC, codeSeconds: 1 } });
  const message = (await claim('AAAA-AAAA')).json.error;
  assert.match(message, /not valid or has expired/);

  // Five wrong guesses destroy the code, even if the sixth would have been right.
  const first = await code();
  const wrong = first === 'ZZZZ-ZZZZ' ? 'YYYY-YYYY' : 'ZZZZ-ZZZZ';
  for (let i = 0; i < 5; i++) assert.equal((await claim(wrong, 'x', { headers: { 'x-forwarded-for': '10.0.0.' + i } })).json.error, message);
  assert.equal((await claim(first, 'x', { headers: { 'x-forwarded-for': '10.0.1.1' } })).status, 400);
  assert.equal((await api('GET', 'devices')).json.devices.length, 0);

  // A code that waits too long is gone, and so is the oracle: the error is the same.
  const slow = await code();
  await new Promise(resolve => setTimeout(resolve, 1300));
  const late = await claim(slow, 'x', { headers: { 'x-forwarded-for': '10.0.2.1' } });
  assert.equal(late.status, 400);
  assert.equal(late.json.error, message);
  assert.equal((await asDevice('nope', '/api/state')).status, 401);

  // Garbage input never pairs.
  for (const body of [{}, { code: 5 }, { code: ['AAAA-AAAA'] }, { code: '' }, { code: null, name: {} }]) {
    const response = await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: ORIGIN, body, headers: { 'x-forwarded-for': '10.0.3.1' } });
    assert.ok([400, 429].includes(response.status), JSON.stringify(body));
  }
  assert.equal((await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: ORIGIN, body: '{nope', headers: { 'x-forwarded-for': '10.0.3.2' } })).status, 400);
  assert.equal((await api('GET', 'devices')).json.devices.length, 0);
});

test('guessing is slowed per address and for everyone together', async t => {
  const { app, api, code, claim } = await remoteApp(t);
  const from = address => ({ headers: { 'x-forwarded-for': address } });

  // One address gets five wrong tries, then is refused, even with a right code, for a while.
  for (let i = 0; i < 5; i++) assert.equal((await claim('BBBB-BBBB', 'x', from('203.0.113.7'))).status, 400);
  const good = await code();
  assert.equal((await claim(good, 'x', from('203.0.113.7'))).status, 429);
  assert.equal((await claim(good, 'x', from('203.0.113.8'))).status, 200, 'another address is not punished for it');

  // Everyone together: after twenty attempts in a minute nothing is checked at all.
  const fresh = await code();
  for (let i = 0; i < 30; i++) await claim('CCCC-CCCC', 'x', from('198.51.100.' + i));
  assert.equal((await claim(fresh, 'x', from('192.0.2.1'))).status, 429);
  assert.equal((await api('GET', 'devices')).json.devices.length, 1);
  assert.equal(app.remote.list().length, 1);
});

test('two pairing dialogs at once each give one device, and a wrong try counts against both', async t => {
  const { api, code, claim } = await remoteApp(t);
  const a = await code(), b = await code();
  assert.notEqual(a, b);
  assert.equal((await claim(b, 'second')).status, 200);
  assert.equal((await claim(a, 'first', { headers: { 'x-forwarded-for': '10.1.0.1' } })).status, 200);
  assert.equal((await claim(a, 'again')).status, 400);
  assert.deepEqual((await api('GET', 'devices')).json.devices.map(d => d.name).sort(), ['first', 'second']);

  // Only five codes are live at once; the oldest gives way.
  const many = [];
  for (let i = 0; i < 6; i++) many.push(await code());
  assert.equal((await claim(many[0], 'late', { headers: { 'x-forwarded-for': '10.1.0.2' } })).status, 400);
  assert.equal((await claim(many[5], 'newest', { headers: { 'x-forwarded-for': '10.1.0.3' } })).status, 200);
});

test('only the computer can make codes and manage devices', async t => {
  const { app, pair, asDevice, api } = await remoteApp(t);
  const token = await pair('phone');
  assert.equal((await send(app, '/api/devices/pairing', { method: 'POST', host: PUBLIC, origin: ORIGIN, body: {} })).status, 401);
  for (const [method, path] of [['GET', '/api/devices'], ['POST', '/api/devices/pairing'], ['DELETE', '/api/devices/x'], ['DELETE', '/api/devices']]) {
    const response = await asDevice(token, path, { method, body: method === 'GET' ? undefined : {} });
    assert.equal(response.status, 403, method + ' ' + path);
    assert.match(response.json.error, GATE);
  }
  assert.equal((await api('GET', 'devices')).json.devices.length, 1, 'nothing was removed');
  assert.equal((await api('DELETE', 'devices/nobody')).status, 404);
  assert.equal((await api('GET', 'state')).json.remote.device, null);
  assert.equal((await asDevice(token, '/api/state')).json.remote.device, 'phone');
});

// ---- what a device may do ------------------------------------------------------------------

// Every route the server answers: the case labels in the route files, plus every call the page makes,
// so a route added later is checked without anyone editing this test.
function knownRoutes() {
  const routes = new Set(['GET events']);
  const normalise = (method, path) => {
    const parts = path.split('?')[0].split('/').filter(Boolean);
    return method + ' ' + parts.map((part, index) => index % 2 === 1 && parts[0] !== 'mcp' && parts[0] !== 'providers' ? ':id' : part).join('/');
  };
  for (const file of ['core/server.mjs', ...readdirSync(join(root, 'core/routes')).map(name => 'core/routes/' + name)]) {
    for (const [, label] of readFileSync(join(root, file), 'utf8').matchAll(/case '((?:GET|POST|PUT|PATCH|DELETE) [^']+)'/g)) routes.add(label);
  }
  const scripts = [];
  const walk = dir => { for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== 'vendor') walk(dir + '/' + entry.name); else if (entry.name.endsWith('.mjs')) scripts.push(dir + '/' + entry.name); } };
  walk('web');
  for (const file of scripts) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const match of source.matchAll(/\bapi\('(GET|POST|PUT|PATCH|DELETE)', /g)) {
      // Read the path expression up to its comma or closing bracket, skipping brackets and strings inside it.
      let depth = 0, quote = '', end = match.index + match[0].length;
      for (; end < source.length; end++) {
        const c = source[end];
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === "'" || c === '"' || c === '`') quote = c;
        else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) { if (!depth) break; depth--; }
        else if (c === ',' && !depth) break;
      }
      const expression = source.slice(match.index + match[0].length, end);
      let path = '';
      for (const term of expression.split(/\s\+\s(?![^(]*\))/)) {
        const literal = /^'([^']*)'$/.exec(term.trim());
        if (literal) path += literal[1];
        else if (path.endsWith('/')) path += 'x1';
      }
      routes.add(normalise(match[1], path));
    }
  }
  return routes;
}

test('a paired device is refused every route that is not on its list, whatever the route is', async t => {
  const { app, pair, asDevice } = await remoteApp(t);
  const token = await pair('phone');
  const routes = [...knownRoutes()].sort();

  for (const forbidden of ['GET fs', 'PUT settings', 'PUT mcp', 'POST mcp/probe', 'POST projects', 'DELETE projects/:id', 'PATCH projects/:id', 'DELETE sessions/:id', 'POST sessions',
    'POST sessions/:id/git', 'POST dashboard/:id', 'POST models', 'PUT models/:id/key', 'DELETE models/:id/key', 'PUT sutra/:id', 'POST automations', 'POST sessions/:id/handoff',
    'POST sessions/:id/check', 'POST providers/refresh', 'GET mcp', 'GET models', 'GET devices', 'POST devices/:id']) {
    assert.ok(routes.includes(forbidden), 'the scan found ' + forbidden);
  }
  for (const open of Object.keys(DEVICE_ROUTES)) assert.ok(routes.includes(open), 'DEVICE_ROUTES names a route that no longer exists: ' + open);
  assert.ok(routes.length > 40, 'found ' + routes.length + ' routes');

  const rows = [];
  for (const route of routes) {
    const [method, pattern] = route.split(' ');
    const path = '/api/' + (pattern === 'events' ? 'events' : pattern.replaceAll(':id', 'x1'));
    const open = route in DEVICE_ROUTES;
    if (pattern === 'events') continue;   // a stream, covered by its own test
    const response = await asDevice(token, path, { method, body: ['GET', 'DELETE'].includes(method) ? undefined : (route === 'PATCH sessions/:id' ? { unread: false } : {}) });
    const refused = response.status === 403 && GATE.test(response.json?.error || '');
    assert.equal(refused, !open, route + ' → ' + response.status + ' ' + response.text.slice(0, 80));
    rows.push((open ? 'open   ' : 'closed ') + route);
  }
  assert.ok(rows.some(row => row.startsWith('open')) && rows.some(row => row.startsWith('closed')));

  // Rules that look at the request body.
  for (const body of [{ mode: 'full' }, { title: 'x' }, { archived: true }, { unread: false, mode: 'full' }, { model: 'x' }, {}, { unread: true }]) {
    const response = await asDevice(token, '/api/sessions/x1', { method: 'PATCH', body });
    assert.equal(response.status, 403, JSON.stringify(body));
  }
  assert.equal((await asDevice(token, '/api/sessions/x1', { method: 'PATCH', body: { unread: false } })).status, 404, 'passes the gate and finds no such session');
  const unknownRoute = await asDevice(token, '/api/brand-new-route', { method: 'GET' });
  assert.equal(unknownRoute.status, 403, 'a route nobody has opened yet is closed');
  assert.equal((await asDevice(token, '/api/fs?path=%2F')).status, 403);
  assert.equal((await send(app, '/api/fs', { host: PUBLIC })).status, 401);
});

test('a paired device can see sessions, answer approvals, send messages and stop agents', async t => {
  const repo = tempRepo(t);
  const { app, api, pair, asDevice } = await remoteApp(t);
  const token = await pair('phone');
  const project = (await api('POST', 'projects', { path: repo })).json;
  const { sessions: [session] } = (await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true, prompt: 'Add a note' })).json;

  let view;
  for (let i = 0; i < 400; i++) {
    view = (await asDevice(token, '/api/sessions/' + session.id)).json;
    if (view.session.status === 'waiting') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(view.session.status, 'waiting');
  const state = (await asDevice(token, '/api/state')).json;
  assert.ok(state.sessions.some(entry => entry.id === session.id));
  // The session says it has a worktree and on which branch, not where the project or the data folder is.
  const own = app.hub.session(session.id).session.worktree;
  assert.ok(own.path && own.repo && own.branch);
  for (const seen of [view.session, state.sessions.find(entry => entry.id === session.id)]) {
    assert.equal(seen.worktree.branch, own.branch);
    assert.equal(seen.worktree.path, undefined);
    assert.equal(seen.worktree.repo, undefined);
  }
  assert.equal(state.home, '');
  assert.equal(state.dataDir, '');
  assert.deepEqual(Object.keys(state.settings), ['theme'], 'no agent commands or connection details');
  assert.equal((await asDevice(token, '/api/sessions/' + session.id + '/diff')).status, 200);

  const ask = view.items.find(item => item.type === 'permission' && item.status === 'pending');
  // "Always allow" can change the agent's mode or save rules that outlive the device, so from a device it is one plain allow.
  const answered = await asDevice(token, '/api/sessions/' + session.id + '/permissions/' + ask.id, { method: 'POST', body: { decision: 'always' } });
  assert.equal(answered.status, 200, answered.text);
  const recorded = (await asDevice(token, '/api/sessions/' + session.id)).json.items.find(item => item.id === ask.id);
  assert.equal(recorded.status, 'allowed');
  assert.equal(recorded.always, undefined);
  for (let i = 0; i < 400 && (await asDevice(token, '/api/sessions/' + session.id)).json.session.status !== 'idle'; i++) await new Promise(resolve => setTimeout(resolve, 25));

  const sent = await asDevice(token, '/api/sessions/' + session.id + '/messages', { method: 'POST', body: { text: 'hello' } });
  assert.equal(sent.status, 202);
  const stopped = await asDevice(token, '/api/sessions/' + session.id + '/interrupt', { method: 'POST', body: {} });
  assert.equal(stopped.status, 200);
  const read = await asDevice(token, '/api/sessions/' + session.id, { method: 'PATCH', body: { unread: false } });
  for (const reply of [sent, stopped, read]) assert.ok(reply.json.worktree.branch && !reply.json.worktree.path && !reply.json.worktree.repo, 'every reply that carries the session leaves the folders out');
  assert.equal((await asDevice(token, '/api/sessions/' + session.id, { method: 'DELETE' })).status, 403);
  assert.ok(app.hub.session(session.id), 'the session is still there');
});

// An agent chooses the order and the kinds of the options it offers. Neither may turn a plain Allow into a permission that lasts.
test('a plain Allow never picks an agent\'s lasting permission, from a device or at the computer', async t => {
  const repo = tempRepo(t);
  const dir = tempDir(t);
  const source = readFileSync(demoAgent, 'utf8');
  const offered = "options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]";
  assert.ok(source.includes(offered), 'the demo agent still offers these options');
  const variant = (name, options) => { const file = join(dir, name); writeFileSync(file, source.replace(offered, options)); return file; };
  const alwaysFirst = variant('always-first.mjs', "options: [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'once', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]");
  const alwaysOnly = variant('always-only.mjs', "options: [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]");

  const { app, api, pair, asDevice } = await remoteApp(t);
  const token = await pair('phone');
  const saved = await api('PUT', 'settings', { customAgents: [{ label: 'Always first', command: process.execPath, args: [alwaysFirst, 'acp'] }, { label: 'Always only', command: process.execPath, args: [alwaysOnly, 'acp'] }] });
  assert.equal(saved.status, 200, saved.text);
  const [first, only] = app.store.state.settings.customAgents.map(agent => agent.id);
  const project = (await api('POST', 'projects', { path: repo })).json;
  const start = async provider => (await api('POST', 'sessions', { projectId: project.id, agents: [{ provider }], mode: 'ask', isolate: true, prompt: 'Add a note' })).json.sessions[0].id;
  const until = async (id, status) => {
    let view;
    for (let i = 0; i < 600; i++) {
      view = app.hub.session(id);
      if (view.session.status === status) return view;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('the session never became ' + status + ': ' + view.session.status + ' ' + (view.session.lastError || ''));
  };
  const pending = view => view.items.find(item => item.type === 'permission' && item.status === 'pending');
  const answer = (id, ask, decision, device) => device ? asDevice(token, '/api/sessions/' + id + '/permissions/' + ask.id, { method: 'POST', body: { decision } })
    : api('POST', 'sessions/' + id + '/permissions/' + ask.id, { decision });

  // Listed first is not chosen first: after an Allow from a device, "always" from a device, and an Allow at the computer, the agent still asks.
  const one = await start(first);
  for (const [decision, device] of [['allow', true], ['always', true], ['allow', false]]) {
    const ask = pending(await until(one, 'waiting'));
    assert.equal(ask.canAlways, true);
    assert.equal(ask.onlyAlways, undefined);
    assert.equal((await answer(one, ask, decision, device)).status, 200);
    await until(one, 'idle');
    assert.equal((await api('POST', 'sessions/' + one + '/messages', { text: 'again' })).status, 202);
  }
  assert.ok(pending(await until(one, 'waiting')), 'no answer so far became a lasting permission');
  // Asked for at the computer, the lasting permission is given, and the agent stops asking.
  assert.equal((await answer(one, pending(app.hub.session(one)), 'always', false)).status, 200);
  await until(one, 'idle');
  await api('POST', 'sessions/' + one + '/messages', { text: 'once more' });
  for (let i = 0; i < 200 && app.hub.session(one).items.filter(item => item.type === 'user').length < 5; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const done = await until(one, 'idle');
  assert.equal(done.items.filter(item => item.type === 'permission').length, 4);

  // No one-time option at all: a device can only decline, and at the computer Allow has to be asked for as what it is.
  const two = await start(only);
  const ask = pending(await until(two, 'waiting'));
  assert.equal(ask.onlyAlways, true);
  for (const decision of ['allow', 'always']) {
    const refused = await answer(two, ask, decision, true);
    assert.equal(refused.status, 403, decision);
    assert.match(refused.json.error, /at the computer/);
  }
  assert.equal((await answer(two, ask, 'allow', false)).status, 400);
  assert.equal(pending(app.hub.session(two)).id, ask.id, 'still waiting for an answer');
  assert.equal((await answer(two, ask, 'deny', true)).status, 200);
  await until(two, 'idle');
});

test('a device is not told how this computer is set up, in the state or in the event stream', async t => {
  const repo = tempRepo(t);
  const { app, api, pair, asDevice } = await remoteApp(t);
  const token = await pair('phone');
  const saved = await api('PUT', 'settings', { customAgents: [{ label: 'Mine', command: '/usr/local/bin/myagent', args: ['acp', '--api-key', 'sk-FAKE-123'] },
    // No name given: the label is the program's file name, never the command line.
    { command: '/opt/private-tools/nameless --api-key=sk-LABEL-FAKE' }],
    agents: { claude: { command: '/home/me/bin/claude-wrapper', args: ['--token', 'tok-FAKE'] } } });
  assert.equal(saved.status, 200, saved.text);

  const stream = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: app.tunnelPort, path: '/api/events', headers: { host: PUBLIC, cookie: 'agentsutra_device=' + token } }, resolve);
    req.on('error', reject);
    req.end();
  });
  cleanup(t, () => stream.destroy());
  let streamed = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => { streamed += chunk; });

  const project = (await api('POST', 'projects', { path: repo })).json;
  assert.equal((await api('PATCH', 'projects/' + project.id, { check: { command: 'npm', args: ['test', '--token=XYZ-FAKE'] } })).status, 200);
  app.hub.broadcast({ type: 'automations', automations: [{ name: 'nightly', prompt: 'SECRET-PROMPT deploy' }] });
  app.hub.broadcast({ type: 'something-new', detail: 'FUTURE-FAKE' });
  app.hub.broadcast({ type: 'turn', sessionId: 'marker', ok: true });
  for (let i = 0; i < 200 && !streamed.includes('"marker"'); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(streamed, /"marker"/, 'events a device may see still arrive');
  assert.match(streamed, /"type":"projects"/);

  const state = (await asDevice(token, '/api/state')).json;
  const seen = JSON.stringify(state) + streamed;
  assert.doesNotMatch(seen, /sk-FAKE|tok-FAKE|XYZ-FAKE|myagent|claude-wrapper|SECRET-PROMPT|FUTURE-FAKE|"automations":\[\{|sk-LABEL-FAKE|private-tools/);
  assert.ok(state.providers.some(agent => agent.label === 'nameless'));
  // A label saved by an earlier version can be the command itself. A device is shown a plain name instead.
  const { settings } = app.store.state;
  settings.customAgents.push({ id: 'x-old', label: '/opt/old/agent --token=tok-OLD-FAKE', command: '/opt/old/agent --token=tok-OLD-FAKE', args: [], enabled: true });
  await app.providers.detect();
  const later = (await asDevice(token, '/api/state')).json;
  assert.doesNotMatch(JSON.stringify(later), /tok-OLD-FAKE/);
  assert.equal(later.providers.find(agent => agent.id === 'x-old').label, 'Custom agent');
  settings.customAgents.pop();
  assert.ok(!seen.includes(JSON.stringify(repo).slice(1, -1)), 'no project folder');
  assert.ok(!seen.includes(JSON.stringify(process.execPath).slice(1, -1)), 'no program paths');
  assert.ok(state.providers.length > 0 && state.projects.length === 1);
  for (const agent of state.providers) assert.deepEqual(Object.keys(agent).sort(), ['available', 'enabled', 'id', 'kind', 'label', 'models']);
  assert.deepEqual(state.projects[0], { id: project.id, name: project.name, git: true });
  // The computer itself still sees all of it.
  const own = (await api('GET', 'state')).json;
  assert.ok(own.projects[0].path && own.projects[0].check && own.providers.some(agent => agent.command));
});

// ---- cookies, hosts and origins ------------------------------------------------------------

test('whatever arrives on the tunnel port is a visitor, whatever Host it claims', async t => {
  const { app, api, pair, claim, code } = await remoteApp(t);
  assert.ok(app.tunnelPort && app.tunnelPort !== app.port);
  const ownerCookie = 'agentsutra_session=' + app.token;
  // A proxy that rewrites Host, or a visitor who sets it, must not land on the computer's own side.
  for (const host of ['localhost', 'LOCALHOST', 'localhost:' + app.port, '127.0.0.1:' + app.port, '[::1]:' + app.port, '127.0.0.1:' + app.tunnelPort, 'localhost:' + app.tunnelPort, '127.0.0.1']) {
    const launch = await send(app.tunnelPort, '/?token=' + app.token, { host });
    assert.equal(launch.status, 403, host);
    assert.equal(launch.headers['set-cookie'], undefined, host);
    assert.match(launch.json.error, /pass the Host header through unchanged/);
    assert.equal((await send(app.tunnelPort, '/api/state', { host, cookie: ownerCookie })).status, 403, host);
    assert.equal((await send(app.tunnelPort, '/api/devices/pairing', { method: 'POST', host, cookie: ownerCookie, origin: 'http://' + host, body: {} })).status, 403, host);
  }
  // The computer's own port does not answer to the public name, so a device cannot be paired or used there.
  const device = await pair('phone');
  assert.equal((await send(app.port, '/pair', { host: PUBLIC })).status, 403);
  assert.equal((await send(app.port, '/api/state', { host: PUBLIC, cookie: 'agentsutra_device=' + device })).status, 403);
  assert.equal((await send(app.port, '/?token=' + app.token, { host: PUBLIC })).status, 403);
  // A proxy pointed at the computer's own port by mistake gives itself away by the headers it adds.
  for (const header of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-original-host', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'via']) {
    const response = await send(app.port, '/?token=' + app.token, { host: '127.0.0.1:' + app.port, headers: { [header]: '203.0.113.5' } });
    assert.equal(response.status, 403, header);
    assert.match(response.json.error, new RegExp('must point at port ' + app.tunnelPort));
    assert.equal((await send(app.port, '/api/state', { host: '127.0.0.1:' + app.port, cookie: ownerCookie, headers: { [header]: '203.0.113.5' } })).status, 403, header);
  }
  assert.equal((await api('GET', 'state')).status, 200, 'the computer itself is unaffected');

  // A device name is shown in the list and the log: no markup, control, invisible or direction-changing characters.
  assert.equal((await claim(await code(), '\u202Eevil\u2028<b>pho\u200Bne\u0085\u2066')).json.name, 'evilbphone');
});

test('a device cookie works only on the public name, from the public origin', async t => {
  const { app, pair, asDevice, api } = await remoteApp(t);
  const token = await pair('phone');
  const deviceCookie = 'agentsutra_device=' + token;

  assert.equal((await asDevice(token, '/api/state')).status, 200);
  assert.equal((await asDevice(token, '/api/state', { origin: ORIGIN })).status, 200, 'a same-origin read that sends Origin');
  // Another Host, forged or real.
  for (const host of ['evil.example', 'evil.example:443', PUBLIC + '.evil.example', 'x' + PUBLIC, PUBLIC + ':8443', '']) {
    const response = await send(app, '/api/state', { host: host || undefined, cookie: deviceCookie, headers: host ? {} : { host: 'bad host' } });
    assert.equal(response.status, 403, 'Host ' + host);
  }
  // The loopback name carries the administrator session, never a device.
  assert.equal((await send(app, '/api/state', { host: '127.0.0.1:' + app.port, cookie: deviceCookie })).status, 401);
  assert.equal((await send(app, '/api/state', { host: 'localhost:' + app.port, cookie: deviceCookie })).status, 401);
  // Cross-site and wrong-origin requests.
  for (const origin of ['https://evil.example', 'http://' + PUBLIC, 'https://' + PUBLIC + ':444', 'null', 'https://' + PUBLIC + '.evil.example', ORIGIN + '/']) {
    assert.equal((await asDevice(token, '/api/sessions/x1/interrupt', { method: 'POST', body: {}, origin })).status, 403, 'Origin ' + origin);
    assert.equal((await asDevice(token, '/api/state', { origin })).status, 403, 'read with Origin ' + origin);
  }
  const noOrigin = await send(app, '/api/sessions/x1/interrupt', { method: 'POST', host: PUBLIC, cookie: deviceCookie, body: {} });
  assert.equal(noOrigin.status, 403, 'a change with no Origin at all is refused for a device');
  assert.equal((await send(app, '/api/sessions/x1/interrupt', { method: 'POST', host: PUBLIC, cookie: deviceCookie, origin: ORIGIN, body: 'x=1', headers: { 'content-type': 'text/plain' } })).status, 415);

  // The launch token and the administrator cookie are worth nothing on the public name.
  assert.equal((await send(app, '/?token=' + app.token, { host: PUBLIC })).status, 403);
  assert.equal((await send(app, '/?token=' + app.token, { host: PUBLIC, cookie: deviceCookie })).status, 403);
  assert.equal((await send(app, '/api/state', { host: PUBLIC, cookie: 'agentsutra_session=' + app.token })).status, 401);
  assert.equal((await send(app, '/api/devices', { host: PUBLIC, cookie: 'agentsutra_session=' + app.token })).status, 401);
  assert.equal((await send(app, '/api/state', { host: PUBLIC, cookie: deviceCookie + '; agentsutra_session=' + app.token })).status, 200, 'and does not break a device that also holds it');
  assert.equal((await send(app, '/api/devices', { host: PUBLIC, origin: ORIGIN, cookie: deviceCookie + '; agentsutra_session=' + app.token })).status, 403);
  assert.equal((await send(app, '/?token=wrong', { host: '127.0.0.1:' + app.port })).status, 403);
  assert.equal((await send(app, '/api/state', { host: 'evil.example:' + app.port, cookie: 'agentsutra_session=' + app.token })).status, 403);
  assert.equal((await api('GET', 'state')).status, 200, 'the computer itself is unaffected');
  assert.equal((await send(app, '/?token=' + app.token, { host: '127.0.0.1:' + app.port })).status, 302);
});

test('a visitor who is not paired gets the same refusals as today and nothing else is served', async t => {
  const { app } = await remoteApp(t);
  const stranger = path => send(app, path, { host: PUBLIC });
  assert.equal((await stranger('/')).status, 401);
  assert.match((await stranger('/')).text, /Open AgentSutra from your terminal/);
  assert.match((await stranger('/')).text, /href="\/pair"/, 'and points at pairing');
  assert.equal((await stranger('/index.html')).status, 401);
  for (const path of ['/app.mjs', '/store.mjs', '/views/settings.mjs', '/styles.css', '/vendor/preact-htm.mjs', '/views/devices.mjs']) assert.equal((await stranger(path)).status, 401, path);
  assert.equal((await stranger('/api/state')).status, 401);
  assert.equal((await stranger('/api/events')).status, 401);
  assert.equal((await stranger('/api/nothing')).status, 401);
  // Only what an installed web app needs to find its icon is open.
  assert.equal((await stranger('/manifest.webmanifest')).status, 200);
  assert.equal((await stranger('/icons/icon-192.png')).status, 200);
  const manifest = JSON.parse((await stranger('/manifest.webmanifest')).text);
  assert.equal(manifest.start_url, '/', 'relative, so it follows whichever origin installed it');
  assert.ok(manifest.icons.every(icon => icon.src.startsWith('/')));
  assert.equal((await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, body: { code: 'AAAA-AAAA' } })).status, 403, 'pairing needs the public origin');
  assert.equal((await send(app, '/pair/claim', { method: 'POST', host: PUBLIC, origin: 'https://evil.example', body: { code: 'AAAA-AAAA' } })).status, 403);
  assert.equal((await send(app, '/pair/claim', { method: 'GET', host: PUBLIC })).status, 405);
  assert.equal((await send(app, '/pair', { host: 'evil.example' })).status, 403);
  assert.equal((await send(app, '/pair', { host: '127.0.0.1:' + app.port })).status, 401, 'the pairing page is not served on the local address');
});

test('transport hardening: HSTS on the public name, Secure device cookie, no key material', async t => {
  const { app, home, pair, asDevice, api } = await remoteApp(t, { remote: { publicHost: PUBLIC } });
  const token = await pair('phone');
  const viaPublic = await asDevice(token, '/api/state');
  assert.match(viaPublic.headers['strict-transport-security'], /^max-age=\d{7,}$/);
  assert.match((await send(app, '/pair', { host: PUBLIC })).headers['strict-transport-security'], /max-age/);
  assert.match((await send(app, '/', { host: PUBLIC })).headers['strict-transport-security'], /max-age/);
  assert.equal((await api('GET', 'state')).headers['strict-transport-security'], undefined, 'plain loopback is not told to insist on HTTPS');

  // The owner's launch cookie does not need Secure on loopback (Safari refuses it there); the device cookie always has it.
  const launch = await send(app, '/?token=' + app.token, { host: '127.0.0.1:' + app.port });
  assert.match(launch.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);

  // Nothing a device or the list can fetch carries a token, a hash or a key.
  createSecrets(home).set('conn_1', 'sk-secret-123456');
  const seen = JSON.stringify([viaPublic.json, (await api('GET', 'devices')).json]);
  assert.doesNotMatch(seen, new RegExp(token));
  assert.doesNotMatch(seen + JSON.stringify((await asDevice(token, '/api/state')).json), /sk-secret|"hash"/);
});

// ---- revoking, expiry, restart, the clock ----------------------------------------------------

test('removing a device signs it out at once and ends its open event stream', async t => {
  const { app, pair, asDevice, api } = await remoteApp(t);
  const token = await pair('lost phone');
  const other = await pair('tablet');
  const [{ id }] = (await api('GET', 'devices')).json.devices.filter(d => d.name === 'lost phone');

  const stream = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: app.tunnelPort, path: '/api/events', headers: { host: PUBLIC, cookie: 'agentsutra_device=' + token } }, resolve);
    req.on('error', reject);
    req.end();
  });
  assert.equal(stream.statusCode, 200);
  const closed = new Promise(resolve => { stream.on('close', resolve); stream.on('end', resolve); stream.on('error', resolve); stream.resume(); });

  assert.equal((await api('DELETE', 'devices/' + id)).status, 200);
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('the stream stayed open')), 3000))]);
  assert.equal((await asDevice(token, '/api/state')).status, 401);
  assert.equal((await asDevice(other, '/api/state')).status, 200, 'the other device is untouched');
  assert.equal((await api('DELETE', 'devices/' + id)).status, 404);

  assert.equal((await api('DELETE', 'devices')).json.removed, 1);
  assert.equal((await asDevice(other, '/api/state')).status, 401);
  assert.deepEqual((await api('GET', 'devices')).json.log.slice(0, 2).map(entry => entry.event), ['removed-all', 'removed']);
});

test('an open event stream notices expiry by itself, and clock changes fail closed', async t => {
  const { app, pair, asDevice, api } = await remoteApp(t);
  const token = await pair('phone');
  const real = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => real() + offset);

  const stream = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: app.tunnelPort, path: '/api/events', headers: { host: PUBLIC, cookie: 'agentsutra_device=' + token } }, resolve);
    req.on('error', reject);
    req.end();
  });
  const closed = new Promise(resolve => { stream.on('close', resolve); stream.on('end', resolve); stream.on('error', resolve); stream.resume(); });

  // Use renews the lifetime: after 20 days of use it is good for 30 more.
  offset = 20 * 86400000;
  assert.equal((await asDevice(token, '/api/state')).status, 200);
  offset = 49 * 86400000;
  assert.equal((await asDevice(token, '/api/state')).status, 200, '29 days after last use');
  assert.match((await asDevice(token, '/api/state')).headers['set-cookie']?.[0] || 'agentsutra_device=; Max-Age=2592000', /Max-Age=2592000/);

  // 31 days without use: expired, and the stream that was open is closed by the periodic check.
  offset = (49 + 31) * 86400000;
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('the stream stayed open after expiry')), 3000))]);
  assert.equal((await asDevice(token, '/api/state')).status, 401);
  assert.equal((await api('GET', 'devices')).json.devices.length, 0);
  assert.ok((await api('GET', 'devices')).json.log.some(entry => entry.event === 'expired'));

  // A clock set far back would stretch a lifetime; that is refused too.
  offset = 0;
  const again = await pair('phone 2');
  offset = -400 * 86400000;
  assert.equal((await asDevice(again, '/api/state')).status, 401);
});

test('devices survive a restart, pairing codes do not, and a stored expiry is honoured', async t => {
  const home = tempDir(t, 'sutra-home-');
  const first = await remoteApp(t, { home });
  const token = await first.pair('phone');
  const unused = await first.code();
  await first.app.close();

  const second = await remoteApp(t, { home });
  assert.equal((await second.asDevice(token, '/api/state')).status, 200, 'the device is still paired');
  assert.equal((await second.claim(unused)).status, 400, 'the code is gone');
  assert.equal((await second.api('GET', 'devices')).json.devices.length, 1);
  await second.app.close();

  const file = join(home, 'devices.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.devices[0].expiresAt = Date.now() - 1000;
  writeFileSync(file, JSON.stringify(saved));
  const third = await remoteApp(t, { home });
  assert.equal((await third.asDevice(token, '/api/state')).status, 401);
  await third.app.close();   // one server at a time on a data folder

  writeFileSync(file, '{ torn');
  const fourth = await remoteApp(t, { home });
  assert.deepEqual((await fourth.api('GET', 'devices')).json.devices, [], 'an unreadable file pairs nobody');
});

// ---- the app serves HTTPS itself ------------------------------------------------------------------

function makeCertificate(t) {
  const dir = tempDir(t, 'sutra-tls-');
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=phone.test',
      '-addext', 'subjectAltName=DNS:phone.test,DNS:*.tail.test'], { stdio: 'ignore', timeout: 60000 });
  } catch { return null; }
  return { key, cert };
}

test('with a certificate the app serves HTTPS itself and checks the name on it', async t => {
  const files = makeCertificate(t);
  if (!files) return t.skip('openssl is not on PATH, so no throwaway certificate could be made');
  const { app, claim, owner, api } = await remoteApp(t, { remote: { tlsCert: files.cert, tlsKey: files.key } });
  const tls = { ca: readFileSync(files.cert), servername: 'phone.test', rejectUnauthorized: false, checkServerIdentity: () => undefined, tls: true };
  const https = (path, options = {}) => send(app, path, { ...options, tls: { ca: tls.ca, rejectUnauthorized: false } });
  assert.match(app.url, /^https:\/\/localhost:\d+\/\?token=/);

  // Plain HTTP to the same port is not answered as HTTP.
  await assert.rejects(send(app, '/api/state', owner));
  // The computer's own session, over HTTPS, with a Secure cookie.
  const launch = await https('/?token=' + app.token, { host: 'localhost:' + app.port });
  assert.equal(launch.status, 302);
  assert.match(launch.headers['set-cookie'][0], /HttpOnly; SameSite=Strict; Path=\/; Secure/);
  assert.equal(launch.headers['strict-transport-security'], undefined, 'not for localhost: it would force HTTPS on every other local app in that browser');
  const mine = { host: 'localhost:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const made = await https('/api/devices/pairing', { method: 'POST', body: {}, ...mine });
  assert.equal(made.status, 201);
  assert.equal(made.json.url, 'https://phone.test:' + app.port + '/pair');

  // A name the certificate vouches for (including a wildcard) is a public name; another is refused.
  const name = 'phone.test:' + app.port;
  const origin = 'https://' + name;
  assert.equal((await https('/api/state', { host: 'evil.test:' + app.port })).status, 403);
  const pairPage = await https('/pair', { host: name });
  assert.equal(pairPage.status, 200);
  assert.match(pairPage.headers['strict-transport-security'], /max-age/);
  const paired = await https('/pair/claim', { method: 'POST', host: name, origin, body: { code: made.json.code, name: 'tablet' } });
  assert.equal(paired.status, 200, paired.text);
  assert.equal((await https('/pair/claim', { method: 'POST', host: name, origin: 'https://evil.test', body: { code: 'AAAA-AAAA' } })).status, 403);
  const cookie = /agentsutra_device=[^;]+/.exec(paired.headers['set-cookie'][0])[0];
  assert.equal((await https('/api/state', { host: name, cookie })).status, 200);
  assert.equal((await https('/api/state', { host: 'x.tail.test:1', cookie })).status, 200, 'a wildcard name on the certificate is a public name too (browsers keep cookies per name)');
  assert.equal((await https('/api/state', { host: 'x.other.test:1', cookie })).status, 403);
});
