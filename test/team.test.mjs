// Team runs (core/team.mjs, cli/team-mcp.mjs): a lead agent starts, watches and reads workers through MCP tools
// that only the lead gets. The lead here is test/team-agent.mjs, a scripted ACP agent that starts the real team MCP
// program as a process and calls its tools; workers are the offline demo agent. No network and no account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventForDevice } from '../core/remote.mjs';
import { leadSupport } from '../core/team.mjs';
import { cleanup, git, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

const { startServer } = await import('../core/server.mjs');
const agentFile = fileURLToPath(new URL('./team-agent.mjs', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One HTTP request with any headers, because fetch() will not let a test choose the Host.
function send(port, path, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: {
      host: '127.0.0.1:' + port, ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, headers: response.headers, json, text });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function until(check, what, ms = 20000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < ms) {
    last = await check();
    if (last) return last;
    await sleep(40);
  }
  assert.fail('Timed out waiting for ' + what);
}

// An app with a project, the scripted lead as a custom agent, and helpers to start a team and call its tools.
async function teamKit(t, options = {}) {
  const kit = await startApp(t, options);
  const repo = tempRepo(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  await kit.call('PUT', 'settings', { customAgents: [{ id: 'scripted', label: 'Scripted lead', command: process.execPath, args: [agentFile] }] });
  const dir = tempDir(t, 'sutra-team-');
  let count = 0;
  // Starts a team whose lead runs `steps`, and returns once the lead has written its report.
  const begin = async (steps, extra = {}) => {
    const out = join(dir, 'report-' + (++count) + '.json');
    const goal = 'Build the thing.\nSCRIPT:' + JSON.stringify({ out, steps });
    const created = await kit.call('POST', 'teams', { projectId: project.id, lead: { provider: 'scripted' }, goal, mode: 'full', agents: ['demo', 'scripted'], ...extra });
    await until(() => existsSync(out), 'the lead\'s report');
    const report = JSON.parse(readFileSync(out, 'utf8'));
    return { ...created, report, key: report.env?.AGENTSUTRA_TEAM_KEY, out };
  };
  const tool = (teamId, key, action, body = {}, headers = {}) => send(kit.app.port, '/api/team-mcp/' + teamId + '/' + action, { body, headers: { authorization: 'Bearer ' + key, ...headers } });
  const team = id => kit.call('GET', 'teams/' + id);
  const workerState = async (teamId, workerId) => (await team(teamId)).workers.find(worker => worker.id === workerId)?.state;
  return { ...kit, repo, project, dir, begin, tool, team, workerState };
}

test('a lead starts two workers through the MCP program, waits for them and reads their results', async t => {
  const kit = await teamKit(t);
  const { team, lead, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'First part', prompt: 'Write the first part.', agent: 'demo' }, as: 'a' },
    { tool: 'start_worker', args: { title: 'Second part', prompt: 'Write the second part.' }, as: 'b' },
    { until: ['$a', '$b'], states: ['finished'] },
    { tool: 'read_worker', args: { id: '$a' } },
    { tool: 'read_worker', args: { id: '$b' } },
    { tool: 'list_workers' }
  ]);
  assert.deepEqual(report.tools, ['start_worker', 'list_workers', 'read_worker', 'message_worker', 'wait', 'stop_worker']);
  assert.match(report.instructions, /cannot merge/);
  const [a, b, waited, readA, readB, list] = report.results;
  assert.ok(a.ok && b.ok, a.text + b.text);
  assert.deepEqual(waited.workers.map(worker => worker.state), ['finished', 'finished']);
  assert.equal(readA.value.state, 'finished');
  assert.match(readA.value.lastMessage, /scripted run/);
  assert.deepEqual(readA.value.changedFiles.map(file => file.path), ['SUTRA_DEMO.md']);
  assert.equal(readB.value.agent, 'scripted', 'with no agent named, a worker uses the lead\'s own agent');
  assert.equal(list.value.workers.length, 2);
  // Paths of this computer are not given to the lead.
  assert.doesNotMatch(JSON.stringify(report.results), new RegExp(kit.home.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
  const view = await kit.team(team.id);
  assert.equal(view.leadId, lead.id);
  assert.equal(view.workers.length, 2);
  const sessions = (await kit.call('GET', 'state')).sessions.filter(session => session.teamId === team.id);
  assert.equal(sessions.length, 3);
  const worker = sessions.find(session => session.workerId === a.value.id);
  assert.equal(worker.groupId, team.id);
  assert.equal(worker.worktree.base, sessions.find(session => session.id === lead.id).worktree.base, 'workers start from the lead\'s base commit');
  assert.equal(worker.mode, 'full');
});

test('after: a worker starts with its predecessors\' changes applied, and is not started when one does not apply', async t => {
  const kit = await teamKit(t);
  const { team, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Notes A', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { tool: 'start_worker', args: { title: 'Notes C', prompt: 'Add a line.', agent: 'demo' }, as: 'c' },
    { tool: 'start_worker', args: { title: 'After A', prompt: 'Add another line.', agent: 'demo', after: ['$a'] }, as: 'd' },
    { tool: 'start_worker', args: { title: 'After A and C', prompt: 'Add another line.', agent: 'demo', after: ['$a', '$c'] }, as: 'e' },
    { until: ['$a', '$c', '$d', '$e'], states: ['finished', 'failed'] },
    // Both predecessors have finished now, so this one is tried at once and the tool says what failed.
    { tool: 'start_worker', args: { title: 'Late', prompt: 'Add a line.', agent: 'demo', after: ['$a', '$c'] } }
  ]);
  const [a, c, d, e, done, late] = report.results;
  assert.equal(d.value.state, 'waiting_to_start');
  assert.deepEqual(d.value.after, [a.value.id]);
  const states = Object.fromEntries(done.workers.map(worker => [worker.id, worker]));
  assert.equal(states[a.value.id].state, 'finished');
  assert.equal(states[d.value.id].state, 'finished');
  assert.equal(states[e.value.id].state, 'failed');
  assert.match(states[e.value.id].note, new RegExp('changes of worker ' + c.value.id + ' \\(Notes C\\) did not apply'));
  assert.equal(late.ok, false);
  assert.match(late.text, new RegExp('worker ' + c.value.id));
  // D's folder holds A's line and its own: two lines from two sessions.
  const view = await kit.team(team.id);
  const dView = view.workers.find(worker => worker.id === d.value.id);
  const dMeta = (await kit.call('GET', 'sessions/' + dView.sessionId)).session;
  const notes = readFileSync(join(dMeta.worktree.path, 'SUTRA_DEMO.md'), 'utf8');
  assert.equal(notes.split('\n').filter(line => line.startsWith('- ')).length, 2);
  // The failed ones got no session and no folder.
  assert.equal(view.workers.find(worker => worker.id === e.value.id).sessionId, undefined);
  assert.equal(view.workers.length, 5);
});

test('every limit holds: agents, workers at a time, workers in total, fields the lead may not set', async t => {
  const kit = await teamKit(t);
  const { team, key, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Slow', prompt: 'Take it slow.', agent: 'demo' }, as: 'slow' },
    { tool: 'start_worker', args: { title: 'Second', prompt: 'Anything.', agent: 'demo' } },
    { tool: 'start_worker', args: { title: 'Codex', prompt: 'Anything.', agent: 'codex' } },
    { tool: 'start_worker', args: { title: 'Other', prompt: 'Anything.', agent: 'sutra' } },
    { tool: 'start_worker', args: { title: 'Mode', prompt: 'Anything.', agent: 'demo', mode: 'full' } },
    { tool: 'start_worker', args: { title: 'Command', prompt: 'Anything.', agent: 'demo', command: 'rm', cwd: '/' } },
    { tool: 'start_worker', args: { title: 'Unknown after', prompt: 'Anything.', agent: 'demo', after: ['w_000000000000'] } },
    { tool: 'message_worker', args: { id: '$slow', text: 'Hurry.' } },
    { tool: 'stop_worker', args: { id: '$slow' } },
    { until: ['$slow'], states: ['stopped'] },
    { tool: 'message_worker', args: { id: '$slow', text: 'Carry on, quickly.' } },
    { until: ['$slow'], states: ['finished'] },
    { tool: 'start_worker', args: { title: 'Third', prompt: 'Anything.', agent: 'demo' } },
    { tool: 'start_worker', args: { title: 'Fourth', prompt: 'Anything.', agent: 'demo' } }
  ], { concurrent: 1, total: 2, agents: ['demo'] });
  const [slow, second, codex, other, mode, command, unknown, busy, stopped, , resumed, , third, fourth] = report.results;
  assert.ok(slow.ok, slow.text);
  assert.match(second.text, /most the person allows at a time is 1/);
  assert.match(codex.text, /did not allow codex/);
  assert.match(other.text, /did not allow sutra/);
  assert.match(mode.text, /takes title, prompt, agent, after, not mode/);
  assert.match(command.text, /not command, cwd/);
  assert.match(unknown.text, /no worker w_000000000000/);
  assert.match(busy.text, /busy/);
  assert.ok(stopped.ok, stopped.text);
  assert.ok(resumed.ok, resumed.text);
  assert.ok(third.ok, third.text);
  assert.match(fourth.text, /started 2 workers, the most the person allows in total/);
  for (const refused of [second, codex, other, mode, command, unknown, busy, fourth]) assert.equal(refused.ok, false);
  // The total is counted on the server: a direct call does no better.
  const direct = await kit.tool(team.id, key, 'start_worker', { title: 'Direct', prompt: 'x', agent: 'demo' });
  assert.equal(direct.status, 409);
  assert.equal((await kit.team(team.id)).workers.length, 2);
  // The workers' mode is the person's choice for the team, which the lead's request cannot change.
  const metas = (await kit.call('GET', 'state')).sessions.filter(session => session.teamRole === 'worker');
  assert.ok(metas.every(session => session.mode === 'full' && session.provider === 'demo'));

  // What the person may choose is checked too.
  const base = { projectId: kit.project.id, lead: { provider: 'scripted' }, goal: 'x', mode: 'ask' };
  await assert.rejects(kit.call('POST', 'teams', { ...base, concurrent: 9 }), /400.*from 1 to 8/);
  await assert.rejects(kit.call('POST', 'teams', { ...base, total: 25 }), /400.*from 1 to 24/);
  await assert.rejects(kit.call('POST', 'teams', { ...base, workerMode: 'full' }), /400.*more permissive/);
  await assert.rejects(kit.call('POST', 'teams', { ...base, agents: ['nobody'] }), /409/);
});

