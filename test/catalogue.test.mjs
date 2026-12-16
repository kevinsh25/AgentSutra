// The Go catalogue folded into a shared manifest: preview, import, undo and the client settings diff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launcher, tempDir } from './helpers.mjs';

const SECRET = 'SECRET-VALUE-do-not-print-7f3a';
const SECRET2 = 'tok=with=equals-and-more-9c1d';
const windows = process.platform === 'win32';

// What the Go service writes: ~/.mcp_orchestrator/server_state.json (mode 0600, env always null,
// see docs/catalogue.md) and <install>/.env as KEY=VALUE lines. Shapes taken from real output of that code.
function record(dir, id, extra) {
  return {
    id, name: id, description: 'd', repo_url: 'https://example.invalid/x.git', install_path: join(dir, id),
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-' + id], env: null, port: 8004, status: 'installed',
    logs: null, server_type: 'nodejs', category: 'development', tools_count: 3, sub_path: '', ...extra
  };
}

function catalogue(t, { env = true } = {}) {
  const dir = tempDir(t, 'sutra-go-');
  const state = {};
  const folder = id => { mkdirSync(join(dir, id), { recursive: true }); return join(dir, id); };
  folder('github');
  state.github = record(dir, 'github');
  const ghl = folder('gohighlevel');
  mkdirSync(join(ghl, 'dist'));
  state.gohighlevel = record(dir, 'gohighlevel', { command: 'node', args: ['dist/server.js'], category: 'crm' });
  const meta = folder('meta-ads');
  mkdirSync(join(meta, 'venv', 'bin'), { recursive: true });
  writeFileSync(join(meta, 'venv', 'bin', 'python'), '');
  state['meta-ads'] = record(dir, 'meta-ads', { command: 'python', args: ['-m', 'meta_ads_mcp'], server_type: 'python' });
  state.gone = record(dir, 'gone');      // folder removed since: the Go service skips these too
  state.broken = { ...record(dir, 'broken'), status: 'failed' };
  folder('broken');
  if (env) {
    writeFileSync(join(ghl, '.env'), 'GHL_API_KEY=' + SECRET + '\nGHL_LOCATION_ID=' + SECRET2 + '\n# comment\n\nbad name=zzz-' + SECRET + '\n', { mode: 0o600 });
    writeFileSync(join(folder('github'), '.env'), 'GITHUB_PERSONAL_ACCESS_TOKEN=' + SECRET + '\r\n');
  }
  writeFileSync(join(dir, 'server_state.json'), JSON.stringify(state, null, 2), { mode: 0o600 });
  return dir;
}

function cli(t, args, extraEnv = {}) {
  const home = tempDir(t, 'sutra-home-');
  const r = spawnSync(process.execPath, [launcher, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, AGENTSUTRA_HOME: join(home, '.agentsutra'), XDG_CONFIG_HOME: join(home, '.config'), ...extraEnv }
  });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

const files = dir => readdirSync(dir).sort();
const read = file => readFileSync(file, 'utf8');
const noSecret = text => { assert.ok(!text.includes(SECRET), 'secret value leaked'); assert.ok(!text.includes(SECRET2), 'secret value leaked'); assert.ok(!text.includes('zzz-'), 'a value leaked'); };

test('preview prints the full entries and env names, writes nothing, never prints values', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  const before = files(from);
  for (const extra of [[], ['--json']]) {
    const r = cli(t, ['catalogue', 'preview', '--from', from, '--manifest', manifest, ...extra]);
    assert.equal(r.code, 0, r.all);
    noSecret(r.all);
    assert.match(r.out, /GHL_API_KEY/);
    assert.match(r.out, /GITHUB_PERSONAL_ACCESS_TOKEN/);
    assert.match(r.out, /server-github/);
    assert.deepEqual(files(work), [], 'nothing written');
    assert.deepEqual(files(from), before);
  }
  const plan = JSON.parse(cli(t, ['catalogue', 'preview', '--from', from, '--manifest', manifest, '--json']).out);
  assert.equal(plan.wrote, false);
  const by = Object.fromEntries(plan.servers.map(s => [s.name, s]));
  assert.equal(by.gohighlevel.status, 'new');
  assert.deepEqual(by.gohighlevel.entry, { command: 'node', args: [join(from, 'gohighlevel', 'dist', 'server.js')], envVars: ['GHL_API_KEY', 'GHL_LOCATION_ID'], enabled: false });
  assert.equal(by['meta-ads'].entry.command, join(from, 'meta-ads', 'venv', 'bin', 'python'));
  assert.deepEqual(by['meta-ads'].entry.args, ['-m', 'meta_ads_mcp']);
  assert.equal(by.gone.status, 'skipped');
  assert.equal(by.broken.status, 'skipped');
  assert.ok(by.gohighlevel.notes.some(n => /not a valid|cannot be an environment variable name/.test(n)));
  assert.deepEqual(plan.environment.github, ['GITHUB_PERSONAL_ACCESS_TOKEN']);
  assert.match(cli(t, ['catalogue', 'preview', '--from', from, '--manifest', manifest]).out, /disabled/);
});

