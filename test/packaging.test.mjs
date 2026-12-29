import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build, checkVersion, fill, installerName, parseSums, sha256Of } from '../packaging/update.mjs';
import { tempDir } from './helpers.mjs';

const script = fileURLToPath(new URL('../packaging/update.mjs', import.meta.url));
const sha = data => createHash('sha256').update(data).digest('hex');
const files = t => {
  const dir = tempDir(t, 'sutra-packaging-');
  writeFileSync(join(dir, 'agentsutra-2.0.0.tgz'), 'tarball bytes');
  writeFileSync(join(dir, installerName('2.0.0')), 'installer bytes');
  return dir;
};

test('versions must be plain semantic versions', () => {
  assert.equal(checkVersion('2.0.0'), '2.0.0');
  assert.equal(checkVersion('2.0.0-beta.1'), '2.0.0-beta.1');
  for (const bad of ['v2.0.0', '2', '', '2.0.0; rm -rf', '../1.0.0', undefined]) assert.throws(() => checkVersion(bad), /version must look like/);
});

test('fill replaces every placeholder and refuses a missing value', () => {
  assert.equal(fill('a {{X}} b {{X}} {{Y_1}}', { X: '1', Y_1: '2' }), 'a 1 b 1 2');
  assert.throws(() => fill('{{X}} {{Z}}', { X: '1' }), /No value for \{\{Z\}\}/);
});

test('the templates only use placeholders update.mjs knows', () => {
  for (const path of ['homebrew/agentsutra.rb', 'winget/kevinsh25.AgentSutra.yaml', 'winget/kevinsh25.AgentSutra.installer.yaml', 'winget/kevinsh25.AgentSutra.locale.en-US.yaml']) {
    const text = readFileSync(new URL('../packaging/' + path, import.meta.url), 'utf8');
    for (const [, name] of text.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)) assert.ok(['VERSION', 'TARBALL_URL', 'TARBALL_SHA256', 'INSTALLER_URL', 'INSTALLER_SHA256', 'RELEASE_DATE'].includes(name), path + ' uses ' + name);
  }
});

test('local files give the right hashes in the formula and the manifests', async t => {
  const dir = files(t);
  const out = await build({ version: '2.0.0', tarball: join(dir, 'agentsutra-2.0.0.tgz'), installer: join(dir, installerName('2.0.0')), date: '2026-01-31' });
  const formula = out.files['homebrew/agentsutra.rb'];
  assert.match(formula, new RegExp('sha256 "' + sha('tarball bytes') + '"'));
  assert.match(formula, /url "https:\/\/registry\.npmjs\.org\/agentsutra\/-\/agentsutra-2\.0\.0\.tgz"/);
  assert.doesNotMatch(formula, /\{\{/);
  const installer = out.files['winget/manifests/k/kevinsh25/AgentSutra/2.0.0/kevinsh25.AgentSutra.installer.yaml'];
  assert.match(installer, new RegExp('InstallerSha256: ' + sha('installer bytes').toUpperCase()));
  assert.match(installer, /InstallerUrl: https:\/\/github\.com\/kevinsh25\/AgentSutra\/releases\/download\/v2\.0\.0\/AgentSutra-2\.0\.0-win-x64\.exe/);
  assert.match(installer, /ReleaseDate: 2026-01-31/);
  assert.equal(Object.keys(out.files).length, 4);
  assert.ok(out.files['winget/manifests/k/kevinsh25/AgentSutra/2.0.0/kevinsh25.AgentSutra.yaml'].includes('PackageVersion: 2.0.0'));
  assert.ok(out.notes.join('\n').includes('microsoft/winget-pkgs'));
});

test('a SHA256SUMS file is checked against the installer', async t => {
  const dir = files(t);
  const installer = join(dir, installerName('2.0.0'));
  writeFileSync(join(dir, 'SHA256SUMS'), sha('installer bytes') + '  ' + installerName('2.0.0') + '\n' + sha('x') + ' *other.zip\n');
  assert.equal(parseSums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8')).size, 2);
  const ok = await build({ version: '2.0.0', installer, sums: join(dir, 'SHA256SUMS'), date: '2026-01-31' });
  assert.ok(ok.notes.some(line => /agrees with SHA256SUMS/.test(line)));
  writeFileSync(join(dir, 'SHA256SUMS'), sha('different') + '  ' + installerName('2.0.0') + '\n');
  await assert.rejects(build({ version: '2.0.0', installer, sums: join(dir, 'SHA256SUMS') }), /does not match/);
  writeFileSync(join(dir, 'SHA256SUMS'), sha('x') + '  other.zip\n');
  await assert.rejects(build({ version: '2.0.0', installer, sums: join(dir, 'SHA256SUMS') }), /not listed/);
});

test('refusals: bad version, nothing to do, missing file, plain http, bad date', async t => {
  const dir = files(t);
  await assert.rejects(build({ version: 'v2.0.0', tarball: join(dir, 'agentsutra-2.0.0.tgz') }), /version must look like/);
  await assert.rejects(build({ version: '2.0.0' }), /Give --tarball/);
  await assert.rejects(build({ version: '2.0.0', tarball: join(dir, 'missing.tgz') }), /No such file/);
  await assert.rejects(build({ version: '2.0.0', tarball: 'http://example.invalid/a.tgz' }), /https/);
  await assert.rejects(build({ version: '2.0.0', installer: join(dir, installerName('2.0.0')), date: 'tomorrow' }), /--date/);
});

test('an https address is downloaded through the fetch given and hashed', async () => {
  const body = Buffer.from('from the network');
  const fetchImpl = async url => ({ ok: url.startsWith('https://registry.npmjs.org/'), status: 200, body: (async function* () { yield body.subarray(0, 4); yield body.subarray(4); })() });
  assert.equal(await sha256Of('https://registry.npmjs.org/agentsutra/-/agentsutra-2.0.0.tgz', { fetchImpl }), sha(body));
  await assert.rejects(sha256Of('https://elsewhere.example/a', { fetchImpl }), /Could not download/);
  const out = await build({ version: '2.0.0', tarball: 'https://registry.npmjs.org/agentsutra/-/agentsutra-2.0.0.tgz', fetchImpl });
  assert.match(out.files['homebrew/agentsutra.rb'], new RegExp(sha(body)));
});

test('the command writes into --out and leaves the templates alone', t => {
  const dir = files(t), out = join(dir, 'out');
  const before = readFileSync(new URL('../packaging/homebrew/agentsutra.rb', import.meta.url), 'utf8');
  const run = spawnSync(process.execPath, [script, '--version', '2.0.0', '--tarball', join(dir, 'agentsutra-2.0.0.tgz'), '--installer', join(dir, installerName('2.0.0')), '--out', out, '--date', '2026-01-31'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(out, 'homebrew/agentsutra.rb')));
  assert.ok(existsSync(join(out, 'winget/manifests/k/kevinsh25/AgentSutra/2.0.0/kevinsh25.AgentSutra.locale.en-US.yaml')));
  assert.equal(readFileSync(new URL('../packaging/homebrew/agentsutra.rb', import.meta.url), 'utf8'), before);
  assert.match(run.stdout, /Homebrew:/);
  const bad = spawnSync(process.execPath, [script, '--version', 'nope', '--tarball', join(dir, 'agentsutra-2.0.0.tgz')], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});