test('a worker gets no team tools, and the lead\'s MCP program has the capability but not the launch token', async t => {
  const kit = await teamKit(t);
  const workerOut = join(kit.dir, 'worker.json');
  const { team, key, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Scripted worker', prompt: 'SCRIPT:' + JSON.stringify({ out: workerOut, steps: [] }), agent: 'scripted' } }
  ]);
  await until(() => existsSync(workerOut), 'the worker\'s report');
  const worker = JSON.parse(readFileSync(workerOut, 'utf8'));
  assert.ok(!worker.mcp.includes('agentsutra_team'), 'depth is one: ' + worker.mcp.join());
  assert.ok(report.mcp.includes('agentsutra_team'));
  assert.ok(key && key.length >= 40);
  assert.equal(report.env.AGENTSUTRA_TEAM_ID, team.id);
  assert.match(report.env.AGENTSUTRA_TEAM_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  for (const [name, value] of Object.entries(report.env)) assert.ok(!String(value).includes(kit.app.token), name + ' holds the launch token');
  // Nothing about the capability is written down.
  const files = [join(kit.home, 'state.json'), ...(await kit.call('GET', 'state')).sessions.flatMap(session => [join(kit.home, 'sessions', session.id, 'meta.json'), join(kit.home, 'sessions', session.id, 'items.jsonl')])];
  kit.app.store.flush();
  for (const file of files) if (existsSync(file)) assert.ok(!readFileSync(file, 'utf8').includes(key), file + ' holds the capability');
  const exported = await kit.raw('GET', '/api/sessions/' + team.leadId + '/export');
  assert.ok(!(await exported.text()).includes(key));
});

