import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { git, idle, startApp, tempDir, tempRepo, texts, waiting } from './helpers.mjs';

test('the API is closed without the launch token, to other hosts and to other sites', async t => {
  const { app, base, raw, cookie } = await startApp(t);

  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/state', { headers: { cookie: 'agentsutra_session=wrong' } })).status, 401);
  assert.equal((await fetch(base + '/')).status, 401, 'the page itself asks for the launch link');
  assert.equal((await fetch(base + '/?token=nope', { redirect: 'manual' })).status, 403);

  const launch = await fetch(app.url, { redirect: 'manual' });
  assert.equal(launch.status, 302);
  assert.match(launch.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal(launch.headers.get('location'), '/', 'the token leaves the address bar');

  // A page on another origin that knows the port still cannot reach the API through DNS rebinding or a cross-site request.
  const rebound = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: app.port, path: '/api/state', headers: { cookie, host: 'evil.example:' + app.port } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(rebound, 403);
  assert.equal((await raw('POST', '/api/projects', { path: '/' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await raw('POST', '/api/projects', 'path=/', { 'content-type': 'text/plain' })).status, 415);

  assert.equal((await raw('GET', '/api/state')).status, 200);
  assert.equal((await raw('GET', '/api/nothing')).status, 404);
  assert.equal((await raw('GET', '/../core/server.mjs')).status, 404);
  assert.equal((await raw('GET', '/%2e%2e/package.json')).status, 404);
  const page = await raw('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
});

test('a session streams, asks before editing, and its worktree merges back', async t => {
  const repo = tempRepo(t);
  const { app, call, until, start, pending, decide } = await startApp(t);
  const events = [];
  app.hub.subscribe(event => events.push(event.type));
  const project = await call('POST', 'projects', { path: repo });
  assert.equal(project.git, true);

  const [session] = await start(project.id, 'Add a note about tests');
  assert.ok(session.worktree, 'isolated sessions get a worktree');
  assert.notEqual(session.cwd, repo);

  let view = await until(session.id, waiting);
  const permission = pending(view);
  assert.equal(permission.kind, 'edit');
  assert.ok(permission.diffs?.length, 'the approval shows the proposed edit');
  assert.ok(!existsSync(join(session.cwd, 'SUTRA_DEMO.md')), 'nothing is written before approval');

  await decide(session.id, permission, 'allow');
  view = await until(session.id, idle);
  assert.deepEqual(view.items.map(item => item.type), ['user', 'thinking', 'plan', 'assistant', 'tool', 'tool', 'permission', 'tool', 'assistant']);
  assert.ok(view.items.filter(item => item.type === 'tool').every(item => item.status === 'ok'));
  assert.match(texts(view), /scripted run/);
  assert.ok(!existsSync(join(repo, 'SUTRA_DEMO.md')), 'the project checkout is untouched until merge');

  const diff = await call('GET', 'sessions/' + session.id + '/diff');
  assert.deepEqual(diff.files.map(file => [file.path, file.additions, file.deletions]), [['SUTRA_DEMO.md', 5, 0]]);

  // Merging lands on the branch the session started from, and nowhere else.
  git(repo, 'checkout', '-q', '-b', 'other');
  await assert.rejects(call('POST', 'sessions/' + session.id + '/git', { action: 'merge' }), /is on other now/);
  git(repo, 'checkout', '-q', 'main');
  await call('POST', 'sessions/' + session.id + '/git', { action: 'merge' });
  assert.match(readFileSync(join(repo, 'SUTRA_DEMO.md'), 'utf8'), /Add a note about tests/);
  assert.equal(git(repo, 'status', '--porcelain'), '');

  await call('POST', 'sessions/' + session.id + '/git', { action: 'discard' });
  assert.ok(!existsSync(session.cwd), 'the worktree folder is removed');
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  const kept = (await call('GET', 'sessions/' + session.id)).items.map(item => item.id);
  assert.deepEqual(kept.slice(0, view.items.length), view.items.map(item => item.id), 'the transcript is kept');
  for (const type of ['session', 'item', 'delta', 'turn']) assert.ok(events.includes(type), 'broadcasts ' + type);
});

test('declining an edit leaves the files alone, and the session continues afterwards', async t => {
  const repo = tempRepo(t);
  const { call, until, start, pending, decide } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [session] = await start(project.id, 'Try something');

  let view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'deny');
  view = await until(session.id, idle);
  assert.equal(view.items.find(item => item.type === 'permission').status, 'denied');
  assert.equal((await call('GET', 'sessions/' + session.id + '/diff')).files.length, 0);

  // Follow-ups reuse the same agent process and conversation.
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Second request' });
  view = await until(session.id, waiting);
  await decide(session.id, pending(view), 'allow');
  view = await until(session.id, idle);
  assert.equal(view.items.filter(item => item.type === 'user').length, 2);
  assert.match(readFileSync(join(session.cwd, 'SUTRA_DEMO.md'), 'utf8'), /Second request/);
});

test('full access mode never asks, and plan mode is passed through', async t => {
  const repo = tempRepo(t);
  const { call, until, start } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [session] = await start(project.id, 'No questions', { mode: 'full' });
  const view = await until(session.id, idle);
  assert.ok(!view.items.some(item => item.type === 'permission' && item.status === 'pending'));
  assert.ok(existsSync(join(session.cwd, 'SUTRA_DEMO.md')));
  await assert.rejects(start(project.id, 'x', { mode: 'root' }), /400/);
});

test('several agents on one task run in separate worktrees as one comparison', async t => {
  const repo = tempRepo(t);
  const { call, until } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  await call('PUT', 'settings', { customAgents: [{ label: 'Demo two', command: process.execPath, args: [join(import.meta.dirname, '..', 'examples', 'demo-agent.mjs'), 'acp'] }] });
  const second = (await call('GET', 'state')).providers.find(provider => provider.custom);
  assert.ok(second?.available);

  const { sessions } = await call('POST', 'sessions', { projectId: project.id, mode: 'full', isolate: false, prompt: 'Compare approaches',
    agents: [{ provider: 'demo' }, { provider: second.id }] });
  assert.equal(sessions.length, 2);
  assert.ok(sessions[0].groupId && sessions[0].groupId === sessions[1].groupId);
  assert.notEqual(sessions[0].cwd, sessions[1].cwd, 'a comparison always isolates, even when isolation was not asked for');
  for (const session of sessions) {
    await until(session.id, idle);
    assert.equal((await call('GET', 'sessions/' + session.id + '/diff')).files.length, 1);
  }
  // The first result merges; the second then conflicts on the same file and is refused without leaving a half-merged project.
  await call('POST', 'sessions/' + sessions[0].id + '/git', { action: 'merge' });
  writeFileSync(join(sessions[1].cwd, 'SUTRA_DEMO.md'), 'a different take\n');
  await assert.rejects(call('POST', 'sessions/' + sessions[1].id + '/git', { action: 'merge' }), /conflict/i);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('messages sent while the agent works are queued, and Stop ends the turn', async t => {
  const repo = tempRepo(t);
  const { call, until, start } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [session] = await start(project.id, 'Take it slow', { mode: 'full' });
  await until(session.id, view => view.session.status === 'running' && view.items.some(item => item.type === 'assistant'));

  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Queued follow-up' });
  let view = await call('GET', 'sessions/' + session.id);
  assert.equal(view.items.at(-1).queued, true, 'the follow-up waits its turn');

  // Stop ends the turn and cancels what was queued behind it, so nothing runs that the user did not see start.
  await call('POST', 'sessions/' + session.id + '/interrupt', {});
  view = await until(session.id, idle);
  const followUp = view.items.find(item => item.text === 'Queued follow-up');
  assert.equal(followUp.dropped, true);
  assert.ok(!view.items.some(item => item.type === 'tool' && (item.status === 'running' || item.status === 'pending')), 'no tool is left spinning');
  assert.ok(!existsSync(join(session.cwd, 'SUTRA_DEMO.md')), 'the stopped turn made no edit');
});

test('a queued message runs as soon as the current turn finishes', async t => {
  const repo = tempRepo(t);
  const { call, until, start, pending, decide } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [session] = await start(project.id, 'First');
  let view = await until(session.id, waiting);
  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Second' });
  await decide(session.id, pending(view), 'always');
  view = await until(session.id, v => idle(v) && v.items.filter(item => item.type === 'assistant').length >= 4);
  assert.equal(view.items.filter(item => item.type === 'permission').length, 1, '"always allow" covers the second turn');
  assert.match(readFileSync(join(session.cwd, 'SUTRA_DEMO.md'), 'utf8'), /First[^]*Second/);
});

test('an agent failure is shown as an error and the session can be retried', async t => {
  const repo = tempRepo(t);
  const { call, until, start } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [session] = await start(project.id, 'Please fail', { mode: 'full' });
  let view = await until(session.id, v => v.session.status === 'error');
  assert.ok(view.items.some(item => item.type === 'error'));
  assert.ok(view.session.lastError);

  await call('POST', 'sessions/' + session.id + '/messages', { text: 'Now work' });
  view = await until(session.id, idle);
  assert.match(texts(view), /scripted run/);
});

test('sessions survive a restart with their transcript, and can be renamed, archived and deleted', async t => {
  const repo = tempRepo(t);
  const first = await startApp(t);
  const project = await first.call('POST', 'projects', { path: repo });
  const [session] = await first.start(project.id, 'Remember me', { mode: 'full' });
  const before = await first.until(session.id, idle);
  await first.call('PATCH', 'sessions/' + session.id, { title: 'Renamed', archived: true });
  await first.app.close();

  const second = await startApp(t, { home: first.home });
  const state = await second.call('GET', 'state');
  const restored = state.sessions.find(entry => entry.id === session.id);
  assert.equal(restored.title, 'Renamed');
  assert.equal(restored.archived, true);
  assert.equal(restored.status, 'idle');
  const after = await second.call('GET', 'sessions/' + session.id);
  assert.deepEqual(after.items.map(item => item.id), before.items.map(item => item.id));

  // The conversation resumes in a fresh agent process.
  await second.call('POST', 'sessions/' + session.id + '/messages', { text: 'After restart' });
  const resumed = await second.until(session.id, v => idle(v) && v.items.filter(item => item.type === 'user').length === 2);
  assert.equal(new Set(resumed.items.map(item => item.id)).size, resumed.items.length, 'item ids stay unique across restarts');

  await second.call('DELETE', 'sessions/' + session.id);
  assert.ok(!existsSync(session.cwd));
  await assert.rejects(second.call('GET', 'sessions/' + session.id), /404/);
});

test('deleting a session that is still working stops its agent first, then removes the worktree', async t => {
  const repo = tempRepo(t);
  const { call, until, start } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const [session] = await start(project.id, 'slow and steady', { mode: 'full' });
  await until(session.id, view => view.session.status === 'running' && view.items.some(item => item.type === 'assistant'));
  assert.ok(existsSync(session.worktree.path));

  // The agent's process sits in the worktree. Windows will not remove a folder a live process is using.
  await call('DELETE', 'sessions/' + session.id);
  assert.ok(!existsSync(session.worktree.path), 'the worktree folder is gone when the request returns');
  assert.equal(git(repo, 'branch', '--list', session.worktree.branch), '');
  assert.doesNotMatch(git(repo, 'worktree', 'list'), /sutra\//);
  await assert.rejects(call('GET', 'sessions/' + session.id), /404/);
});

test('a folder that is not a Git repository still works, without worktrees', async t => {
  const dir = tempDir(t);
  const { call, until, start } = await startApp(t);
  const project = await call('POST', 'projects', { path: dir });
  assert.equal(project.git, false);
  await assert.rejects(start(project.id, 'Plain folder'), /409/, 'worktrees need Git, and the app says so');
  const [session] = await start(project.id, 'Plain folder', { mode: 'full', isolate: false });
  assert.equal(session.cwd, dir);
  assert.ok(!session.worktree);
  await until(session.id, idle);
  assert.equal((await call('GET', 'sessions/' + session.id + '/diff')).git, false);
  await assert.rejects(call('POST', 'projects', { path: join(dir, 'missing') }), /400/);
});

test('a project reached through a symlink, or a subfolder of a repository, still gets a working worktree', async t => {
  const repo = tempRepo(t);
  mkdirSync(join(repo, 'packages', 'app'), { recursive: true });
  writeFileSync(join(repo, 'packages', 'app', 'index.js'), '// app\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'app');
  const link = join(tempDir(t), 'link');
  try { symlinkSync(repo, link, 'junction'); } catch { return t.skip('this system cannot create a link'); }
  const { call, until, start } = await startApp(t);
  // Git reports the real folder, the project keeps the path as typed: the two must still line up.
  const linked = await call('POST', 'projects', { path: link });
  const [whole] = await start(linked.id, 'Through a link', { mode: 'full' });
  assert.equal(whole.cwd, whole.worktree.path);
  assert.equal((await until(whole.id, idle)).session.status, 'idle');
  const nested = await call('POST', 'projects', { path: join(link, 'packages', 'app') });
  const [part] = await start(nested.id, 'In a subfolder', { mode: 'full' });
  assert.equal(part.cwd, join(part.worktree.path, 'packages', 'app'));
  assert.equal((await until(part.id, idle)).session.status, 'idle');
});

test('the MCP manifest is edited through the API and never stores secret values', async t => {
  const { call, home } = await startApp(t);
  const demoServer = join(import.meta.dirname, '..', 'examples', 'demo-server.mjs');
  const saved = await call('PUT', 'mcp', { servers: [
    { name: 'demo', command: process.execPath, args: [demoServer, 'text'], envVars: ['SUTRA_TEST_TOKEN'], enabled: true },
    { name: 'off', command: 'node', args: [], envVars: [], enabled: false }
  ] });
  assert.deepEqual(saved.servers.map(server => server.name), ['demo', 'off']);
  const file = readFileSync(join(home, 'mcp.json'), 'utf8');
  assert.match(file, /SUTRA_TEST_TOKEN/);

  await assert.rejects(call('PUT', 'mcp', { servers: [{ name: 'bad name', command: 'node' }] }), /400/);
  await assert.rejects(call('PUT', 'mcp', { servers: [{ name: 'leak', command: 'node', env: { TOKEN: 'secret' } }] }), /400/);
  assert.equal(readFileSync(join(home, 'mcp.json'), 'utf8'), file, 'a rejected save changes nothing');

  // The variable is only named in the manifest; its value comes from the environment when a server starts.
  let probe = await call('POST', 'mcp/probe', {});
  assert.deepEqual(probe.reports.map(report => [report.server, report.ok]), [['demo', false]]);
  assert.match(probe.reports[0].error, /SUTRA_TEST_TOKEN/);
  process.env.SUTRA_TEST_TOKEN = 'secret-value';
  t.after(() => { delete process.env.SUTRA_TEST_TOKEN; });
  probe = await call('POST', 'mcp/probe', {});
  assert.equal(probe.reports[0].ok, true);
  const exported = await call('GET', 'mcp/export?client=claude');
  assert.match(exported.text, /"demo"/);
  assert.doesNotMatch(exported.text, /"off"/);
  assert.doesNotMatch(exported.text + readFileSync(join(home, 'mcp.json'), 'utf8'), /secret-value/);
});

test('settings are validated and agents can be turned off', async t => {
  const { call } = await startApp(t);
  let settings = await call('PUT', 'settings', { theme: 'neon', defaultMode: 'full', agents: { claude: { enabled: false }, 'Bad Id': { command: 'x' } } });
  assert.equal(settings.theme, 'system');
  assert.equal(settings.defaultMode, 'full');
  assert.ok(!('Bad Id' in settings.agents));
  const claude = (await call('GET', 'state')).providers.find(provider => provider.id === 'claude');
  assert.equal(claude.available, false);
  await assert.rejects(call('PUT', 'settings', { sutra: { baseUrl: 'file:///etc/passwd' } }), /400/);
  await assert.rejects(call('PUT', 'settings', { customAgents: [{ label: 'No command' }] }), /400/);
});

test('an Origin that is not a real address is refused, not a server error', async t => {
  const { app, cookie } = await startApp(t);
  const send = origin => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: app.port, path: '/api/state', headers: { cookie, origin } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject); req.end();
  });
  const foreign = await send('http://evil.example');
  for (const origin of ['null', 'not a url']) {
    const result = await send(origin);
    assert.equal(result.status, 403, origin);
    assert.equal(result.text, foreign.text, 'same message as any other foreign origin');
  }
  assert.equal((await send('http://127.0.0.1:' + app.port)).status, 200);
});
