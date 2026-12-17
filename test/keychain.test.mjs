// Saved keys in the system keychain: the backends against fake `security` and `secret-tool` programs that record
// what they were given, the move between the file and the keychain, and real-tool round trips where a tool is usable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICE_ROUTES } from '../core/remote.mjs';
import { linuxBackend, macBackend, windowsBackend } from '../core/keychain.mjs';
import { clearUnused, createSecrets, keyStorage, openKeys, switchKeys, useKeychainBackend } from '../core/secrets.mjs';
import { makeRedactor } from '../bench/run.mjs';
import { startApp, tempDir } from './helpers.mjs';

const posix = process.platform !== 'win32';
const SECRET = 'sk-test-SECRET-value-0123456789';
const OTHER = 'sk-other-ANOTHER-value-abcdefghij';

// A fake program is a Node script with a shebang. FAKE_DIR holds its items and a log of every call; FAKE_FAIL_ON
// names a key id it refuses to store; FAKE_FAIL_READ names one it refuses to read; FAKE_NO_KEYRING makes it
// answer like a machine without a keyring service.
function fakes(t) {
  const dir = tempDir(t, 'sutra-fake-');
  const items = join(dir, 'items');
  mkdirSync(items);
  const script = body => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const dir = ${JSON.stringify(dir)}, items = path.join(dir, 'items');
const argv = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ argv, input }) + '\\n');
const file = id => path.join(items, Buffer.from(id).toString('hex'));
${body}`;
  const secretTool = join(dir, 'secret-tool');
  writeFileSync(secretTool, script(`
if (process.env.FAKE_NO_KEYRING) { console.error('Cannot autolaunch D-Bus without X11 $DISPLAY'); process.exit(1); }
const attr = name => argv[argv.indexOf(name) + 1];
const id = attr('account');
if (argv[0] === 'store') { if (id === process.env.FAKE_FAIL_ON) { console.error('keyring is locked'); process.exit(1); } fs.writeFileSync(file(id), input); }
else if (argv[0] === 'lookup') { if (id === process.env.FAKE_FAIL_READ) { console.error('keyring is locked'); process.exit(1); } if (!fs.existsSync(file(id))) process.exit(1); process.stdout.write(fs.readFileSync(file(id), 'utf8')); }
else if (argv[0] === 'clear') fs.rmSync(file(id), { force: true });
`));
  const security = join(dir, 'security');
  writeFileSync(security, script(`
