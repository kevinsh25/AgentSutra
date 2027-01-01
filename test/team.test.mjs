// Team runs (core/team.mjs, cli/team-mcp.mjs): a lead agent starts, watches and reads workers through MCP tools
// that only the lead gets. The lead here is test/team-agent.mjs, a scripted ACP agent that starts the real team MCP
// program as a process and calls its tools; workers are the offline demo agent. No network and no account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventForDevice } from '../core/remote.mjs';
import { leadSupport } from '../core/team.mjs';
import { buildActions } from '../web/palette-logic.mjs';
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
  // Starts a team whose lead runs `steps`, and returns once the lead has written its report. The lead then keeps
  // its turn open (the team tools work only while the lead is in a turn) until `release()` or the app closes.
  // With `hold: false` the lead ends its turn after the last step, like an agent that has finished.
  const begin = async (steps, extra = {}, { hold = true, say } = {}) => {
    const out = join(dir, 'report-' + (++count) + '.json');
    const goal = 'Build the thing.\nSCRIPT:' + JSON.stringify({ out, say, steps: hold ? [...steps, { hold: true }] : steps });
    const created = await kit.call('POST', 'teams', { projectId: project.id, lead: { provider: 'scripted' }, goal, mode: 'full', agents: ['demo', 'scripted'], ...extra });
    await until(() => existsSync(out), 'the lead\'s report');
    const report = JSON.parse(readFileSync(out, 'utf8'));
    return { ...created, report, key: report.env?.AGENTSUTRA_TEAM_KEY, out, release: () => writeFileSync(out + '.release', '') };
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
    { tool: 'start_worker', args: { title: 'Late', prompt: 'Add a line.', agent: 'demo', after: ['$a', '$c'] } },
    // A worker that waits for one that failed would never start, so it is refused.
    { tool: 'start_worker', args: { title: 'After the failed one', prompt: 'Add a line.', agent: 'demo', after: ['$e'] } }
  ]);
  const [a, c, d, e, done, late, afterFailed] = report.results;
  assert.equal(afterFailed.ok, false);
  assert.match(afterFailed.text, new RegExp('Worker ' + e.value.id + ' ended as failed'));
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

// ---- findings from the review --------------------------------------------------------------------------
// A request to the team routes made straight on the team module, so one guard can be changed at a time.
function viaServe(kit, { team, key, action = 'list_workers', owner = true, remoteAddress = '127.0.0.1', host, contentType = 'application/json', path, body = {} }) {
  const port = kit.app.port;
  const request = { method: 'POST', socket: { remoteAddress }, headers: { host: host ?? '127.0.0.1:' + port, 'content-type': contentType, authorization: 'Bearer ' + key } };
  const response = { destroyed: false, on() {}, writeHead(status) { this.status = status; }, end(text) { this.text = text; } };
  const url = new URL('http://localhost' + (path ?? '/api/team-mcp/' + team + '/' + action));
  return kit.app.teams.serve(request, response, url, { owner, port, readBody: async () => body }).then(() => response.status, error => error.status);
}

test('stopping a worker that has finished does nothing, and a stop does not outlast the worker\'s next turn', async t => {
  const kit = await teamKit(t);
  const { team, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Done', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] },
    { tool: 'stop_worker', args: { id: '$a' } },
    { tool: 'list_workers' },
    // Not refused, as it would be if the worker counted as stopped.
    { tool: 'start_worker', args: { title: 'After done', prompt: 'Add a line.', agent: 'demo', after: ['$a'] } },
    { tool: 'start_worker', args: { title: 'Slow', prompt: 'Take it slow.', agent: 'demo' }, as: 'slow' }
  ]);
  const [a, , stopped, list, after, slow] = report.results;
  assert.ok(stopped.ok, stopped.text);
  assert.equal(stopped.value.state, 'finished');
  assert.match(stopped.value.note, /nothing to stop/);
  assert.equal(list.value.workers.find(worker => worker.id === a.value.id).state, 'finished');
  assert.ok(after.ok, after.text);

  // The person stops a worker that is working, then writes to its session: when it finishes that turn it is finished.
  await kit.call('POST', 'teams/' + team.id + '/workers/' + slow.value.id + '/stop', {});
  await until(async () => (await kit.workerState(team.id, slow.value.id)) === 'stopped', 'the slow worker to stop');
  const sessionId = (await kit.team(team.id)).workers.find(worker => worker.id === slow.value.id).sessionId;
  await kit.call('POST', 'sessions/' + sessionId + '/messages', { text: 'Carry on, quickly.' });
  await until(async () => (await kit.workerState(team.id, slow.value.id)) === 'finished', 'the worker to be finished again');
  assert.equal((await kit.tool(team.id, report.env.AGENTSUTRA_TEAM_KEY, 'list_workers')).json.workers.find(worker => worker.id === slow.value.id).state, 'finished');
  // The person stopping one that already finished changes nothing either.
  await kit.call('POST', 'teams/' + team.id + '/workers/' + a.value.id + '/stop', {});
  assert.equal(await kit.workerState(team.id, a.value.id), 'finished');
});