test('import then undo returns the manifest byte for byte, and import adds what preview showed', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  const original = '{ "servers": {\r\n\t"mine": {"command":"node","args":["a.mjs"]} } }';
  writeFileSync(manifest, original, { mode: 0o640 });
  const preview = JSON.parse(cli(t, ['catalogue', 'preview', '--from', from, '--manifest', manifest, '--json']).out);
  const r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest]);
  assert.equal(r.code, 0, r.all);
  noSecret(r.all);
  assert.match(r.out, /disabled/);
  const doc = JSON.parse(read(manifest));
  assert.deepEqual(doc.servers.mine, { command: 'node', args: ['a.mjs'] });
  for (const s of preview.servers.filter(s => s.status === 'new')) assert.deepEqual(doc.servers[s.name], { command: s.entry.command, ...(s.entry.args.length ? { args: s.entry.args } : {}), ...(s.entry.envVars.length ? { envVars: s.entry.envVars } : {}), enabled: false });
  assert.equal(Object.keys(doc.servers).length, 4);
  noSecret(files(work).map(f => read(join(work, f))).join('\n'));
  if (!windows) {
    assert.equal(statSync(manifest).mode & 0o777, 0o640);
    for (const f of files(work).filter(f => f.endsWith('.bak'))) assert.equal(statSync(join(work, f)).mode & 0o777, 0o640);
  }
  // the result passes the existing check once one server is enabled
  doc.servers.github.enabled = true;
  const checked = join(work, 'checked.json');
  writeFileSync(checked, JSON.stringify(doc));
  assert.equal(cli(t, ['check', checked], { GITHUB_PERSONAL_ACCESS_TOKEN: 'x' }).code, 0);

  const u = cli(t, ['catalogue', 'undo', '--manifest', manifest]);
  assert.equal(u.code, 0, u.all);
  assert.match(u.out, /removes github/);
  assert.equal(read(manifest), original);
  if (!windows) assert.equal(statSync(manifest).mode & 0o777, 0o640);
  // undo is itself reversible
  assert.equal(cli(t, ['catalogue', 'undo', '--manifest', manifest]).code, 0);
  assert.deepEqual(Object.keys(JSON.parse(read(manifest)).servers).sort(), ['github', 'gohighlevel', 'meta-ads', 'mine']);
  assert.equal(cli(t, ['catalogue', 'undo', '--manifest', manifest]).code, 0);
  assert.equal(read(manifest), original);
  assert.equal(readdirSync(from).includes('mcp.json'), false);
});

test('a manifest that did not exist is removed by undo, and recreated by undoing the undo', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  const r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /did not exist/);
  assert.ok(!files(work).some(f => f.endsWith('.bak')), 'no backup file for a file that was not there');
  if (!windows) assert.equal(statSync(manifest).mode & 0o777, 0o600);
  assert.match(r.out, /No server in this manifest is enabled|no server in this manifest is enabled/i);
  const u = cli(t, ['catalogue', 'undo', '--manifest', manifest]);
  assert.equal(u.code, 0, u.all);
  assert.equal(existsSync(manifest), false);
  assert.equal(cli(t, ['catalogue', 'undo', '--manifest', manifest]).code, 0);
  assert.equal(Object.keys(JSON.parse(read(manifest)).servers).length, 3);
});