test('the capability opens no ordinary route, and the team routes accept nothing but the capability', async t => {
  const kit = await teamKit(t);
  const { team, key } = await kit.begin([]);
  const port = kit.app.port;
  const lead = team.leadId;
  const routes = [['GET', '/api/state'], ['GET', '/api/sessions/' + lead], ['POST', '/api/sessions', {}], ['PUT', '/api/settings', { shareMcp: false }],
    ['POST', '/api/sessions/' + lead + '/messages', { text: 'hi' }], ['POST', '/api/sessions/' + lead + '/git', { action: 'merge' }],
    ['POST', '/api/sessions/' + lead + '/permissions/p_x', { decision: 'allow' }], ['PATCH', '/api/projects/' + kit.project.id, { check: null }],
    ['POST', '/api/sessions/' + lead + '/commands', { line: 'ls' }], ['GET', '/api/teams'], ['POST', '/api/teams/' + team.id + '/stop', {}],
    ['GET', '/api/mcp'], ['POST', '/api/automations', {}], ['GET', '/api/events']];
  for (const [method, path, body] of routes) {
    for (const headers of [{ authorization: 'Bearer ' + key }, { cookie: 'agentsutra_session=' + key }]) {
      const response = await send(port, path, { method, body, headers });
      assert.equal(response.status, 401, method + ' ' + path + ' ' + JSON.stringify(headers).slice(0, 20) + ' → ' + response.status);
    }
  }
  // The launch cookie does not open the team routes, nor does a wrong key, another Host, an Origin or a GET.
  assert.equal((await send(port, '/api/team-mcp/' + team.id + '/list_workers', { body: {}, headers: { cookie: kit.cookie } })).status, 401);
  assert.equal((await kit.tool(team.id, key.slice(0, -1) + 'x', 'list_workers')).status, 401);
  assert.equal((await kit.tool(team.id, key, 'list_workers', {}, { host: 'evil.example:' + port })).status, 403);
  assert.equal((await kit.tool(team.id, key, 'list_workers', {}, { origin: 'http://127.0.0.1:' + port })).status, 403);
  assert.equal((await send(port, '/api/team-mcp/' + team.id + '/list_workers', { method: 'GET', headers: { authorization: 'Bearer ' + key } })).status, 405);
  assert.equal((await kit.tool(team.id, key, 'answer_permission', { id: 'p_x' })).status, 404);
  assert.equal((await kit.tool(team.id, key, 'list_workers')).status, 200);
});