test('a team is not a comparison: no pick on the lead, and a hand-off from a team session is an ordinary session', async t => {
  const kit = await teamKit(t);
  const { team, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Part', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] }
  ]);
  const worker = (await kit.team(team.id)).workers[0];
  const refused = await kit.raw('POST', '/api/sessions/' + team.leadId + '/pick', { picked: true });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /lead of a team is not a result to pick/);
  assert.ok(!kit.app.hub.sessions().find(session => session.id === team.leadId).picked);
  assert.equal((await kit.call('POST', 'sessions/' + worker.sessionId + '/pick', { picked: true })).picked, true, 'a worker can be picked');

  const handed = (await kit.call('POST', 'sessions/' + worker.sessionId + '/handoff', { provider: 'demo' })).session;
  assert.equal(handed.groupId, undefined, 'the copy does not join the team\'s group');
  assert.equal(handed.teamId, undefined);
  assert.equal(handed.parentId, worker.sessionId);
  assert.equal((await kit.team(team.id)).workers.length, 1, 'and it is not shown on the team page');
  assert.equal(kit.app.hub.sessions().find(session => session.id === worker.sessionId).groupId, team.id, 'the worker stays in the team');
  assert.ok(report.results.length);

  // The places in the page that treat a group as a comparison send a team to its own page.
  const palette = buildActions({ session: kit.app.hub.sessions().find(session => session.id === worker.sessionId) });
  assert.ok(palette.some(action => action.id === 'session:team' && action.run.path === 't/' + team.id));
  assert.ok(!palette.some(action => action.id === 'session:compare'));
  const web = file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8');
  assert.match(web('views/session.mjs'), /session\.teamId \? [\s\S]{0,80}'#\/t\/' \+ session\.teamId/);
  assert.match(web('views/compare.mjs'), /id\.startsWith\('t_'\)[\s\S]*go\(device \? 'home' : 't\/' \+ id\)/);
  assert.match(web('views/dashboard.mjs'), /entry\.group\.startsWith\('t_'\)/);
  assert.match(web('views/candidate.mjs'), /teamRole === 'lead'\) return null/);
});