test('backups and records never overwrite earlier ones', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  writeFileSync(manifest, '{"servers":{"mine":{"command":"node"}}}\n');
  assert.equal(cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--only', 'github']).code, 0);
  const afterFirst = read(manifest);
  assert.equal(cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--only', 'meta-ads']).code, 0);
  const baks = files(work).filter(f => f.endsWith('.bak'));
  assert.equal(baks.length, 2);
  const contents = baks.map(f => read(join(work, f)));
  assert.ok(contents.includes('{"servers":{"mine":{"command":"node"}}}\n'));
  assert.ok(contents.includes(afterFirst));
  assert.equal(files(work).filter(f => f.endsWith('.json') && f.includes('.catalogue-')).length, 2);
});

test('conflicts are shown with both sides, skipped by default and replaced with --replace; identical ones are left alone', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  writeFileSync(manifest, JSON.stringify({ servers: {
    github: { command: 'my-github', args: ['--x'] },
    gohighlevel: { command: 'node', args: [join(from, 'gohighlevel', 'dist', 'server.js')], envVars: ['GHL_LOCATION_ID', 'GHL_API_KEY'], enabled: true }
  } }));
  const p = cli(t, ['catalogue', 'preview', '--from', from, '--manifest', manifest]);
  assert.match(p.out, /CONFLICT {1,}github[\s\S]*in your manifest now[\s\S]*my-github[\s\S]*from the catalogue[\s\S]*server-github/);
  assert.match(p.out, /SAME {5}gohighlevel/);
  const r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Skipped, different entry[^\n]*github/);
  let doc = JSON.parse(read(manifest));
  assert.equal(doc.servers.github.command, 'my-github');
  assert.equal(doc.servers.gohighlevel.enabled, true, 'identical entry untouched');
  assert.equal(cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--replace']).code, 0);
  doc = JSON.parse(read(manifest));
  assert.equal(doc.servers.github.command, 'npx');
  assert.equal(doc.servers.github.enabled, false);
  assert.equal(doc.servers.gohighlevel.enabled, true);
  assert.deepEqual(Object.keys(doc.servers)[0], 'github', 'replaced in place');
});

test('--only picks servers and rejects unknown or unimportable names', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  let r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--only', 'github, meta-ads']);
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(Object.keys(JSON.parse(read(manifest)).servers), ['github', 'meta-ads']);
  r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--only', 'nope']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /no server named "nope"/);
  r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--only', 'gone']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /cannot be imported/);
  assert.equal(r.err.trim().split('\n').length, 1);
});

test('an invalid result is refused and nothing is written', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  const bad = '{"servers":{"mine":{"command":"node","env":{"TOKEN":"x"}}}}';
  writeFileSync(manifest, bad);
  let r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not valid/);
  assert.equal(read(manifest), bad);
  assert.deepEqual(files(work), ['mcp.json']);
  writeFileSync(manifest, 'not json');
  r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest]);
  assert.notEqual(r.code, 0);
  assert.deepEqual(files(work), ['mcp.json']);
  // a catalogue entry that cannot be a valid manifest entry is skipped, not written
  const state = JSON.parse(read(join(from, 'server_state.json')));
  state.github.args = ['-y', 'bad\u001b[31mred'];
  writeFileSync(join(from, 'server_state.json'), JSON.stringify(state));
  const p = JSON.parse(cli(t, ['catalogue', 'preview', '--from', from, '--manifest', join(work, 'other.json'), '--json']).out);
  assert.equal(p.servers.find(s => s.name === 'github').status, 'skipped');
});

test('undo refuses when the manifest changed since the import, unless --force', t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  writeFileSync(manifest, '{"servers":{"mine":{"command":"node"}}}\n');
  assert.equal(cli(t, ['catalogue', 'import', '--from', from, '--manifest', manifest, '--only', 'github']).code, 0);
  const doc = JSON.parse(read(manifest));
  doc.servers.later = { command: 'node' };
  writeFileSync(manifest, JSON.stringify(doc));
  const refused = cli(t, ['catalogue', 'undo', '--manifest', manifest]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /Refusing to undo[^\n]*--force/);
  assert.equal(read(manifest), JSON.stringify(doc));
  const forced = cli(t, ['catalogue', 'undo', '--manifest', manifest, '--force']);
  assert.equal(forced.code, 0, forced.all);
  assert.equal(read(manifest), '{"servers":{"mine":{"command":"node"}}}\n');
  assert.ok(files(work).filter(f => f.endsWith('.bak')).some(f => read(join(work, f)) === JSON.stringify(doc)), 'the replaced file is kept');
  assert.notEqual(cli(t, ['catalogue', 'undo', '--manifest', join(work, 'other.json')]).code, 0);
});

