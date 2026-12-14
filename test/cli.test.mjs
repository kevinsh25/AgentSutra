import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, options, render } from '../cli/manifest.mjs';
import { probe } from '../cli/probe.mjs';

const demo = fileURLToPath(new URL('../examples/demo.json', import.meta.url));
const cli = fileURLToPath(new URL('../agentsutra.mjs', import.meta.url));
function fixture(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'agent sutra-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'settings.json');
  writeFileSync(path, JSON.stringify(body));
  return path;
}
function run(args, input = '') {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: tmpdir(), input, timeout: 8000 });
}
function mock(t, code) {
  return load(fixture(t, { servers: { mock: { command: 'node', args: ['-e', code] } } })).get('mock');
}

test('disabled entries disappear from all host formats', t => {
  const file = fixture(t, { servers: { one: { command: 'node' }, two: { enabled: false, command: 'node' } } });
  for (const client of ['codex', 'claude', 'vscode']) {
    const out = render(load(file), client);
    assert.match(out, /one/);
    assert.doesNotMatch(out, /two/);
  }
});
test('malformed input and unexpected secret fields fail closed', t => {
  for (const servers of [null, {}, { 'bad.name': { command: 'node' } }, { ok: { command: 'node', args: [5] } },
    { ok: { command: 'node', env: { TOKEN: 'secret' } } }, { ok: { command: 'node', envVars: ['a=b'] } },
    { off: { command: 'node', enabled: false } }]) {
    assert.throws(() => load(fixture(t, { servers })));
  }
  assert.throws(() => render(load(demo), 'unknown'));
});
test('environment is allowlisted, values never enter exports', t => {
  process.env.SUTRA_FOR_TEST = 'local-secret';
  process.env.SUTRA_UNRELATED = 'stay-private';
  t.after(() => { delete process.env.SUTRA_FOR_TEST; delete process.env.SUTRA_UNRELATED; });
  const servers = load(fixture(t, { servers: { ok: { command: 'node', envVars: ['SUTRA_FOR_TEST'] } } }));
  const config = options(servers.get('ok'));
  assert.equal(config.env.SUTRA_FOR_TEST, 'local-secret');
  assert.equal(config.env.SUTRA_UNRELATED, undefined);
  assert.equal(config.shell, false);
  for (const host of ['codex','claude','vscode']) assert.doesNotMatch(render(servers, host), /local-secret/);
  assert.match(render(servers, 'codex'), /env_vars = \["SUTRA_FOR_TEST"\]/);
  delete process.env.SUTRA_FOR_TEST;
  assert.throws(() => options(servers.get('ok')), /missing environment/);
});
test('check and export never execute commands', t => {
  const server = mock(t, 'process.exit(99)');
  assert.equal(run(['check', server.path]).status, 0);
  assert.equal(run(['export', server.path, 'claude']).status, 0);
  assert.equal(run(['run', server.path, 'mock']).status, 99);
  assert.equal(run(['run', server.path, 'unknown']).status, 1);
});
test('probe handles paginated discovery and older initialize', () => {
  const p = run(['probe', demo, '--json']);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), [
    { server: 'text', version: '2026-07-28', tools: ['word_count', 'uppercase'] },
    { server: 'digest', version: '2025-11-25', tools: ['sha256'] }
  ]);
});
test('exported launchers handle an actual MCP session outside the repository', () => {
  const servers = load(demo);
  const claude = JSON.parse(render(servers, 'claude')).mcpServers;
  const vscode = JSON.parse(render(servers, 'vscode')).servers;
  assert.equal(vscode.text.type, 'stdio');
  assert.deepEqual(claude.text.args, vscode.text.args);
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 'check', method: 'tools/call', params: { name: 'word_count', arguments: { text: 'One two three.' } } }
  ];
  const input = messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join('');
  const { command, args } = claude.text;
  const result = spawnSync(command, args, { input, cwd: tmpdir(), encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split('\n').map(r => JSON.parse(r));
  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.protocolVersion, '2025-06-18');
  assert.equal(responses[1].id, 'check');
  assert.equal(responses[1].result.content[0].text, '3');
});
test('a missing executable does not hide the next server', t => {
  const file = fixture(t, { servers: {
    absent: { command: './no-such-binary' },
    working: { command: 'node', args: [fileURLToPath(new URL('../examples/demo-server.mjs', import.meta.url)), 'text'] }
  } });
  const p = run(['probe', file, '--json']);
  assert.equal(p.status, 1);
  const [failure, success] = JSON.parse(p.stdout);
  assert.match(failure.error, /launch/);
  assert.equal(success.tools.length, 2);
});
test('probe rejects output noise without echoing the line', async t => {
  await assert.rejects(probe(mock(t, 'console.log("private")')), /non-JSON output on stdout$/);
});
test('probe enforces a deadline', async t => {
  await assert.rejects(probe(mock(t, 'setInterval(()=>{},1000)'), { timeout: 200 }), /timed out/);
});
test('discovery does not downgrade a recognized modern error', async t => {
  const server = mock(t, 'console.log(JSON.stringify({jsonrpc:"2.0",id:1,error:{code:-32022,message:"version"}}))');
  await assert.rejects(probe(server), /-32022/);
});
test('probe rejects repeated cursors', async t => {
  const server = mock(t, 'for (const id of [1,2,3]) console.log(JSON.stringify({jsonrpc:"2.0",id,result:id===1?{supportedVersions:["2026-07-28"],capabilities:{tools:{}}}:{tools:[],nextCursor:"loop"}}))');
  await assert.rejects(probe(server), /repeated cursor/);
});
test('silent legacy discovery falls back with fresh request IDs', async t => {
  const server = mock(t, 'process.stdin.on("data",b=>{if(b.toString().includes("initialize")) console.log(JSON.stringify({jsonrpc:"2.0",id:2,result:{protocolVersion:"2025-03-26",capabilities:{}}}))})');
  assert.deepEqual((await probe(server, { discoveryWait: 150, timeout: 4000 })).tools, []);
});