test('the team capability is removed from the transcript, the export, search and the event stream', async t => {
  const kit = await teamKit(t);
  const events = [];
  kit.app.hub.subscribe(event => events.push(JSON.stringify(event)));
  const { team, key, release } = await kit.begin([{ leak: true }]);
  const lead = team.leadId;
  await until(() => kit.app.hub.session(lead).items.some(item => item.type === 'tool' && item.status === 'ok'), 'the leaking tool call to finish');
  // The tool result and the following text are separate messages on the ACP pipe.
  await until(() => kit.app.hub.session(lead).items.some(item => item.type === 'assistant' && item.text.includes('LEAKTEXT')), 'the assistant text to arrive');
  release();
  await kit.until(lead, idle);   // the reply is written down when the turn ends
  kit.app.store.flush();
  const stored = readFileSync(join(kit.home, 'sessions', lead, 'items.jsonl'), 'utf8');
  assert.match(stored, /LEAKMARK/, 'the text around it is kept');
  assert.match(stored, /LEAKTEXT/);
  assert.ok(!stored.includes(key), 'the stored items hold the capability');
  assert.ok(!JSON.stringify(kit.app.hub.session(lead).items).includes(key), 'the items in memory hold the capability');
  const exported = await (await kit.raw('GET', '/api/sessions/' + lead + '/export?output=1')).text();
  assert.match(exported, /LEAKMARK/);
  assert.ok(!exported.includes(key));
  const found = await kit.call('GET', 'search?q=LEAKTEXT');
  assert.ok(JSON.stringify(found).includes(lead), 'search finds the session');
  assert.ok(!JSON.stringify(found).includes(key));
  assert.equal(JSON.stringify(await kit.call('GET', 'search?q=' + encodeURIComponent(key.slice(0, 30)))).includes(key), false);
  assert.ok(events.some(text => text.includes('LEAKMARK')), 'the stream carried the item');
  assert.ok(!events.some(text => text.includes(key)), 'the event stream carries the capability');
  // The same place that hides saved keys hides it: a command's output too.
  const { savedKeys } = await import('../core/export.mjs');
  assert.ok(savedKeys(kit.app.store).includes(key));
  const { hideKeys } = await import('../core/checks.mjs');
  assert.ok(!hideKeys(kit.app.store, 'out ' + key + ' end').includes(key));
  // Once the team has ended the capability is no longer one of the hidden values.
  await kit.call('POST', 'teams/' + team.id + '/stop', {});
  assert.ok(!savedKeys(kit.app.store).includes(key));
});

test('the team tools are closed while the lead is not in a turn, and open again in its next turn', async t => {
  const kit = await teamKit(t, { teamOptions: { settleMs: 60000 } });
  const { team, key, out } = await kit.begin([{ tool: 'list_workers' }], {}, { hold: false });
  await kit.until(team.leadId, idle);
  const closed = await kit.tool(team.id, key, 'list_workers');
  assert.equal(closed.status, 409);
  assert.match(closed.json.error, /not working on a turn/);
  assert.equal((await kit.tool(team.id, key, 'start_worker', { title: 'x', prompt: 'x', agent: 'demo' })).status, 409);
  assert.equal((await kit.team(team.id)).workers.length, 0);
  // The lead's agent process, and the MCP program it starts, are still there for the next turn.
  const out2 = out + '.again.json';
  await kit.call('POST', 'sessions/' + team.leadId + '/messages', { text: 'SCRIPT:' + JSON.stringify({ out: out2, steps: [{ tool: 'start_worker', args: { title: 'Again', prompt: 'Add a line.', agent: 'demo' } }, { hold: true }] }) });
  await until(() => existsSync(out2), 'the second report');
  const again = JSON.parse(readFileSync(out2, 'utf8'));
  assert.ok(again.results[0].ok, again.results[0].text);
  assert.equal((await kit.tool(team.id, key, 'list_workers')).status, 200);
  writeFileSync(out2 + '.release', '');
});

test('a wait cut short by the lead is answered when the lead turn ends, and wait is capped by the app', async t => {
  const kit = await teamKit(t, { teamOptions: { waitSeconds: 1 } });
  const { team, key, release } = await kit.begin([]);
  const started = Date.now();
  const waited = await kit.tool(team.id, key, 'wait', { seconds: 50 });
  assert.equal(waited.status, 200);
  assert.equal(waited.json.changed, false);
  assert.ok(Date.now() - started < 10000, 'the cap of one second held, not the 50 asked for: ' + (Date.now() - started) + ' ms');
  // A wait is returned, not left open, when the lead stops being in a turn.
  const open = kit.tool(team.id, key, 'wait', { seconds: 1 });
  release();
  assert.equal((await open).status, 200);
});

