import assert from 'node:assert/strict';
import { test } from 'node:test';
import { options } from '../cli/manifest.mjs';
import { forAcp, forClaude, forCodex } from '../core/mcp.mjs';
import { agentEnv } from '../core/proc.mjs';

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

test('agentEnv runs Electron children as Node only inside Electron', t => {
  asElectron(t, false);
  const saved = process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.ELECTRON_RUN_AS_NODE;
  t.after(() => { if (saved !== undefined) process.env.ELECTRON_RUN_AS_NODE = saved; });
  assert.equal(agentEnv().ELECTRON_RUN_AS_NODE, undefined);
  asElectron(t);
  assert.equal(agentEnv().ELECTRON_RUN_AS_NODE, '1');
  assert.equal(agentEnv({ FOO: 'bar' }).FOO, 'bar');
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
  assert.ok(forCodex(servers).includes('mcp_servers.text.env_vars=["TEXT_KEY","ELECTRON_RUN_AS_NODE"]'));
  assert.deepEqual(forAcp(servers)[0].env, [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]);
});
