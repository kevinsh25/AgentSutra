import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '../cli/manifest.mjs';
import { readingUpload } from './attachments.mjs';
import { branches, repoInfo } from './git.mjs';
import { createHub } from './hub.mjs';
import { enabledServers, probeAll, readManifest, writeManifest } from './mcp.mjs';
import { createProviders } from './providers/index.mjs';
import { actionsRoutes } from './routes/actions.mjs';
import { frameSource, wrongName } from './preview.mjs';
import { checkpointRoutes } from './routes/checkpoints.mjs';
import { forkRoutes } from './routes/fork.mjs';
import { commandsRoutes } from './routes/commands.mjs';
import { filesRoutes } from './routes/files.mjs';
import { terminalRoutes } from './routes/terminal.mjs';
import { compareRoutes } from './routes/compare.mjs';
import { automationRoutes } from './routes/automations.mjs';
import { dashboardRoutes } from './routes/dashboard.mjs';
import { keysRoutes } from './routes/keys.mjs';
import { modelRoutes } from './routes/models.mjs';
import { openKeys } from './secrets.mjs';
import { remoteRoutes } from './routes/remote.mjs';
import { createHooks } from './hooks.mjs';
import { importRoutes } from './routes/import.mjs';
import { issueRoutes } from './routes/issues.mjs';
import { createRemote, deviceDecision, eventForDevice } from './remote.mjs';
import { sessionRoutes } from './routes/sessions.mjs';
import { draftRoutes } from './routes/draft.mjs';
import { reviewRoutes } from './routes/review.mjs';
import { updateRoutes } from './routes/update.mjs';
import { teamRoutes } from './routes/teams.mjs';
import { sandboxRoutes } from './routes/sandbox.mjs';
import { createTeams } from './team.mjs';
import { createScheduler } from './scheduler.mjs';
import { EXIT_IN_USE, removeInstance, takeLock, writeInstance } from './service.mjs';
import { createStore } from './store.mjs';
import { parseLimits } from './usage.mjs';
import { HttpError, VERSION, isDirectory, record } from './util.mjs';

const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const COOKIE = 'agentsutra_session';

// The app can run commands as the user, so every request must prove it comes
// from the browser tab this process opened: a local Host, a same-origin
// request, and the secret token handed over in the launch URL.
// One server per data folder: the folder is locked before anything else starts (see takeLock in core/service.mjs).
export async function startServer(options = {}) {
  const store = createStore(options.home);
  const lock = takeLock(store.root);
  try { return await run(options, store, lock); } catch (error) { lock.release(); throw error; }
}