test('limits on what the lead can make workers do: messages, spending, and the end of the team', async t => {
  const kit = await teamKit(t, { teamOptions: { settleMs: 300 } });
  // Ranges and defaults.
  const base = { projectId: kit.project.id, lead: { provider: 'scripted' }, goal: 'x', mode: 'ask' };
  await assert.rejects(kit.call('POST', 'teams', { ...base, messages: 201 }), /400.*from 1 to 200/);
  await assert.rejects(kit.call('POST', 'teams', { ...base, messages: 0 }), /400/);
  await assert.rejects(kit.call('POST', 'teams', { ...base, budgetUsd: 'lots' }), /400.*US dollars/);
  await assert.rejects(kit.call('POST', 'teams', { ...base, budgetUsd: -1 }), /400/);

  // (a) at most N messages from the lead to workers, counted by the app.
  const one = await kit.begin([
    { tool: 'start_worker', args: { title: 'Work', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] },
    { tool: 'message_worker', args: { id: '$a', text: 'One.' } },
    { until: ['$a'], states: ['finished'] },
    { tool: 'message_worker', args: { id: '$a', text: 'Two.' } },
    { until: ['$a'], states: ['finished'] },
    { tool: 'message_worker', args: { id: '$a', text: 'Three.' } }
  ], { total: 2, messages: 2 });
  const results = one.report.results;
  assert.ok(results[2].ok && results[4].ok);
  assert.equal(results[6].ok, false);
  assert.match(results[6].text, /sent 2 messages.*the limit is reached/i);
  assert.equal((await kit.team(one.team.id)).limits.messages, 2);
  assert.equal((await kit.team(one.team.id)).messages, 2);
  const direct = await kit.tool(one.team.id, one.key, 'message_worker', { id: results[0].value.id, text: 'Four.' });
  assert.equal(direct.status, 409);
  assert.equal((await kit.call('GET', 'teams/' + one.team.id)).limits.budgetUsd, null, 'no spending cap unless asked for');
  const dflt = await kit.begin([], { total: 5 });
  assert.equal((await kit.team(dflt.team.id)).limits.messages, 15, 'by default three times the workers in total');

  // (b) a spending cap on the team's reported cost, checked before starting and before messaging.
  const two = await kit.begin([{ tool: 'start_worker', args: { title: 'Work', prompt: 'Add a line.', agent: 'demo' }, as: 'a' }, { until: ['$a'], states: ['finished'] }], { budgetUsd: 1 });
  const early = await kit.tool(two.team.id, two.key, 'start_worker', { title: 'More', prompt: 'x', agent: 'demo' });
  assert.equal(early.status, 200, 'below the cap the lead can go on: ' + early.text);
  kit.app.hub.sessions().find(session => session.id === two.team.leadId).usage.costUsd = 0.6;
  kit.app.hub.sessions().find(session => session.teamRole === 'worker' && session.teamId === two.team.id).usage.costUsd = 0.6;
  const startRefused = await kit.tool(two.team.id, two.key, 'start_worker', { title: 'Over', prompt: 'x', agent: 'demo' });
  assert.equal(startRefused.status, 409);
  assert.match(startRefused.json.error, /spending cap is reached \(\$1\.20 of \$1\.00 reported\)/);
  const finished = (await kit.team(two.team.id)).workers.find(worker => worker.state === 'finished');
  assert.match((await kit.tool(two.team.id, two.key, 'message_worker', { id: finished.id, text: 'x' })).json.error, /spending cap/);
  assert.equal((await kit.team(two.team.id)).spentUsd, 1.2);

  // (c) the team ends when the lead is idle and no worker is left running, and the tools are then gone for good.
  const three = await kit.begin([{ tool: 'start_worker', args: { title: 'Slow', prompt: 'Take it slow.', agent: 'demo' }, as: 'slow' }], {}, { hold: false });
  await kit.until(three.team.leadId, idle);
  await sleep(900);   // three times the settle time, with a worker still working
  assert.equal((await kit.team(three.team.id)).status, 'running', 'a working worker keeps the team running');
  const slow = (await kit.team(three.team.id)).workers[0];
  await kit.call('POST', 'teams/' + three.team.id + '/workers/' + slow.id + '/stop', {});
  await until(async () => (await kit.team(three.team.id)).status === 'finished', 'the team to end');
  const ended = await kit.team(three.team.id);
  assert.match(ended.note, /team ended/);
  assert.equal(kit.app.teams.hasKey(three.team.id), false);
  const gone = await kit.tool(three.team.id, three.key, 'list_workers');
  assert.equal(gone.status, 401);
  assert.match(gone.json.error, /tools are gone/);
  // Writing to the lead afterwards does not bring the team back: a new team is a new team.
  await kit.call('POST', 'sessions/' + three.team.leadId + '/messages', { text: 'Anything more?' });
  await kit.until(three.team.leadId, idle);
  await sleep(500);
  assert.equal((await kit.team(three.team.id)).status, 'finished');
  assert.equal(kit.app.teams.hasKey(three.team.id), false);

  // The person closing the lead ends it too, without stopping the workers.
  // In an app with a long settle time, so that a slow machine cannot end the team by the rule above before the lead is closed.
  const calm = await teamKit(t, { teamOptions: { settleMs: 60000 } });
  const four = await calm.begin([], {}, { hold: false });
  await calm.until(four.team.leadId, idle);
  await calm.call('POST', 'sessions/' + four.team.leadId + '/git', { action: 'discard' });
  await until(async () => (await calm.team(four.team.id)).status === 'finished', 'the team to end when its lead is closed');
  assert.match((await calm.team(four.team.id)).note, /lead's session was closed/);
});

test('guards on the team routes: each one refuses a request that is otherwise valid', async t => {
  const kit = await teamKit(t);
  const { team, key } = await kit.begin([]);
  const good = { team: team.id, key };
  assert.equal(await viaServe(kit, good), 200, 'the request used below is valid as it stands');
  assert.equal(await viaServe(kit, { ...good, owner: false }), 403, 'owner: a paired device\'s request or one through the tunnel');
  for (const remoteAddress of ['192.168.1.20', '::ffff:10.0.0.5', '2001:db8::1']) assert.equal(await viaServe(kit, { ...good, remoteAddress }), 403, remoteAddress);
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(await viaServe(kit, { ...good, remoteAddress }), 200, remoteAddress);
  assert.equal(await viaServe(kit, { ...good, host: '127.0.0.1:' + (kit.app.port + 1) }), 403, 'the Host port is this app\'s port');
  assert.equal(await viaServe(kit, { ...good, host: 'localhost' }), 200, 'a Host without a port is accepted');
  assert.equal(await viaServe(kit, { ...good, contentType: 'text/plain' }), 415);
  assert.equal(await viaServe(kit, { ...good, contentType: '' }), 415);
  for (const path of ['/api/team-mcp/' + team.id + '/list_workers/extra', '/api/team-mcp/' + team.id + '/list_workers/', '/api/team-mcp/' + team.id]) {
    assert.equal(await viaServe(kit, { ...good, path }), 401, path);
  }

  // The body is read with a limit of 512 KiB, and a prompt may be at most 100,000 characters.
  // The connection is cut as soon as the limit is passed, so the caller may see a reset instead of the refusal.
  const big = await kit.tool(team.id, key, 'start_worker', { title: 'Big', prompt: 'a'.repeat(600 * 1024), agent: 'demo' }).catch(error => ({ reset: error }));
  assert.ok(big.reset || /Request too large/.test(big.json?.error ?? ''), 'the body was read past the limit: ' + big.status + ' ' + big.json?.error);
  assert.equal((await kit.team(team.id)).workers.length, 0, 'no worker was started');
  const long = await kit.tool(team.id, key, 'start_worker', { title: 'Long', prompt: 'a'.repeat(100001), agent: 'demo' });
  assert.equal(long.status, 413);
  assert.match(long.json.error, /prompt is too long/);
  const message = await kit.tool(team.id, key, 'start_worker', { title: 'Ok', prompt: 'a'.repeat(100000) + '', agent: 'demo' });
  assert.equal(message.status, 200, 'a prompt of exactly the limit is accepted: ' + message.text);
  const worker = message.json.id;
  await until(async () => (await kit.workerState(team.id, worker)) === 'finished', 'the worker');
  assert.match((await kit.tool(team.id, key, 'message_worker', { id: worker, text: 'a'.repeat(100001) })).json.error, /message is too long/);
});

test('workers are never more permissive than the lead is now, and only a running team\'s own lead gets the tools', async t => {
  const kit = await teamKit(t);
  const { team, key } = await kit.begin([], { workerMode: 'full' });
  assert.equal((await kit.team(team.id)).limits.mode, 'full');
  const first = await kit.tool(team.id, key, 'start_worker', { title: 'Before', prompt: 'x', agent: 'demo' });
  assert.equal(kit.app.hub.sessions().find(session => session.workerId === first.json.id).mode, 'full');
  await kit.call('PATCH', 'sessions/' + team.leadId, { mode: 'ask' });
  const second = await kit.tool(team.id, key, 'start_worker', { title: 'After', prompt: 'x', agent: 'demo' });
  assert.equal(second.status, 200, second.text);
  assert.equal(kit.app.hub.sessions().find(session => session.workerId === second.json.id).mode, 'ask', 'the lead\'s current mode caps the worker');

  // Who is handed the team server: only the team's own lead session, only while the team runs.
  const stored = kit.app.store.state.teams.find(entry => entry.id === team.id);
  const tree = { repo: stored.repo, base: stored.base, baseBranch: stored.baseBranch };
  const dir = tempDir(t, 'sutra-impostor-');
  let count = 0;
  const reportFor = async session => {
    const out = join(dir, 'impostor-' + (++count) + '.json');
    kit.app.hub.send(session.id, 'SCRIPT:' + JSON.stringify({ out, steps: [] }));
    await until(() => existsSync(out), 'a report');
    return JSON.parse(readFileSync(out, 'utf8'));
  };
  const make = () => kit.app.hub.branchSession({ projectId: kit.project.id, tree, title: 'Impostor', provider: 'scripted', mode: 'ask', extra: { groupId: team.id, teamId: team.id, teamRole: 'lead' } });
  assert.ok(!(await reportFor(await make())).mcp.includes('agentsutra_team'), 'another session that claims the lead role of a running team gets nothing');
  const claimed = await make();
  stored.leadId = claimed.id;
  assert.ok((await reportFor(claimed)).mcp.includes('agentsutra_team'), 'the check above is the only thing that held it back');
  const late = await make();
  stored.leadId = late.id;
  stored.status = 'stopped';
  assert.ok(!(await reportFor(late)).mcp.includes('agentsutra_team'), 'a team that is not running hands out nothing, whether or not its capability still exists');
  stored.status = 'running';
});

test('a worker that cannot be waited for, or whose predecessor was stopped, is refused', async t => {
  const kit = await teamKit(t);
  const { report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Slow', prompt: 'Take it slow.', agent: 'demo' }, as: 'slow' },
    { tool: 'stop_worker', args: { id: '$slow' } },
    { until: ['$slow'], states: ['stopped'] },
    { tool: 'start_worker', args: { title: 'After the stopped one', prompt: 'x', agent: 'demo', after: ['$slow'] } }
  ]);
  const refused = report.results[3];
  assert.equal(refused.ok, false);
  assert.match(refused.text, /ended as stopped, so a worker that waits for it would never start/);
});