test('one team\'s capability cannot reach another team or a plain session', async t => {
  const kit = await teamKit(t);
  const first = await kit.begin([{ tool: 'start_worker', args: { title: 'Mine', prompt: 'x', agent: 'demo' }, as: 'a' }]);
  const second = await kit.begin([{ tool: 'start_worker', args: { title: 'Theirs', prompt: 'x', agent: 'demo' } }]);
  const [plain] = await kit.start(kit.project.id, 'hello');
  const theirs = second.report.results[0].value.id;
  assert.equal((await kit.tool(second.team.id, first.key, 'list_workers')).status, 401);
  for (const id of [theirs, plain.id, second.team.leadId, first.team.leadId]) {
    const response = await kit.tool(first.team.id, first.key, 'read_worker', { id });
    assert.equal(response.status, 404, id);
    assert.equal((await kit.tool(first.team.id, first.key, 'message_worker', { id, text: 'x' })).status, 404);
    assert.equal((await kit.tool(first.team.id, first.key, 'stop_worker', { id })).status, 404);
  }
  assert.equal((await kit.tool(first.team.id, first.key, 'wait', { ids: [theirs], seconds: 1 })).status, 404);
  assert.equal((await kit.tool(first.team.id, first.key, 'start_worker', { title: 'x', prompt: 'x', agent: 'demo', after: [theirs] })).status, 404);
});

