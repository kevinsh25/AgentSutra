import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loginShellPath } from '../desktop/login-path.mjs';
import { options, render } from '../cli/manifest.mjs';
import { forAcp, forClaude, forCodex } from '../core/mcp.mjs';
import { agentEnv, run } from '../core/proc.mjs';

// Inside Electron, process.execPath is the Electron binary. These tests fake
// process.versions.electron so the environment rules can be checked under plain Node.
function asElectron(t, present = true) {
  const had = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  if (present) Object.defineProperty(process.versions, 'electron', { value: '33.0.0', configurable: true, enumerable: true });
  else delete process.versions.electron;
  t.after(() => {
    delete process.versions.electron;
    if (had) Object.defineProperty(process.versions, 'electron', had);
  });
}

const server = (command = process.execPath) => ({ name: 'text', cwd: process.cwd(), command, args: [], envVars: [] });

test('agentEnv never sets ELECTRON_RUN_AS_NODE, but a spawn of the Electron binary does', async t => {
  asElectron(t);
  const saved = process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.ELECTRON_RUN_AS_NODE;
  t.after(() => { if (saved !== undefined) process.env.ELECTRON_RUN_AS_NODE = saved; });
  assert.equal(agentEnv().ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(agentEnv({ FOO: 'bar' }).FOO, 'bar');
  // process.execPath is plain Node here, so it prints the variable it was given.
  const code = 'process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE))';
  assert.equal((await run(process.execPath, ['-e', code], { env: agentEnv() })).stdout, '1');
  assert.equal((await run(process.execPath, ['-e', code])).stdout, '1');
  // Any other program keeps the agent's environment untouched.
  if (process.platform !== 'win32') {
    assert.equal((await run('/bin/sh', ['-c', 'printf "%s" "${ELECTRON_RUN_AS_NODE:-unset}"'], { env: agentEnv() })).stdout, 'unset');
  }
  asElectron(t, false);
  assert.equal((await run(process.execPath, ['-e', code], { env: agentEnv() })).stdout, 'undefined');
});

test('MCP servers started with the node command get ELECTRON_RUN_AS_NODE inside Electron', t => {
  asElectron(t, false);
  assert.equal(options(server()).env.ELECTRON_RUN_AS_NODE, undefined);
  asElectron(t);
  assert.equal(options(server()).env.ELECTRON_RUN_AS_NODE, '1');
});

test('other commands are not given ELECTRON_RUN_AS_NODE', t => {
  asElectron(t);
  assert.equal(options(server('python3')).env.ELECTRON_RUN_AS_NODE, undefined);
});

test('the restricted MCP environment still drops unrelated variables inside Electron', t => {
  asElectron(t);
  process.env.SUTRA_TEST_SECRET = 'x';
  t.after(() => { delete process.env.SUTRA_TEST_SECRET; });
  assert.equal(options(server()).env.SUTRA_TEST_SECRET, undefined);
});

test('every agent is told to run the MCP launcher as Node inside Electron', t => {
  const servers = new Map([['text', { name: 'text', path: '/tmp/mcp.json', envVars: ['TEXT_KEY'] }]]);
  asElectron(t, false);
  assert.equal(forClaude(servers).mcpServers.text.env, undefined);
  assert.ok(!forCodex(servers).join(' ').includes('ELECTRON_RUN_AS_NODE'));
  assert.deepEqual(forAcp(servers)[0].env, []);
  asElectron(t);
  assert.deepEqual(forClaude(servers).mcpServers.text.env, { ELECTRON_RUN_AS_NODE: '1' });
  const codex = forCodex(servers);
  assert.ok(codex.includes('mcp_servers.text.env_vars=["TEXT_KEY"]'));
  assert.ok(codex.includes('mcp_servers.text.env={ELECTRON_RUN_AS_NODE="1"}'));
  assert.deepEqual(forAcp(servers)[0].env, [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]);
});

test('exported MCP configuration sets ELECTRON_RUN_AS_NODE only inside Electron', t => {
  const servers = new Map([['text', { name: 'text', path: '/tmp/mcp.json', envVars: ['TEXT_KEY'] }]]);
  asElectron(t, false);
  const plain = ['claude', 'vscode', 'codex'].map(client => render(servers, client));
  assert.ok(plain.every(text => !text.includes('ELECTRON_RUN_AS_NODE')));
  asElectron(t);
  assert.deepEqual(JSON.parse(render(servers, 'claude')).mcpServers.text.env, { ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(JSON.parse(render(servers, 'vscode')).servers.text.env, { ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(JSON.parse(render(servers, 'claude-code')).mcpServers.text.env, { ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(JSON.parse(render(servers, 'opencode')).mcp.text.environment, { ELECTRON_RUN_AS_NODE: '1' });
  const codex = render(servers, 'codex');
  assert.match(codex, /^env = \{ ELECTRON_RUN_AS_NODE = "1" \}$/m);
  assert.match(codex, /^env_vars = \["TEXT_KEY"\]$/m);
});

// A fake login shell, like an rc file that starts a background process which keeps stdout open.
function fakeShell(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'sutra-shell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'shell.sh');
  writeFileSync(file, '#!/bin/sh\n' + body);
  chmodSync(file, 0o755);
  return file;
}
const withPath = t => { const saved = process.env.PATH; t.after(() => { process.env.PATH = saved; }); };
const marked = path => 'echo __AGENTSUTRA_PATH_START__; echo ' + path + '; echo __AGENTSUTRA_PATH_END__\n';

test('the login shell PATH is read as soon as the end marker arrives', { skip: process.platform === 'win32' }, async t => {
  withPath(t);
  const shell = fakeShell(t, '( sleep 3 ) &\necho banner\n' + marked('/opt/from-login-shell:/usr/bin'));
  const started = Date.now();
  await loginShellPath({ shell, timeout: 5000 });
  assert.ok(Date.now() - started < 2000, 'waited for the background process');
  assert.ok(process.env.PATH.split(':').includes('/opt/from-login-shell'));
});

test('a login shell that answers after the timeout changes nothing', { skip: process.platform === 'win32' }, async t => {
  withPath(t);
  const before = process.env.PATH;
  const shell = fakeShell(t, 'sleep 1\n' + marked('/opt/too-late'));
  await loginShellPath({ shell, timeout: 200 });
  await new Promise(done => setTimeout(done, 1500));
  assert.equal(process.env.PATH, before);
});