test('what the lead reads has the data folder and the project folder hidden, and an abandoned wait leaves nothing behind', async t => {
  const kit = await teamKit(t);
  const root = git(kit.repo, 'rev-parse', '--show-toplevel');
  const say = 'Notes are in ' + kit.home + '/sessions/x and the project is at ' + root + '/src/a.js and ' + kit.home;
  const workerOut = join(kit.dir, 'paths.json');
  const { team, key, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Paths', prompt: 'SCRIPT:' + JSON.stringify({ out: workerOut, say, steps: [] }), agent: 'scripted' }, as: 'a' },
    { until: ['$a'], states: ['finished'] },
    { tool: 'read_worker', args: { id: '$a' } }
  ]);
  const read = report.results[2].value;
  assert.match(read.lastMessage, /<data folder>\/sessions\/x/);
  assert.match(read.lastMessage, /<project>\/src\/a\.js/);
  assert.ok(!read.lastMessage.includes(kit.home), 'the data folder reached the lead');
  assert.ok(!read.lastMessage.includes(root), 'the project folder reached the lead');
  // The worker did say it: the person sees the whole message.
  const workerSession = kit.app.hub.sessions().find(session => session.workerId === report.results[0].value.id);
  assert.ok(kit.app.hub.session(workerSession.id).items.some(item => item.type === 'assistant' && item.text?.includes(kit.home)));

  // A wait whose caller goes away does not stay in the list of waiters.
  assert.equal(kit.app.teams.waiting(), 0);
  const aborted = new Promise(resolve => {
    const data = JSON.stringify({ seconds: 60 });
    const request = httpRequest({ host: '127.0.0.1', port: kit.app.port, path: '/api/team-mcp/' + team.id + '/wait', method: 'POST',
      headers: { host: '127.0.0.1:' + kit.app.port, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: 'Bearer ' + key } });
    request.on('error', () => {});
    request.end(data);
    until(() => kit.app.teams.waiting() === 1, 'the wait to be registered').then(() => { request.destroy(); resolve(); });
  });
  await aborted;
  await until(() => kit.app.teams.waiting() === 0, 'the abandoned wait to be dropped');
  // And the call that was waiting is finished, not left pending for ever.
  let closed;
  const response = { destroyed: false, on(event, listener) { if (event === 'close') closed = listener; }, writeHead() {}, end() {} };
  const request = { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:' + kit.app.port, 'content-type': 'application/json', authorization: 'Bearer ' + key } };
  const call = kit.app.teams.serve(request, response, new URL('http://localhost/api/team-mcp/' + team.id + '/wait'), { owner: true, port: kit.app.port, readBody: async () => ({ seconds: 60 }) });
  await until(() => closed, 'the wait to be listening for the end of the connection');
  assert.equal(kit.app.teams.waiting(), 1);
  response.destroyed = true;
  closed();
  assert.equal(await Promise.race([call.then(() => 'settled'), sleep(2000).then(() => 'still waiting')]), 'settled');
  assert.equal(kit.app.teams.waiting(), 0);
});