test('a paired device reaches neither the team routes nor the team tools, nor does the tunnel', async t => {
  const PUBLIC = 'sutra.example.ts.net';
  const kit = await teamKit(t, { remote: { publicHost: PUBLIC } });
  const { team, key } = await kit.begin([]);
  const code = (await kit.call('POST', 'devices/pairing', {})).code;
  const claimed = await send(kit.app.tunnelPort, '/pair/claim', { body: { code, name: 'Phone' }, headers: { host: PUBLIC, origin: 'https://' + PUBLIC } });
  assert.equal(claimed.status, 200, claimed.text);
  const device = 'agentsutra_device=' + /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])[1];
  const asDevice = (method, path, extra = {}) => send(kit.app.tunnelPort, path, { method, ...extra, headers: { host: PUBLIC, origin: 'https://' + PUBLIC, cookie: device, ...extra.headers } });
  assert.equal((await asDevice('GET', '/api/state')).status, 200, 'the device is paired');
  for (const [method, path, body] of [['GET', '/api/teams'], ['GET', '/api/teams/' + team.id], ['POST', '/api/teams', {}], ['POST', '/api/teams/' + team.id + '/stop', {}]]) {
    const response = await asDevice(method, path, { body });
    assert.equal(response.status, 403, method + ' ' + path);
  }
  const tools = await asDevice('POST', '/api/team-mcp/' + team.id + '/list_workers', { body: {}, headers: { authorization: 'Bearer ' + key } });
  assert.equal(tools.status, 403);
  assert.equal(eventForDevice({ type: 'team' }), null, 'a device\'s event stream does not carry team events');
  // Through the tunnel's port, with the capability: refused whatever Host it claims.
  for (const host of [PUBLIC, '127.0.0.1:' + kit.app.port]) {
    const response = await send(kit.app.tunnelPort, '/api/team-mcp/' + team.id + '/list_workers', { body: {}, headers: { host, authorization: 'Bearer ' + key } });
    assert.ok([401, 403].includes(response.status), host + ' → ' + response.status);
  }
  // The owner's own loopback port still works.
  assert.equal((await kit.tool(team.id, key, 'list_workers')).status, 200);
});

test('stopping the team or deleting the lead ends the capability at once, and waiting workers never start', async t => {
  const kit = await teamKit(t);
  const one = await kit.begin([
    { tool: 'start_worker', args: { title: 'Slow', prompt: 'Take it slow.', agent: 'demo' }, as: 'slow' },
    { tool: 'start_worker', args: { title: 'Next', prompt: 'Then this.', agent: 'demo', after: ['$slow'] }, as: 'next' }
  ]);
  const [slow, next] = one.report.results;
  assert.equal(next.value.state, 'waiting_to_start');
  // A wait that is under way when the team stops returns.
  const waiting = kit.tool(one.team.id, one.key, 'wait', { seconds: 30 });
  await sleep(100);
  const stopped = await kit.call('POST', 'teams/' + one.team.id + '/stop', {});
  assert.equal(stopped.status, 'stopped');
  assert.equal((await waiting).json.teamStopped, true);
  assert.equal((await kit.tool(one.team.id, one.key, 'list_workers')).status, 401);
  await until(async () => (await kit.workerState(one.team.id, slow.value.id)) === 'stopped', 'the slow worker to stop');
  const view = await kit.team(one.team.id);
  assert.equal(view.workers.find(worker => worker.id === next.value.id).state, 'stopped');
  assert.equal(view.workers.find(worker => worker.id === next.value.id).sessionId, undefined, 'the waiting worker was never started');
  // A stopped team gives its lead no tools the next time it starts.
  assert.equal(kit.app.hub.sessions().filter(session => session.teamId === one.team.id).length, 2);

  const two = await kit.begin([]);
  assert.equal((await kit.tool(two.team.id, two.key, 'list_workers')).status, 200);
  await kit.until(two.team.leadId, idle);
  await kit.call('DELETE', 'sessions/' + two.team.leadId);
  assert.equal((await kit.tool(two.team.id, two.key, 'list_workers')).status, 401);
});

test('after a restart a running team is shown as stopped, its workers keep their work, and its capability is gone', async t => {
  const home = tempDir(t, 'sutra-home-');
  const kit = await teamKit(t, { home });
  const { team, key, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Work', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] }
  ]);
  const worker = (await kit.team(team.id)).workers[0];
  assert.equal(worker.state, 'finished');
  const meta = (await kit.call('GET', 'sessions/' + worker.sessionId)).session;
  await kit.app.close();
  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  const cookie = 'agentsutra_session=' + again.token;
  const view = (await send(again.port, '/api/teams/' + team.id, { method: 'GET', headers: { cookie } })).json;
  assert.equal(view.status, 'stopped');
  assert.match(view.note, /restarted/);
  assert.equal(view.workers[0].state, 'finished');
  assert.ok(existsSync(join(meta.worktree.path, 'SUTRA_DEMO.md')), 'the worker kept its work');
  assert.equal((await send(again.port, '/api/team-mcp/' + team.id + '/list_workers', { body: {}, headers: { authorization: 'Bearer ' + key } })).status, 401);
  assert.ok(report.results.length);
});