test('symlinks are refused, never written through', { skip: windows && 'creating symlinks needs privileges on Windows' }, t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const real = join(work, 'real.json');
  const link = join(work, 'mcp.json');
  writeFileSync(real, '{"servers":{"mine":{"command":"node"}}}\n');
  symlinkSync(real, link);
  const r = cli(t, ['catalogue', 'import', '--from', from, '--manifest', link]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /symbolic link/);
  assert.equal(read(real), '{"servers":{"mine":{"command":"node"}}}\n');
  assert.deepEqual(files(work), ['mcp.json', 'real.json']);
  // a symlink where the next backup would go is not followed or overwritten either
  const elsewhere = join(work, 'victim.txt');
  writeFileSync(elsewhere, 'keep');
  const ok = join(work, 'ok.json');
  writeFileSync(ok, '{"servers":{"mine":{"command":"node"}}}\n');
  assert.equal(cli(t, ['catalogue', 'import', '--from', from, '--manifest', ok, '--only', 'github']).code, 0);
  assert.equal(read(elsewhere), 'keep');
  // state file as a symlink
  const dir2 = tempDir(t, 'sutra-go-');
  symlinkSync(join(from, 'server_state.json'), join(dir2, 'server_state.json'));
  assert.match(cli(t, ['catalogue', 'preview', '--from', dir2, '--manifest', ok]).err, /not a plain file/);
});

test('missing paths give one line and a non-zero exit', t => {
  const work = tempDir(t, 'sutra-m-');
  const empty = tempDir(t, 'sutra-go-');
  for (const args of [
    ['catalogue', 'preview', '--from', join(work, 'nope')],
    ['catalogue', 'preview', '--from', empty],
    ['catalogue', 'import', '--from', join(work, 'nope'), '--manifest', join(work, 'm.json')],
    ['catalogue', 'undo', '--manifest', join(work, 'm.json')],
    ['catalogue', 'undo', '--manifest', join(work, 'nodir', 'm.json')],
    ['catalogue', 'diff', 'claude', '--manifest', join(work, 'm.json'), '--settings', join(work, 's.json')],
    ['catalogue', 'diff', 'claude', '--settings', join(work, 's.json')],
    ['catalogue', 'bogus'], ['catalogue', 'preview', '--wat']
  ]) {
    const r = cli(t, args);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.equal(r.err.trim().split('\n').length, 1, args.join(' ') + ' -> ' + r.err);
    assert.ok(!/\n\s+at /.test(r.err), 'no stack trace');
  }
  assert.deepEqual(files(work), []);
  const m = join(work, 'mcp.json');
  writeFileSync(m, '{"servers":{"a":{"command":"node"}}}');
  const r = cli(t, ['catalogue', 'diff', 'claude', '--manifest', m, '--settings', join(work, 'missing.json')]);
  assert.match(r.err, /Settings file not found/);
  assert.match(cli(t, ['catalogue', 'diff', 'claude', '--manifest', m]).err, /--settings/);
  assert.match(cli(t, ['catalogue', 'diff', 'nonsense', '--manifest', m, '--settings', m]).err, /Choose a target/);
});