test('the team\'s MCP program sends the capability only to a loopback http address', async t => {
  const launcherFile = fileURLToPath(new URL('../agentsutra.mjs', import.meta.url));
  const ask = (url, id = 't_0123456789ab') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcherFile, 'team-mcp'], { env: { ...process.env, AGENTSUTRA_TEAM_URL: url, AGENTSUTRA_TEAM_ID: id, AGENTSUTRA_TEAM_KEY: 'k'.repeat(40) }, stdio: ['pipe', 'pipe', 'inherit'] });
    const timer = setTimeout(() => { child.kill(); reject(new Error('no answer')); }, 15000);
    let text = '';
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.includes('\n')) { clearTimeout(timer); child.kill(); resolve(JSON.parse(text.split('\n')[0]).result); }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_workers', arguments: {} } }) + '\n');
  });
  // A real app on loopback, to see that a valid address does reach it.
  const kit = await teamKit(t);
  const { team } = await kit.begin([]);
  for (const url of ['http://example.com', 'https://127.0.0.1:1', 'http://127.0.0.2:1', 'http://10.0.0.1:1', 'http://127.0.0.1.example.com:1', 'ftp://127.0.0.1:1', '']) {
    const reply = await ask(url);
    assert.equal(reply.isError, true, url);
    assert.match(reply.content[0].text, /without a valid team/, url);
  }
  assert.match((await ask('http://127.0.0.1:' + kit.app.port, 'not-a-team')).content[0].text, /without a valid team/);
  const reachable = await ask('http://127.0.0.1:' + kit.app.port, team.id);
  assert.match(reachable.content[0].text, /(is not valid|tools are gone)/, 'a loopback address is used: the app answered, and refused the made-up key');
});