test('notifications and stale IDs between pages cannot change a fragmented tools/list result', async t => {
  const server = mock(t, String.raw`
    const lines = require('node:readline').createInterface({input:process.stdin});
    const send = obj => console.log(JSON.stringify({jsonrpc:'2.0', ...obj}));
    lines.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'server/discover') {
        send({id, result:{supportedVersions:['2026-07-28'], capabilities:{tools:{}}}});
      } else if (method === 'tools/list' && params.cursor === undefined) {
        send({id, result:{tools:[{name:'first'}],nextCursor:'continue'}});
      } else if (method === 'tools/list' && params.cursor === 'continue') {
        send({method:'notifications/tools/list_changed',params:{tools:[{name:'extra'}]}});
        send({id:id-1, result:{tools:[{name:'stale'}]}});
        const data = JSON.stringify({jsonrpc:'2.0',id,result:{tools:[{name:'second'}]}});
        process.stdout.write(data.slice(0,18), () => process.stdout.write(data.slice(18)+'\n'));
      } else process.exit(2);
    });
  `.replaceAll('\n', ' '));
  assert.deepEqual(await probe(server), { server: 'mock', version: '2026-07-28', tools: ['first', 'second'] });
});

test('ten client exports preserve the launch arguments in their respective formats', () => {
  const servers = load(demo);
  const { command, args } = JSON.parse(render(servers, 'claude')).mcpServers.text;
  for (const target of ['claude','claude-code','gemini','antigravity','kiro','vscode','hermes','zed']) {
    const key = { vscode: 'servers', hermes: 'mcp_servers', zed: 'context_servers' }[target] || 'mcpServers';
    const actual = JSON.parse(render(servers, target))[key].text;
    assert.equal(actual.command, command);
    assert.deepEqual(actual.args, args);
    if (['claude-code','vscode'].includes(target)) assert.equal(actual.type, 'stdio');
  }
  assert.deepEqual(JSON.parse(render(servers, 'opencode')).mcp.text, { type: 'local', command: [command, ...args], enabled: true });
  assert.match(render(servers, 'codex'), /\[mcp_servers\.text\]/);
});