test('the run merges, publishes and picks nothing, and the spending limits apply to workers', async t => {
  const kit = await teamKit(t);
  const head = git(kit.repo, 'rev-parse', 'HEAD');
  const { team, key } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Work', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] }
  ]);
  assert.equal(git(kit.repo, 'rev-parse', 'HEAD'), head, 'the project branch did not move');
  assert.equal(git(kit.repo, 'status', '--porcelain'), '');
  assert.equal(git(kit.repo, 'remote'), '');
  const sessions = kit.app.hub.sessions().filter(session => session.teamId === team.id);
  assert.ok(sessions.every(session => !session.worktree.merged && !session.picked && !session.published));
  // Workers count toward usage like any session, so a reached limit stops the lead from starting or messaging one.
  await kit.call('PUT', 'settings', { limits: { dailyUsd: 1 } });
  sessions.find(session => session.teamRole === 'worker').usage.costUsd = 1.5;
  const refused = await kit.tool(team.id, key, 'start_worker', { title: 'More', prompt: 'x', agent: 'demo' });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /daily spending limit is reached/);
  const worker = (await kit.team(team.id)).workers[0];
  assert.match((await kit.tool(team.id, key, 'message_worker', { id: worker.id, text: 'x' })).json.error, /spending limit/);
});

test('Claude Code and Codex as lead get the team server the way shared MCP servers get there, with the key kept off the command line', async t => {
  const kit = await startApp(t);
  const fake = fileURLToPath(new URL('./fake-agent-cli.mjs', import.meta.url));
  const logs = { claude: join(tempDir(t), 'claude.log'), codex: join(tempDir(t), 'codex.log') };
  await kit.call('PUT', 'settings', { agents: { claude: { command: process.execPath, args: [fake, 'claude', logs.claude] }, codex: { command: process.execPath, args: [fake, 'codex', logs.codex], appServer: true } } });
  const project = await kit.call('POST', 'projects', { path: tempRepo(t) });
  const entries = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  for (const agent of ['claude', 'codex']) {
    const { team } = await kit.call('POST', 'teams', { projectId: project.id, lead: { provider: agent }, goal: 'Plan the work.', mode: 'ask' });
    const start = await until(() => entries(logs[agent]).find(entry => entry.event === 'start'), agent + ' to start');
    const argv = start.argv.join('\n');
    assert.ok(!argv.includes(start.env.AGENTSUTRA_TEAM_KEY), 'the key is not on the command line');
    assert.equal(start.env.AGENTSUTRA_TEAM_ID, team.id);
    assert.ok(start.env.AGENTSUTRA_TEAM_KEY.length >= 40, 'the key is in the agent\'s environment, for the server it starts');
    if (agent === 'claude') {
      const config = JSON.parse(start.argv[start.argv.indexOf('--mcp-config') + 1]);
      assert.deepEqual(config.mcpServers.agentsutra_team.args.slice(-1), ['team-mcp']);
      assert.equal(config.mcpServers.agentsutra_team.env, undefined);
    } else {
      assert.ok(start.argv.includes('mcp_servers.agentsutra_team.env_vars=["AGENTSUTRA_TEAM_URL","AGENTSUTRA_TEAM_ID","AGENTSUTRA_TEAM_KEY"]'), argv);
      assert.ok(start.argv.includes('mcp_servers.agentsutra_team.tool_timeout_sec=130'));
    }
    await kit.call('POST', 'teams/' + team.id + '/stop', {});
  }
});

test('which agents can lead: those whose driver passes MCP servers on', async t => {
  assert.equal(leadSupport({ kind: 'claude', available: true }).ok, true);
  assert.equal(leadSupport({ kind: 'sutra', available: true }).ok, true);
  assert.match(leadSupport({ kind: 'acp', available: true }).note, /only if the agent starts/);
  assert.match(leadSupport({ kind: 'other', available: true }).reason, /cannot give this agent MCP servers/);
  assert.equal(leadSupport({ kind: 'codex', available: false, reason: 'Not found on PATH.' }).ok, false);
  const kit = await startApp(t);
  const { leads } = await kit.call('GET', 'teams');
  assert.equal(leads.find(lead => lead.id === 'demo').ok, true);
  const project = await kit.call('POST', 'projects', { path: tempDir(t) });
  await assert.rejects(kit.call('POST', 'teams', { projectId: project.id, lead: { provider: 'demo' }, goal: 'x', mode: 'ask' }), /409.*Git repository/);
});