test('a restart cancels workers that were waiting to start, and the ones being created', async t => {
  const home = tempDir(t, 'sutra-home-');
  const kit = await teamKit(t, { home });
  const { team } = await kit.begin([{ tool: 'start_worker', args: { title: 'Work', prompt: 'Add a line.', agent: 'demo' }, as: 'a' }, { until: ['$a'], states: ['finished'] }]);
  await kit.app.close();
  // As the app would have left them if it had stopped at the wrong moment.
  const file = join(home, 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  const stored = state.teams.find(entry => entry.id === team.id);
  assert.equal(stored.status, 'running');
  stored.workers.push({ id: 'w_aaaaaaaaaaaa', title: 'Waiting', agent: 'demo', after: [stored.workers[0].id], state: 'waiting', createdAt: Date.now() },
    { id: 'w_bbbbbbbbbbbb', title: 'Creating', agent: 'demo', after: [], state: 'launching', createdAt: Date.now() });
  writeFileSync(file, JSON.stringify(state));
  const again = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => again.close());
  const view = (await send(again.port, '/api/teams/' + team.id, { method: 'GET', headers: { cookie: 'agentsutra_session=' + again.token } })).json;
  assert.equal(view.status, 'stopped');
  for (const id of ['w_aaaaaaaaaaaa', 'w_bbbbbbbbbbbb']) {
    const worker = view.workers.find(entry => entry.id === id);
    assert.equal(worker.state, 'stopped', id);
    assert.match(worker.note, /app restarted/);
    assert.equal(worker.sessionId, undefined);
  }
  assert.equal(view.workers[0].state, 'finished');
});