async function run({ port = 4517, host = '127.0.0.1', demo = false, token = randomBytes(24).toString('base64url'), remote: remoteSettings, recheckMs, tunnelPort, commandLimitMs, followMs, checkpointLimits, teamOptions, allowSharedHome = false }, store, lock) {
  await openKeys(store.root);   // keys kept in the system keychain are read once here, so the rest of the app stays synchronous
  // Off unless asked for (see core/remote.mjs). With it off, none of the code below behaves differently.
  const remote = remoteSettings ? createRemote({ root: store.root, recheckMs, ...remoteSettings }) : null;
  if (remote?.publicHost && !['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('With a public host the app listens on this computer only.');
  const providers = createProviders({ store, demo });
  await providers.detect();
  const hub = createHub({ store, providers, commandLimitMs, followMs, checkpointLimits });
  hub.addSecret(token);   // the launch token is never given to a terminal's shell, a command, a check, a setup or an action
  const scheduler = createScheduler({ store, hub });
  const hooks = createHooks({ scheduler, root: store.root });
  const teams = createTeams({ ...teamOptions, store, hub, providers, address: () => 'http://' + (host === '::1' ? '[::1]' : '127.0.0.1') + ':' + server.address().port });
  remote?.push.watch(hub);   // empty pushes to devices that turned notifications on; see core/push.mjs
  const streams = new Set();
  const deviceStreams = new Set();   // these get only what core/remote.mjs lets a device see

  hub.subscribe(event => {
    const frame = 'data: ' + JSON.stringify(event) + '\n\n';
    for (const stream of streams) if (!deviceStreams.has(stream)) stream.write(frame);
    if (!deviceStreams.size) return;
    const shown = eventForDevice(event);
    if (!shown) return;
    const deviceFrame = shown === event ? frame : 'data: ' + JSON.stringify(shown) + '\n\n';
    for (const stream of deviceStreams) stream.write(deviceFrame);
  });

  const sameToken = value => {
    const a = Buffer.from(String(value || '')), b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const cookieOf = request => {
    for (const part of (request.headers.cookie || '').split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === COOKIE) return rest.join('=');
    }
    return '';
  };

  function localHost(request, actualPort) {
    const header = request.headers.host || '';
    const name = header.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return true;   // the user chose to expose it
    return (name === 'localhost' || name === '127.0.0.1' || name === '::1') && (!/:(\d+)$/.test(header) || header.endsWith(':' + actualPort));
  }

  const json = (response, status, body) => {
    const text = JSON.stringify(body);
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-length': Buffer.byteLength(text) });
    response.end(text);
  };

  function readBody(request, limit = 2 * 1024 * 1024) {
    return new Promise((resolveBody, reject) => {
      const chunks = [];
      let size = 0;
      request.on('data', chunk => {
        size += chunk.length;
        if (size > limit) { reject(new HttpError(413, 'Request too large.')); request.destroy(); }
        else chunks.push(chunk);
      });
      request.on('end', () => {
        if (!chunks.length) return resolveBody({});
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!record(body)) throw new Error();
          resolveBody(body);
        } catch { reject(new HttpError(400, 'Expected a JSON object.')); }
      });
      request.on('error', reject);
    });
  }

  function state(device) {
    const full = {
      version: VERSION, platform: process.platform, home: homedir(), dataDir: store.root,
      projects: store.state.projects, sessions: hub.sessions(), providers: providers.list(),
      settings: store.state.settings, automations: store.state.automations
    };
    return remote ? remote.decorate(full, device) : full;
  }

  function listFolders(path) {
    const dir = resolve(path || homedir());
    if (!isDirectory(dir)) throw new HttpError(400, 'That folder does not exist.');
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => entry.name).sort((a, b) => a.localeCompare(b)).slice(0, 500);
    } catch { throw new HttpError(403, 'That folder cannot be read.'); }
    const parent = dirname(dir);
    return { path: dir, parent: parent === dir ? null : parent, folders: entries, separator: sep };
  }

  function saveSettings(patch) {
    const settings = store.state.settings;
    if (['system', 'light', 'dark'].includes(patch.theme)) settings.theme = patch.theme;
    if (typeof patch.defaultProvider === 'string') settings.defaultProvider = patch.defaultProvider.slice(0, 64);
    if (['ask', 'auto-edit', 'plan', 'full'].includes(patch.defaultMode)) settings.defaultMode = patch.defaultMode;
    if (typeof patch.isolateByDefault === 'boolean') settings.isolateByDefault = patch.isolateByDefault;
    if (typeof patch.shareMcp === 'boolean') settings.shareMcp = patch.shareMcp;
    if (typeof patch.dictation === 'boolean') settings.dictation = patch.dictation;
    if (patch.limits !== undefined) settings.limits = parseLimits(patch.limits, settings.limits);
    if (record(patch.agents)) {
      for (const [id, value] of Object.entries(patch.agents)) {
        if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || !record(value)) continue;
        const entry = {};
        if (typeof value.command === 'string' && value.command.trim()) entry.command = value.command.trim().slice(0, 500);
        if (typeof value.enabled === 'boolean') entry.enabled = value.enabled;
        if (typeof value.appServer === 'boolean') entry.appServer = value.appServer;
        if (Array.isArray(value.args)) entry.args = value.args.filter(arg => typeof arg === 'string').slice(0, 40);
        settings.agents[id] = { ...settings.agents[id], ...entry };
        if (value.command === '') delete settings.agents[id].command;
      }
    }
    if (Array.isArray(patch.customAgents)) {
      const seen = new Set(['claude', 'codex', 'gemini', 'opencode', 'goose', 'hermes', 'sutra', 'demo']);
      settings.customAgents = [];
      for (const agent of patch.customAgents.slice(0, 20)) {
        if (!record(agent) || typeof agent.command !== 'string' || !agent.command.trim()) throw new HttpError(400, 'Each custom agent needs a command.');
        // With no name given, the program's file name: the label is shown to paired devices, the command is not.
        const label = String(agent.label && agent.label !== agent.command ? agent.label : basename(agent.command.trim().replace(/\\/g, '/')).split(/\s+-/)[0] || 'Agent').trim().slice(0, 40);
        let id = /^[a-z][a-z0-9_-]{0,31}$/.test(agent.id || '') ? agent.id : 'x-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
        while (seen.has(id)) id += '-2';
        seen.add(id);
        const args = Array.isArray(agent.args) ? agent.args.filter(a => typeof a === 'string').slice(0, 40) : [];
        settings.customAgents.push({ id, label, command: agent.command.trim().slice(0, 500), args, enabled: agent.enabled !== false });
      }
    }
    if (record(patch.sutra)) {
      const sutra = settings.sutra;
      if (['anthropic', 'openai'].includes(patch.sutra.api)) sutra.api = patch.sutra.api;
      for (const key of ['model', 'baseUrl']) if (typeof patch.sutra[key] === 'string') sutra[key] = patch.sutra[key].trim().slice(0, 300);
      if (typeof patch.sutra.keyVar === 'string' && /^([A-Za-z_][A-Za-z0-9_]*)?$/.test(patch.sutra.keyVar.trim())) sutra.keyVar = patch.sutra.keyVar.trim();
      if (sutra.baseUrl && !/^https?:\/\//.test(sutra.baseUrl)) throw new HttpError(400, 'The base URL must start with http:// or https://.');
    }
    store.save();
    return settings;
  }

  async function api(request, response, url, device) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
    const method = request.method;
    const route = method + ' ' + parts.map((part, index) => index % 2 === 1 && parts[0] !== 'mcp' && parts[0] !== 'providers' && parts[0] !== 'import' ? ':id' : part).join('/');
    if (device) remote.gate(route);   // a paired device may use only the routes listed in core/remote.mjs
    const body = method === 'GET' || method === 'DELETE' ? {} : route === 'POST sessions/:id/attachments' ? await readingUpload(() => readBody(request, 8 * 1024 * 1024)) : await readBody(request);
    if (device) remote.gate(route, body);
    const id = parts[1], sub = parts[3];
    // A device gets a session without the folders core/remote.mjs keeps from it, whichever reply carries it.
    const shown = reply => device ? remote.replyForDevice(reply) : reply;

    // Feature areas keep their routes in their own modules.
    for (const handle of [automationRoutes, importRoutes, issueRoutes, dashboardRoutes, modelRoutes, keysRoutes, compareRoutes, actionsRoutes, commandsRoutes, checkpointRoutes, forkRoutes, filesRoutes, terminalRoutes, sessionRoutes, draftRoutes, reviewRoutes, updateRoutes, remoteRoutes, teamRoutes, sandboxRoutes]) {
      const answer = await handle({ route, method, parts, id, sub, body, url, store, hub, providers, scheduler, remote, device, request, response, teams });
      if (answer?.stream) return;   // the route wrote the reply itself
      if (answer?.bytes) {   // a file download
        response.writeHead(answer.status || 200, { ...answer.headers, 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'content-length': answer.bytes.length });
        return response.end(answer.bytes);
      }
      if (answer !== undefined) return json(response, answer.status || 200, answer.body);
    }

    switch (route) {
      case 'GET state': return json(response, 200, state(device));
      case 'GET fs': return json(response, 200, listFolders(url.searchParams.get('path')));
      case 'POST projects': return json(response, 201, await hub.addProject(body));
      case 'DELETE projects/:id': hub.removeProject(id); return json(response, 200, { ok: true });
      case 'GET projects/:id/git': {
        const project = store.state.projects.find(p => p.id === id);
        if (!project) throw new HttpError(404, 'That project no longer exists.');
        const info = await repoInfo(project.path);
        return json(response, 200, { ...info, branches: info.git ? await branches(project.path) : [] });
      }
      case 'POST sessions': return json(response, 201, { sessions: await hub.createSessions(body) });
      case 'GET sessions/:id': return json(response, 200, shown(hub.session(id)));
      case 'PATCH sessions/:id': return json(response, 200, shown(hub.updateSession(id, body)));
      case 'DELETE sessions/:id': await hub.deleteSession(id); return json(response, 200, { ok: true });
      case 'POST sessions/:id/messages': return json(response, 202, shown(hub.send(id, body.text, body.attachments, { typed: !body.origin })));
      case 'POST sessions/:id/queue/:id/now': return json(response, 200, shown(await hub.steer(id, sub)));
      case 'POST sessions/:id/interrupt': return json(response, 200, shown(await hub.interrupt(id)));
      case 'GET sessions/:id/diff': return json(response, 200, await hub.diff(id));
      case 'POST sessions/:id/git': return json(response, 200, await hub.gitAction(id, body));
      case 'POST sessions/:id/permissions/:id': {
        if (!['allow', 'always', 'deny'].includes(body.decision)) throw new HttpError(400, 'Unknown decision.');
        // Some agents offer no one-time permission. Allowing then lasts, which is a choice for the person at the computer to make knowingly.
        if (body.decision !== 'deny' && hub.session(id).items.find(item => item.id === sub)?.onlyAlways) {
          if (device) throw new HttpError(403, 'This agent only offers a permission that lasts. Answer it at the computer, or decline.');
          if (body.decision === 'allow') throw new HttpError(400, 'This agent only offers a permission that lasts. Choose Always allow, or decline.');
        }
        hub.answer(id, sub, { decision: device ? deviceDecision(body.decision) : body.decision, answers: record(body.answers) ? body.answers : undefined,
          message: typeof body.message === 'string' ? body.message.slice(0, 2000) : undefined });
        return json(response, 200, { ok: true });
      }
      case 'GET mcp': return json(response, 200, readManifest(store.manifestPath));
      case 'PUT mcp': return json(response, 200, writeManifest(store.manifestPath, body.servers));
      case 'POST mcp/probe': return json(response, 200, { reports: await probeAll(store.manifestPath, typeof body.name === 'string' ? body.name : undefined) });
      case 'GET mcp/export': {
        const servers = enabledServers(store.manifestPath);
        if (!servers.size) throw new HttpError(409, 'Enable at least one server first.');
        return json(response, 200, { text: render(servers, url.searchParams.get('client') || 'claude') });
      }
      case 'PUT settings': {
        const settings = saveSettings(body);
        await providers.detect();
        hub.broadcast({ type: 'state' });
        return json(response, 200, settings);
      }
      case 'POST providers/refresh': return json(response, 200, { providers: await providers.detect() });
      case 'DELETE automations/:id': scheduler.remove(id); return json(response, 200, { ok: true });
      case 'POST automations/:id/run': return json(response, 202, await scheduler.runNow(id));
      default: throw new HttpError(404, 'No such endpoint.');
    }
  }

  function serveStatic(request, response, url) {
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = normalize(join(webRoot, name));
    if (!file.startsWith(webRoot) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      response.writeHead(404, { 'content-type': 'text/plain', 'x-frame-options': 'DENY' });
      return response.end('Not found');
    }
    response.writeHead(200, {
      'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' " + frameSource(request.headers.host) + "; frame-src " + frameSource(request.headers.host) + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    });
    createReadStream(file).pipe(response);
  }

  const onRequest = async (request, response, viaTunnel = false) => {
    const actualPort = server.address()?.port;
    try {
      const url = new URL(request.url, 'http://localhost');
      let device = null, owner = true;   // a paired device, or this computer's own session
      const hook = url.pathname === '/hooks' || url.pathname.startsWith('/hooks/');   // a program calling a webhook: see core/hooks.mjs
      if (remote) {
        const early = await remote.preflight(request, response, url, { readBody, viaTunnel });
        if (early.handled) return;
        owner = early.kind === 'owner';
        if (!owner && !hook) device = remote.authenticate(request, response);
      } else if (!localHost(request, actualPort)) throw new HttpError(403, 'Open AgentSutra with the address it printed at startup.');
      // The one route without the token cookie and the Origin check. The Host check above has run; the signature check is in hooks.mjs.
      if (hook) return await hooks.handle(request, response, /^\/hooks\/([^/]{1,64})\/?$/.exec(url.pathname)?.[1] ?? '', { remote: !owner });
      // A team lead's tools carry their own capability and reach only these routes; see core/team.mjs.
      if (url.pathname.startsWith('/api/team-mcp/')) return await teams.serve(request, response, url, { owner: owner && !device, port: actualPort, readBody });

      // One loopback name per run: the one it prints. Under another one nothing is served, no cookie is set and none is accepted, so a
      // server on the other name (the preview's) cannot be sent one. A page is sent to the printed name, with its ?token= for a first open.
      const printed = remote ? null : wrongName(host, request.headers.host);
      if (printed) {
        if (url.pathname.startsWith('/api/') || request.method !== 'GET') throw new HttpError(403, 'Open AgentSutra at http://' + printed + ':' + actualPort + ', the address it printed at startup.');
        response.writeHead(302, { 'x-frame-options': 'DENY', location: 'http://' + printed + ':' + actualPort + request.url, 'cache-control': 'no-store' });
        return response.end();
      }
      // The launch link carries the token once; it becomes a cookie and leaves the address bar.
      if (url.pathname === '/' && url.searchParams.has('token')) {
        if (!sameToken(url.searchParams.get('token'))) throw new HttpError(403, 'That link has expired. Use the address AgentSutra printed at startup.');
        response.writeHead(302, { location: '/', 'x-frame-options': 'DENY', 'set-cookie': COOKIE + '=' + token + '; HttpOnly; SameSite=Strict; Path=/' + (remote?.ownerCookieFlags(request) || ''), 'cache-control': 'no-store' });
        return response.end();
      }
      const authed = owner && sameToken(cookieOf(request));
      const signedIn = authed || !!device;
      if (!url.pathname.startsWith('/api/')) {
        // With remote access on, nothing but the manifest and icons is served to a visitor who is not signed in.
        if (!signedIn && (remote ? !remote.publicAsset(url.pathname) : url.pathname === '/' || url.pathname === '/index.html')) {
          response.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" });
          return response.end('<!doctype html><meta charset="utf-8"><title>AgentSutra</title><body style="font:16px system-ui;max-width:34rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5"><h1 style="font-size:1.3rem">Open AgentSutra from your terminal</h1><p>This page needs the private link that AgentSutra printed when it started. Copy that link into this browser, or run <code>node agentsutra.mjs ui</code> again.</p>' + (remote && !owner ? '<p><a href="/pair">Pair this device</a></p>' : ''));
        }
        if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        return serveStatic(request, response, url);
      }
      if (!signedIn) throw new HttpError(401, 'Not signed in. Open the link AgentSutra printed at startup.');
      if (device) remote.checkOrigin(request);
      const origin = request.headers.origin;
      // "null" (sandboxed pages) or garbage cannot be parsed: treat as foreign instead of crashing.
      const originHost = origin ? (() => { try { return new URL(origin).host; } catch { return null; } })() : undefined;
      if (!device && origin && originHost !== request.headers.host) throw new HttpError(403, 'Cross-site requests are not allowed.');
      if (request.method !== 'GET' && !(request.headers['content-type'] || '').startsWith('application/json') && request.method !== 'DELETE') {
        throw new HttpError(415, 'Send JSON.');
      }

      if (url.pathname === '/api/events') {
        if (device) remote.gate('GET events');
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-frame-options': 'DENY', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        response.write('retry: 1500\n\ndata: ' + JSON.stringify({ type: 'hello', version: VERSION }) + '\n\n');
        streams.add(response);
        if (device) { deviceStreams.add(response); remote.attachStream(response, device.id, streams); }
        request.on('close', () => { streams.delete(response); deviceStreams.delete(response); });
        return;
      }
      await api(request, response, url, device);
    } catch (error) {
      if (response.headersSent) return response.end();
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      json(response, status, { error: status === 500 ? 'Something went wrong inside AgentSutra: ' + error.message : error.message });
    }
  };
  const server = remote?.tls ? createSecureServer(remote.tls, (request, response) => onRequest(request, response)) : createServer((request, response) => onRequest(request, response));
  // With a public host the tunnel gets a port of its own, so a visitor can never be taken for this computer's own browser.
  const tunnel = remote?.publicHost ? createServer((request, response) => onRequest(request, response, true)) : null;

  const beat = setInterval(() => { for (const stream of streams) stream.write(': keep-alive\n\n'); }, 20000);
  beat.unref();

  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolveListen);
  });
  const address = server.address();
  if (tunnel) {
    const wanted = tunnelPort ?? (port ? address.port + 1 : 0);
    try {
      if (wanted > 65535) throw Object.assign(new Error(), { code: 'EADDRINUSE' });
      await new Promise((resolveListen, reject) => {
        tunnel.once('error', reject);
        tunnel.listen(wanted, host, resolveListen);
      });
    } catch (error) {
      server.close();
      throw error.code === 'EADDRINUSE' ? Object.assign(new Error('Port ' + wanted + ', for the tunnel, cannot be used. Choose another with --tunnel-port.'), { code: 'EADDRINUSE', tunnel: true, exitCode: EXIT_IN_USE }) : error;
    }
  }
  remote?.listening(address.port, tunnel?.address().port);
  const shown = host === '::1' ? '[::1]' : host === '0.0.0.0' ? '127.0.0.1' : host;
  try {
    writeInstance(store.root, { port: address.port, token, scheme: remote?.tls ? 'https' : 'http', host, allowSharedHome });   // for `agentsutra link`: a secret, see core/service.mjs
  } catch (error) {
    // Without that file nobody can find the link, so a server that runs on is worse than one that does not start.
    clearInterval(beat);
    remote?.close();
    server.closeAllConnections?.(); tunnel?.closeAllConnections?.();
    await Promise.all([new Promise(done => server.close(done)), tunnel && new Promise(done => tunnel.close(done))]);
    await hub.shutdown();
    store.flush();
    throw new Error('Could not write ' + store.root + '/instance.json, which `agentsutra link` needs: ' + error.message);
  }
  scheduler.start();
  return {
    url: (remote?.tls ? 'https://localhost' : 'http://' + shown) + ':' + address.port + '/?token=' + token,
    port: address.port, tunnelPort: tunnel?.address().port, token, hub, store, providers, scheduler, remote, teams,
    async close() {
      try {
        clearInterval(beat);
        teams.close();
        removeInstance(store.root, token);
        remote?.close();
        scheduler.stop();
        const agentsGone = hub.shutdown();
        store.flush();
        for (const stream of streams) stream.end();
        server.closeAllConnections?.();
        tunnel?.closeAllConnections?.();
        await Promise.all([new Promise(done => server.close(done)), tunnel && new Promise(done => tunnel.close(done))]);
        await agentsGone;
        store.flush();
      } finally { lock.release(); }   // last, so a new start cannot overlap with our final writes
    }
  };
}