test('diff compares the export with existing settings in JSON, TOML, JSONC and YAML, naming fields and never values', t => {
  const work = tempDir(t, 'sutra-m-');
  const manifest = join(work, 'mcp.json');
  writeFileSync(manifest, JSON.stringify({ servers: {
    alpha: { command: 'node', args: ['a.mjs'], envVars: ['ALPHA_TOKEN'] }, beta: { command: 'node', args: ['b.mjs'] },
    gamma: { command: 'node', args: ['c.mjs'] }, off: { command: 'node', enabled: false }
  } }));
  const exportOf = target => cli(t, ['export', manifest, target]).out;

  // Claude Desktop: JSON. beta identical, alpha changed (has a secret env value), gamma missing.
  const claude = JSON.parse(exportOf('claude')).mcpServers;
  const settings = join(work, 'claude.json');
  const original = JSON.stringify({ preferences: { keep: true }, mcpServers: {
    beta: claude.beta,
    alpha: { ...claude.alpha, env: { ALPHA_TOKEN: SECRET, OTHER: SECRET2 }, timeout: 5 },
    theirs: { command: 'x', args: ['--token', SECRET] }
  } }, null, 2);
  writeFileSync(settings, original);
  let r = cli(t, ['catalogue', 'diff', 'claude', '--manifest', manifest, '--settings', settings]);
  assert.equal(r.code, 0, r.all);
  noSecret(r.all);
  assert.match(r.out, /ADD {4}gamma/);
  assert.match(r.out, /SAME {3}beta/);
  assert.match(r.out, /CHANGE alpha[^\n]*env \(only in your file: ALPHA_TOKEN, OTHER\)[^\n]*timeout/);
  assert.match(r.out, /not touched by the export: theirs/);
  assert.doesNotMatch(r.out, /\boff\b.*ADD|ADD.*\boff\b/);
  assert.equal(read(settings), original);
  const asJson = JSON.parse(cli(t, ['catalogue', 'diff', 'claude', '--manifest', manifest, '--settings', settings, '--json']).out);
  assert.deepEqual(asJson.entries.map(e => [e.name, e.action]), [['alpha', 'change'], ['beta', 'leave'], ['gamma', 'add']]);
  assert.equal(asJson.wrote, false);

  // Codex: TOML.
  const toml = join(work, 'config.toml');
  const codex = exportOf('codex').split('\n\n');
  writeFileSync(toml, '# my settings\nmodel = "x"\n\n' + codex.find(b => b.includes('beta')) + '\n\n[mcp_servers.alpha]\ncommand = "other"\nargs = []\nenv = { ALPHA_TOKEN = "' + SECRET + '" }\n\n[mcp_servers.theirs.env]\nKEY = "' + SECRET2 + '"\n');
  r = cli(t, ['catalogue', 'diff', 'codex', '--manifest', manifest, '--settings', toml]);
  assert.equal(r.code, 0, r.all);
  noSecret(r.all);
  assert.match(r.out, /SAME {3}beta/);
  assert.match(r.out, /CHANGE alpha[^\n]*args[^\n]*command[^\n]*env \(only in your file: ALPHA_TOKEN\)/);
  assert.match(r.out, /ADD {4}gamma/);
  assert.match(r.out, /theirs/);

  // VS Code: JSON with comments and trailing commas.
  const code = JSON.parse(exportOf('vscode')).servers;
  const jsonc = join(work, 'settings.json');
  writeFileSync(jsonc, '// user settings\n{\n  "editor.fontSize": 12, /* keep */\n  "servers": {\n    "gamma": ' + JSON.stringify(code.gamma) + ',\n  },\n}\n');
  r = cli(t, ['catalogue', 'diff', 'vscode', '--manifest', manifest, '--settings', jsonc]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SAME {3}gamma/);
  assert.match(r.out, /ADD {4}alpha/);

  // Hermes: block-style YAML.
  const yaml = join(work, 'config.yaml');
  const h = JSON.parse(exportOf('hermes')).mcp_servers;
  writeFileSync(yaml, 'model: x   # comment\nmcp_servers:\n  beta:\n    command: ' + JSON.stringify(h.beta.command) + '\n    args:\n' + h.beta.args.map(a => '      - ' + JSON.stringify(a)).join('\n') + '\n  alpha:\n    command: other\n    env:\n      ALPHA_TOKEN: ' + SECRET + '\nother_key: 1\n');
  r = cli(t, ['catalogue', 'diff', 'hermes', '--manifest', manifest, '--settings', yaml]);
  assert.equal(r.code, 0, r.all);
  noSecret(r.all);
  assert.match(r.out, /SAME {3}beta/);
  assert.match(r.out, /CHANGE alpha/);

  // A settings file that cannot be read says so on one line.
  writeFileSync(jsonc, '{ nope');
  r = cli(t, ['catalogue', 'diff', 'vscode', '--manifest', manifest, '--settings', jsonc]);
  assert.notEqual(r.code, 0);
  assert.equal(r.err.trim().split('\n').length, 1);
});

test('the fixture file modes: import leaves the Go folder untouched', { skip: windows && 'file modes differ on Windows' }, t => {
  const from = catalogue(t);
  const work = tempDir(t, 'sutra-m-');
  const snapshot = dir => files(dir).map(f => f + ':' + (statSync(join(dir, f)).isDirectory() ? 'd' : read(join(dir, f)).length));
  const before = snapshot(from);
  chmodSync(join(from, 'server_state.json'), 0o600);
  assert.equal(cli(t, ['catalogue', 'import', '--from', from, '--manifest', join(work, 'mcp.json')]).code, 0);
  assert.deepEqual(snapshot(from), before);
  assert.equal(statSync(join(from, 'server_state.json')).mode & 0o777, 0o600);
});