test('a worker cannot make the app run what it wrote by replacing its folder\'s .git', async t => {
  const kit = await teamKit(t);
  const { team, report } = await kit.begin([
    { tool: 'start_worker', args: { title: 'Plain', prompt: 'Add a line.', agent: 'demo' }, as: 'a' },
    { until: ['$a'], states: ['finished'] }
  ]);
  const worker = kit.app.hub.sessions().find(session => session.workerId === report.results[0].value.id);
  const tree = worker.worktree;
  const marker = join(kit.dir, 'RAN');
  const hook = join(kit.dir, process.platform === 'win32' ? 'hook.cmd' : 'hook.sh');
  writeFileSync(hook, process.platform === 'win32' ? '@echo ran>>"' + marker + '"\r\n' : '#!/bin/sh\necho ran >> "' + marker + '"\n', { mode: 0o755 });
  // The patch for a hand-over of a worktree that has not been touched is made, and runs nothing.
  const { snapshotPatch } = await import('../core/patch.mjs');
  assert.ok((await snapshotPatch(tree.path, tree.base, tree.repo)).bytes.length > 0);
  // A .git file that points at a repository the worker wrote inside its own folder, with a program to run as the file
  // watcher and as a content filter.
  const { mkdirSync, rmSync } = await import('node:fs');
  const evil = join(tree.path, 'evil');
  mkdirSync(join(evil, 'objects', 'info'), { recursive: true });
  mkdirSync(join(evil, 'refs'), { recursive: true });
  writeFileSync(join(evil, 'HEAD'), tree.base + '\n');
  writeFileSync(join(evil, 'objects', 'info', 'alternates'), join(tree.repo, '.git', 'objects') + '\n');
  writeFileSync(join(evil, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ' + hook.replace(/\\/g, '/') + '\n[filter "x"]\n\tclean = ' + hook.replace(/\\/g, '/') + '\n');
  writeFileSync(join(tree.path, '.gitattributes'), '*.md filter=x\n');
  rmSync(join(tree.path, '.git'));   // removed first: Git hides this file on Windows, and a hidden file cannot be written over there
  writeFileSync(join(tree.path, '.git'), 'gitdir: ./evil\n');
  await assert.rejects(snapshotPatch(tree.path, tree.base, tree.repo), /does not point to the project's repository/);
  assert.equal(existsSync(marker), false, 'the hostile configuration was run');
  // The hand-over of this worker's changes to the next worker, and a hand-off by the person, refuse the same way.
  const refused = await kit.tool(team.id, report.env.AGENTSUTRA_TEAM_KEY, 'start_worker', { title: 'Next', prompt: 'x', agent: 'demo', after: [report.results[0].value.id] });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /does not point to the project's repository/);
  assert.equal((await send(kit.app.port, '/api/sessions/' + worker.id + '/handoff', { headers: { cookie: kit.cookie }, body: { provider: 'demo' } })).status, 409);
  assert.equal(existsSync(marker), false);
  // A .git folder of its own, or a link, is refused too.
  const { symlinkSync } = await import('node:fs');
  rmSync(join(tree.path, '.git'));
  mkdirSync(join(tree.path, '.git'));
  await assert.rejects(snapshotPatch(tree.path, tree.base, tree.repo), /does not point/);
  rmSync(join(tree.path, '.git'), { recursive: true });
  if (process.platform !== 'win32') { symlinkSync(evil, join(tree.path, '.git')); await assert.rejects(snapshotPatch(tree.path, tree.base, tree.repo), /does not point/); }
});