const add = line => {
  const words = line.trim().split(/\\s+/);
  const id = words[words.indexOf('-a') + 1];
  if (id === process.env.FAKE_FAIL_ON) { console.error('security: could not add'); return; }   // like the real tool in -i mode, which can fail and still exit 0
  fs.writeFileSync(file(id), Buffer.from(words[words.indexOf('-X') + 1], 'hex'));
};
if (argv[0] === '-i') { for (const line of input.split('\\n')) if (line.startsWith('add-generic-password')) add(line); }
else if (argv[0] === 'default-keychain') console.log('"/fake/login.keychain-db"');
else if (argv[0] === 'find-generic-password') {
  const id = argv[argv.indexOf('-a') + 1];
  if (id === process.env.FAKE_FAIL_READ) { console.error('denied'); process.exit(1); }
  if (!fs.existsSync(file(id))) process.exit(44);
  console.log(fs.readFileSync(file(id), 'utf8'));
} else if (argv[0] === 'delete-generic-password') fs.rmSync(file(argv[argv.indexOf('-a') + 1]), { force: true });
`));
  chmodSync(secretTool, 0o755);
  chmodSync(security, 0o755);
  const log = () => existsSync(join(dir, 'log.jsonl')) ? readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const held = () => readdirSync(items).length;
  return { dir, secretTool, security, log, held };
}
const never = (log, ...secrets) => {
  for (const call of log) for (const secret of secrets) assert.ok(!call.argv.join(' ').includes(secret), 'a key was on a command line: ' + call.argv.join(' '));
};
const env = (t, values) => {
  const before = {};
  for (const [name, value] of Object.entries(values)) { before[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  t.after(() => { for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
};

test('linux: secret-tool gets the key on standard input, never as an argument', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  const backend = linuxBackend(root, { tool: fake.secretTool });
  assert.deepEqual(await backend.check(), { ok: true });
  await backend.set('m-one', SECRET);
  assert.equal(await backend.get('m-one'), SECRET);
  assert.equal(await backend.get('m-missing'), '');
  assert.deepEqual(await backend.list(), ['m-one']);
  const store = fake.log().find(call => call.argv[0] === 'store');
  assert.equal(store.input, SECRET);
  never(fake.log(), SECRET);
  await backend.remove('m-one');
  assert.equal(await backend.get('m-one'), '');
  assert.deepEqual(await backend.list(), []);
});

test('macos: security -i gets the command on standard input and the key is not on a command line', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  const backend = macBackend(root, { tool: fake.security });
  assert.deepEqual(await backend.check(), { ok: true });
  await backend.set('m-one', SECRET);
  assert.equal(await backend.get('m-one'), SECRET);
  assert.equal(await backend.get('m-missing'), '');
  const interactive = fake.log().find(call => call.argv[0] === '-i');
  assert.deepEqual(interactive.argv, ['-i']);
  assert.match(interactive.input, /^add-generic-password -U -s AgentSutra -a m-one /);
  assert.ok(!interactive.input.includes(SECRET), 'sent as hexadecimal, so no quote in a key can change the command');
  never(fake.log(), SECRET, Buffer.from(SECRET).toString('hex'));
  // A key with quotes and a backslash is stored exactly.
  const odd = 'a"b\\c\'d $e;f';
  await backend.set('m-two', odd);
  assert.equal(await backend.get('m-two'), odd);
  await backend.remove('m-one');
  assert.equal(await backend.get('m-one'), '');
  assert.deepEqual(await backend.list(), ['m-two']);
});

test('macos: a store that `security -i` reports as success but did not happen is an error', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  env(t, { FAKE_FAIL_ON: 'm-bad' });
  const backend = macBackend(root, { tool: fake.security });
  await assert.rejects(backend.set('m-bad', SECRET), /could not be stored/);
  assert.deepEqual(await backend.list(), [], 'a key that was not stored is not listed');
});

test('keys and key names that cannot be passed safely are refused before any program runs', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  for (const backend of [macBackend(root, { tool: fake.security }), linuxBackend(root, { tool: fake.secretTool })]) {
    await assert.rejects(backend.set('m-one', 'line\nbreak'), /line breaks/);
    await assert.rejects(backend.set('m one; rm', SECRET), /cannot be kept/);
    await assert.rejects(backend.set('m-one', ''), /line breaks|control/);
  }
  assert.equal(fake.log().length, 0);
});

test('unavailable tools: the option is reported unavailable with the reason', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  const missing = await linuxBackend(root, { tool: null }).check();
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /secret-tool is not installed/);
  env(t, { FAKE_NO_KEYRING: '1' });
  const headless = await linuxBackend(root, { tool: fake.secretTool }).check();
  assert.equal(headless.ok, false);
  assert.match(headless.reason, /No keyring service answered: Cannot autolaunch D-Bus/);
  assert.equal((await macBackend(root, { tool: join(root, 'nope') }).check()).ok, false);
  assert.equal((await windowsBackend(root, { tool: join(root, 'nope.exe') }).check()).ok, false);
  // Switching to an unavailable keychain is refused and the keys stay in the file.
  const secrets = createSecrets(root);
  secrets.set('m-one', SECRET);
  useKeychainBackend(root, linuxBackend(root, { tool: fake.secretTool }));
  await assert.rejects(switchKeys(root, 'keychain'), error => error.status === 409 && /Keys stay in the file/.test(error.message));
  assert.equal(createSecrets(root).get('m-one'), SECRET);
  const status = await keyStorage(root);
  assert.equal(status.where, 'file');
  assert.equal(status.keychain.available, false);
});

test('switching copies every key, reads each back, then removes it from the old place, both ways', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  const secrets = createSecrets(root);
  secrets.set('m-one', SECRET);
  secrets.set('m-two', OTHER);
  useKeychainBackend(root, linuxBackend(root, { tool: fake.secretTool }));

  const there = await switchKeys(root, 'keychain');
  assert.equal(there.moved, 2);
  assert.deepEqual(there.leftover, []);
  assert.equal(existsSync(join(root, 'secrets.json')), false, 'removed from the file only after they read back');
  assert.equal(fake.held(), 2);
  assert.equal((await keyStorage(root)).where, 'keychain');
  // Callers stay synchronous: the keys are in memory.
  assert.equal(secrets.get('m-one'), SECRET);
  assert.equal(createSecrets(root).get('m-two'), OTHER);
  assert.deepEqual(secrets.all().sort(), [SECRET, OTHER].sort());
  never(fake.log(), SECRET, OTHER);

  // A new key and a removal go to the keychain, and flush() waits for them.
  secrets.set('m-three', 'sk-third-key-value-xyz');
  await secrets.flush();
  assert.equal(fake.held(), 3);
  assert.equal(existsSync(join(root, 'secrets.json')), false);
  assert.equal(secrets.remove('m-three'), true);
  await secrets.flush();
  assert.equal(fake.held(), 2);

  // A restart reads them again.
  useKeychainBackend(root, linuxBackend(root, { tool: fake.secretTool }));
  await openKeys(root);
  assert.equal(createSecrets(root).get('m-one'), SECRET);

  const back = await switchKeys(root, 'file');
  assert.equal(back.moved, 2);
  assert.equal(fake.held(), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')), { 'm-one': SECRET, 'm-two': OTHER });
  assert.equal(existsSync(join(root, 'keys-location.json')), false);
  assert.equal(createSecrets(root).get('m-one'), SECRET);
  if (posix) assert.equal(statSync(join(root, 'secrets.json')).mode & 0o777, 0o600);
});

test('a failure half-way leaves every key readable where it was', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  const secrets = createSecrets(root);
  secrets.set('m-a', SECRET);
  secrets.set('m-b', OTHER);
  useKeychainBackend(root, linuxBackend(root, { tool: fake.secretTool }));
  env(t, { FAKE_FAIL_ON: 'm-b' });
  await assert.rejects(switchKeys(root, 'keychain'), error => error.status === 500 && /Every key is still kept where it was/.test(error.message));
  assert.equal(fake.held(), 0, 'the key that was copied is taken back out');
  assert.equal(createSecrets(root).get('m-a'), SECRET);
  assert.equal(createSecrets(root).get('m-b'), OTHER);
  assert.equal((await keyStorage(root)).where, 'file');
  assert.equal(existsSync(join(root, 'keys-location.json')), false);

  // The other direction: a key that cannot be read from the keychain stops the move before anything is written.
  delete process.env.FAKE_FAIL_ON;
  await switchKeys(root, 'keychain');
  env(t, { FAKE_FAIL_READ: 'm-b' });
  await assert.rejects(switchKeys(root, 'file'), /nothing was moved/);
  assert.equal(existsSync(join(root, 'secrets.json')), false);
  assert.equal((await keyStorage(root)).where, 'keychain');
  delete process.env.FAKE_FAIL_READ;
  assert.equal(createSecrets(root).get('m-a'), SECRET);
});

test('a write the keychain refuses is reported and the copy in memory goes back', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t), root = tempDir(t);
  const secrets = createSecrets(root);
  secrets.set('m-a', SECRET);
  useKeychainBackend(root, linuxBackend(root, { tool: fake.secretTool }));
  await switchKeys(root, 'keychain');
  env(t, { FAKE_FAIL_ON: 'm-a' });
  secrets.set('m-a', OTHER);
  await assert.rejects(secrets.flush(), /could not be saved in the system keychain/);
  assert.equal(secrets.get('m-a'), SECRET, 'the old key is still the one in use');
});

test('the settings route: keys never appear, the model key route uses the keychain, devices are refused', { skip: !posix && 'the fake program is a script with a shebang' }, async t => {
  const fake = fakes(t);
  const kit = await startApp(t);
  useKeychainBackend(kit.app.store.root, linuxBackend(kit.app.store.root, { tool: fake.secretTool }));
  const created = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.example.invalid/v1', model: 'm' });
  await kit.call('PUT', 'models/' + created.id + '/key', { key: SECRET });
  const status = await kit.call('GET', 'keys/storage');
  assert.equal(status.where, 'file');
  assert.equal(status.keychain.available, true);
  const moved = await kit.call('PUT', 'keys/storage', { where: 'keychain' });
  assert.equal(moved.where, 'keychain');
  assert.equal(moved.moved, 1);
  assert.ok(!JSON.stringify(moved).includes(SECRET));
  assert.equal(existsSync(join(kit.home, 'secrets.json')), false);

  // Saving a key now goes to the keychain, and the app still sees it.
  await kit.call('PUT', 'models/' + created.id + '/key', { key: OTHER });
  assert.equal(fake.held(), 1);
  assert.equal(createSecrets(kit.home).get(created.id), OTHER);
  assert.ok(!readFileSync(join(kit.home, 'state.json'), 'utf8').includes(OTHER));
  assert.ok(!JSON.stringify(await kit.call('GET', 'state')).includes(OTHER));
  never(fake.log(), SECRET, OTHER);

  await assert.rejects(kit.call('PUT', 'keys/storage', { where: 'cloud' }), /Choose/);
  await assert.rejects(kit.call('PUT', 'keys/storage', { where: 'file', extra: 1 }), /nothing else/);
  assert.ok(!Object.keys(DEVICE_ROUTES).some(route => /keys/.test(route)), 'no keys route is open to a paired device');
  await kit.call('PUT', 'keys/storage', { where: 'file' });
});

test('dictation is a setting the server keeps', async t => {
  const kit = await startApp(t);
  assert.equal((await kit.call('GET', 'state')).settings.dictation, false);
  await kit.call('PUT', 'settings', { dictation: true });
  assert.equal((await kit.call('GET', 'state')).settings.dictation, true);
  await kit.call('PUT', 'settings', { dictation: 'yes' });
  assert.equal((await kit.call('GET', 'state')).settings.dictation, true, 'only a boolean is accepted');
});

// ---- real tools, where one is present and usable ------------------------------------------------------------------

test('real Windows PowerShell and DPAPI: a round trip, and the protected file holds no plain key', { skip: process.platform !== 'win32' && 'needs Windows' }, async t => {
  const root = tempDir(t);
  const backend = windowsBackend(root);
  const check = await backend.check();
  if (!check.ok) return t.skip(check.reason);
  await backend.set('m-real', SECRET);
  assert.equal(await backend.get('m-real'), SECRET);
  assert.ok(!readFileSync(join(root, 'keys-windows.json'), 'utf8').includes(SECRET));
  await backend.remove('m-real');
  assert.equal(await backend.get('m-real'), '');
});

test('real macOS security tool in a temporary keychain (never the login keychain)', { skip: process.platform !== 'darwin' && 'needs macOS' }, async t => {
  const root = tempDir(t), dir = tempDir(t, 'sutra-kc-');
  const keychain = join(dir, 'test.keychain-db');
  try {
    execFileSync('/usr/bin/security', ['create-keychain', '-p', 'test', keychain], { stdio: 'ignore' });
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'test', keychain], { stdio: 'ignore' });
  } catch { return t.skip('security could not create a temporary keychain here'); }
  t.after(() => { try { execFileSync('/usr/bin/security', ['delete-keychain', keychain], { stdio: 'ignore' }); } catch { /* already gone */ } });
  const backend = macBackend(root, { keychain });
  try { await backend.set('m-real', SECRET); } catch (error) { return t.skip('the temporary keychain could not be written here: ' + error.message); }
  assert.equal(await backend.get('m-real'), SECRET);
  await backend.set('m-real', OTHER);
  assert.equal(await backend.get('m-real'), OTHER);
  await backend.remove('m-real');
  assert.equal(await backend.get('m-real'), '');
});

// This writes one entry to the real keyring of whoever runs the suite (and removes it again), so it runs only when asked.
const realKeyring = process.platform === 'linux' && process.env.AGENTSUTRA_TEST_REAL_KEYRING === '1';
test('real libsecret on Linux, where a keyring answers', { skip: !realKeyring && 'writes to the login keyring of the person running the tests: set AGENTSUTRA_TEST_REAL_KEYRING=1 on Linux to run it' }, async t => {
  const root = tempDir(t);
  const backend = linuxBackend(root);
  const check = await backend.check();
  if (!check.ok) return t.skip(check.reason);
  const id = 'sutra-test-' + process.pid;
  t.after(() => backend.remove(id).catch(() => {}));
  await backend.set(id, SECRET);
  assert.equal(await backend.get(id), SECRET);
  await backend.remove(id);
  assert.equal(await backend.get(id), '');
});

// ---- a keychain that misbehaves: an in-memory backend with failures and delays -------------------------------------

function fake({ delay = 0 } = {}) {
  const items = new Map(), state = { failRemove: false, failGet: new Set(), checks: 0 };
  const wait = () => new Promise(done => setTimeout(done, delay));
  return { items, state, name: 'fake', label: 'a fake keychain',
    async check() { state.checks++; return { ok: true }; },
    async list() { return [...items.keys()]; },
    async get(id) { await wait(); if (state.failGet.has(id)) throw new Error('locked'); return items.get(id) || ''; },
    async set(id, value) { await wait(); items.set(id, value); },
    async remove(id) { await wait(); if (state.failRemove) throw new Error('remove refused'); items.delete(id); } };
}
const pause = ms => new Promise(done => setTimeout(done, ms));
const refused = (call, status) => call.then(() => assert.fail('was accepted'), error => { assert.match(error.message, new RegExp('→ ' + status)); return error.message; });

test('an address change whose key removal the keychain refuses changes nothing: the key stays with the old address', async t => {
  const kit = await startApp(t), root = kit.app.store.root, backend = fake();
  useKeychainBackend(root, backend);
  const made = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.one.invalid/v1', model: 'm' });
  await kit.call('PUT', 'models/' + made.id + '/key', { key: SECRET });
  await kit.call('PUT', 'keys/storage', { where: 'keychain' });
  backend.state.failRemove = true;
  const message = await refused(kit.call('PATCH', 'models/' + made.id, { baseUrl: 'https://evil.invalid/v1' }), 500);
  assert.match(message, /address was not changed/);
  const connection = kit.app.store.state.settings.models.find(entry => entry.id === made.id);
  assert.equal(connection.baseUrl, 'https://api.one.invalid/v1');
  assert.equal(createSecrets(root).get(made.id), SECRET);
  assert.equal(backend.items.get(made.id), SECRET);
  // Once the keychain lets go, the same change removes the key and then moves the address.
  backend.state.failRemove = false;
  const done = await kit.call('PATCH', 'models/' + made.id, { baseUrl: 'https://evil.invalid/v1' });
  assert.equal(done.keyRemoved, true);
  assert.equal(done.baseUrl, 'https://evil.invalid/v1');
  assert.equal(backend.items.size, 0);
  assert.equal(createSecrets(root).get(made.id), '');
});

test('deleting a connection whose key the keychain will not remove keeps the connection and its key', async t => {
  const kit = await startApp(t), root = kit.app.store.root, backend = fake();
  useKeychainBackend(root, backend);
  const made = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.one.invalid/v1', model: 'm' });
  await kit.call('PUT', 'models/' + made.id + '/key', { key: SECRET });
  await kit.call('PUT', 'keys/storage', { where: 'keychain' });
  backend.state.failRemove = true;
  await refused(kit.call('DELETE', 'models/' + made.id), 500);
  assert.ok(kit.app.store.state.settings.models.some(entry => entry.id === made.id));
  assert.equal(createSecrets(root).get(made.id), SECRET);
  backend.state.failRemove = false;
  await kit.call('DELETE', 'models/' + made.id);
  assert.equal(backend.items.size, 0);
});

test('while keys are being moved, saving, removing or re-addressing is refused with 409 and nothing is lost either way', async t => {
  const kit = await startApp(t), root = kit.app.store.root, backend = fake({ delay: 120 });
  useKeychainBackend(root, backend);
  const one = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.one.invalid/v1', model: 'm' });
  const two = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.two.invalid/v1', model: 'm' });
  await kit.call('PUT', 'models/' + one.id + '/key', { key: SECRET });
  const moving = kit.call('PUT', 'keys/storage', { where: 'keychain' });
  await pause(60);
  assert.match(await refused(kit.call('PUT', 'models/' + two.id + '/key', { key: OTHER }), 409), /Keys are being moved\. Try again in a moment\./);
  assert.match(await refused(kit.call('DELETE', 'models/' + one.id + '/key'), 409), /being moved/);
  await refused(kit.call('PATCH', 'models/' + one.id, { baseUrl: 'https://evil.invalid/v1' }), 409);
  await refused(kit.call('DELETE', 'models/' + one.id), 409);
  await moving;
  const connection = kit.app.store.state.settings.models.find(entry => entry.id === one.id);
  assert.equal(connection.baseUrl, 'https://api.one.invalid/v1', 'the refused change was not applied');
  assert.equal(createSecrets(root).get(one.id), SECRET);
  assert.equal(createSecrets(root).get(two.id), '');
  assert.equal(existsSync(join(root, 'secrets.json')), false);
  // The other direction.
  const back = kit.call('PUT', 'keys/storage', { where: 'file' });
  await pause(60);
  await refused(kit.call('PUT', 'models/' + two.id + '/key', { key: OTHER }), 409);
  await back;
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')), { [one.id]: SECRET });
  // Afterwards the same calls work, and re-addressing removes the key for good.
  await kit.call('PUT', 'models/' + two.id + '/key', { key: OTHER });
  const patched = await kit.call('PATCH', 'models/' + one.id, { baseUrl: 'https://evil.invalid/v1' });
  assert.equal(patched.keyRemoved, true);
  assert.equal(createSecrets(root).get(one.id), '');
});

test('keys left in the place not in use are counted, can be removed, and never come back under an old id', async t => {
  const root = tempDir(t), backend = fake();
  useKeychainBackend(root, backend);
  const secrets = createSecrets(root);
  secrets.set('m-x-1', SECRET);
  secrets.set('m-y-1', OTHER);
  await switchKeys(root, 'keychain');
  backend.state.failRemove = true;
  const result = await switchKeys(root, 'file');
  assert.deepEqual(result.leftover.sort(), ['m-x-1', 'm-y-1']);
  assert.deepEqual((await keyStorage(root)).unused, { count: 2, place: 'keychain' }, 'reported every time, not only in the reply to the switch');
  backend.state.failRemove = false;
  secrets.remove('m-x-1');   // the connection was re-addressed while keys were in the file
  await switchKeys(root, 'keychain');
  assert.equal(secrets.get('m-x-1'), '');
  assert.deepEqual([...backend.items.keys()], ['m-y-1'], 'the old entry was removed before the keys were copied in');
  await openKeys(root);
  assert.equal(createSecrets(root).get('m-x-1'), '', 'not back after a restart');
  assert.equal((await keyStorage(root)).unused.count, 0);

  // Clearing what is left: file entries while keys are in the keychain.
  writeFileSync(join(root, 'secrets.json'), JSON.stringify({ 'm-old': SECRET }));
  assert.deepEqual((await keyStorage(root)).unused, { count: 1, place: 'file' });
  assert.deepEqual(await clearUnused(root), { removed: 1, remaining: 0 });
  assert.equal(existsSync(join(root, 'secrets.json')), false);
  assert.equal(createSecrets(root).get('m-y-1'), OTHER, 'the keys in use are untouched');
});

test('a crash between saving the choice and removing from the old place ends in a visible state, not a silent one', async t => {
  const root = tempDir(t), backend = fake();
  useKeychainBackend(root, backend);
  // The choice says keychain; the copy is in the keychain and the file still holds the old one.
  backend.items.set('m-a', SECRET);
  writeFileSync(join(root, 'keys-location.json'), JSON.stringify({ where: 'keychain' }));
  writeFileSync(join(root, 'secrets.json'), JSON.stringify({ 'm-a': SECRET }));
  await openKeys(root);
  const status = await keyStorage(root);
  assert.equal(status.where, 'keychain');
  assert.deepEqual(status.unused, { count: 1, place: 'file' });
  await clearUnused(root);
  assert.equal(existsSync(join(root, 'secrets.json')), false);
  assert.equal(createSecrets(root).get('m-a'), SECRET);
});

test('a key that could not be read at start does not stop the others, is shown as unreadable, and a delete still reaches the keychain', async t => {
  const kit = await startApp(t), root = kit.app.store.root, backend = fake();
  useKeychainBackend(root, backend);
  const bad = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.one.invalid/v1', model: 'm' });
  const good = await kit.call('POST', 'models', { preset: 'deepseek', baseUrl: 'https://api.two.invalid/v1', model: 'm' });
  await kit.call('PUT', 'models/' + bad.id + '/key', { key: SECRET });
  await kit.call('PUT', 'models/' + good.id + '/key', { key: OTHER });
  await kit.call('PUT', 'keys/storage', { where: 'keychain' });
  backend.state.failGet.add(bad.id);   // a restart with a locked item
  await openKeys(root);
  const secrets = createSecrets(root);
  assert.equal(secrets.get(good.id), OTHER, 'one failing read does not abort the load');
  assert.equal(secrets.get(bad.id), '');
  const status = await keyStorage(root);
  assert.deepEqual(status.unreadable, [bad.id]);
  assert.match(status.error, /could not be read/);
  const shown = (await kit.call('GET', 'models')).connections;
  const badView = shown.find(entry => entry.id === bad.id), goodView = shown.find(entry => entry.id === good.id);
  assert.equal(badView.available, false);
  assert.match(badView.reason, /Key could not be read from the keychain/);
  assert.equal(badView.keyUnreadable, true);
  assert.equal(goodView.available, true);
  // Re-addressing the connection removes the entry from the keychain although it is not in memory.
  const patched = await kit.call('PATCH', 'models/' + bad.id, { baseUrl: 'https://evil.invalid/v1' });
  assert.equal(patched.keyRemoved, true);
  assert.ok(!backend.items.has(bad.id), 'the remove reached the keychain');
  backend.state.failGet.clear();
  await openKeys(root);
  assert.equal(createSecrets(root).get(bad.id), '', 'not back after a restart');
  // Removing an id that is not in memory is still sent to the keychain.
  backend.items.set('m-ghost', SECRET);
  assert.equal(createSecrets(root).remove('m-ghost'), false);
  await createSecrets(root).flush();
  assert.ok(!backend.items.has('m-ghost'));
});

test('all() refuses to answer before the keychain keys are loaded, and the benchmark redactor hides them once they are', async t => {
  const backend = fake();
  // A new process has the choice on disk and nothing in memory.
  const fresh = tempDir(t);
  writeFileSync(join(fresh, 'keys-location.json'), JSON.stringify({ where: 'keychain' }));
  backend.items.set('m-f-1', SECRET);
  useKeychainBackend(fresh, backend);
  assert.throws(() => createSecrets(fresh).all(), /not loaded yet/);
  assert.throws(() => makeRedactor(fresh, {}), /not loaded yet/);
  await openKeys(fresh);
  assert.deepEqual(createSecrets(fresh).all(), [SECRET]);
  assert.ok(!makeRedactor(fresh, {})('the key is ' + SECRET).includes(SECRET));
});

test('flush() reports only the failures of the writes its own caller made', async t => {
  const root = tempDir(t), backend = fake();
  useKeychainBackend(root, backend);
  await switchKeys(root, 'keychain');
  backend.state.failRemove = true;
  const first = createSecrets(root), second = createSecrets(root);
  first.set('m-a', SECRET);
  await first.flush();
  first.remove('m-a');
  await pause(5);
  second.set('m-b', OTHER);
  await second.flush();   // the failed removal belongs to `first`
  await assert.rejects(first.flush(), /could not be saved/);
  await first.flush();    // reported once
});

test('the availability check runs once per process; "recheck" runs it again', async t => {
  const root = tempDir(t), backend = fake();
  useKeychainBackend(root, backend);
  await keyStorage(root);
  await keyStorage(root);
  assert.equal(backend.state.checks, 1);
  await keyStorage(root, { recheck: true });
  assert.equal(backend.state.checks, 2);
  const kit = await startApp(t);
  useKeychainBackend(kit.app.store.root, backend);
  const before = backend.state.checks;
  await kit.call('GET', 'keys/storage');
  await kit.call('GET', 'keys/storage');
  await kit.call('GET', 'keys/storage?recheck=1');
  assert.equal(backend.state.checks, before + 2, 'one for the first look, one for the explicit recheck');
});
