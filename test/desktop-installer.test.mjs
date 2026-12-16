// The install path of signed desktop builds, with no Electron, no network and no real codesign or PowerShell.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_ASSET, appBundle, assetName, downloadUrl, downloadVerified, installMac, installWindows, macIdentity, parseAuthenticode, parseCodesign, parseSums, planInstall,
  runningIdentity, sameSigner, tagFromReleaseUrl, winIdentity } from '../desktop/installer.mjs';
import { tempDir } from './helpers.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const page = tag => 'https://github.com/kevinsh25/AgentSutra/releases/tag/' + tag;
const release = (version, extra = {}) => ({ version, url: page('v' + version), prerelease: /-/.test(version), ...extra });
const base = { current: '2.0.0', release: release('2.1.0'), packaged: true, signed: true, platform: 'darwin', arch: 'arm64' };

test('file names follow electron-builder\'s artifactName, and only for systems that can install', () => {
  assert.equal(assetName({ version: '2.1.0', platform: 'darwin', arch: 'arm64' }), 'AgentSutra-2.1.0-mac-arm64.zip');
  assert.equal(assetName({ version: '2.1.0', platform: 'darwin', arch: 'x64' }), 'AgentSutra-2.1.0-mac-x64.zip');
  assert.equal(assetName({ version: '2.1.0-beta.1', platform: 'win32', arch: 'x64' }), 'AgentSutra-2.1.0-beta.1-win-x64.exe');
  assert.equal(assetName({ version: '2.1.0', platform: 'win32', arch: 'arm64' }), null);
  assert.equal(assetName({ version: '2.1.0', platform: 'linux', arch: 'x64' }), null);
  assert.equal(assetName({ version: 'v2.1.0', platform: 'win32', arch: 'x64' }), null);
  assert.equal(assetName({ version: '../x', platform: 'win32', arch: 'x64' }), null);
});

test('an install is offered only to a signed, installed build and only for a newer release of this repository', () => {
  assert.deepEqual(planInstall(base), { ok: true, tag: 'v2.1.0', name: 'AgentSutra-2.1.0-mac-arm64.zip', version: '2.1.0' });
  const refused = (change, pattern) => { const plan = planInstall({ ...base, ...change }); assert.equal(plan.ok, false); assert.match(plan.reason, pattern); };
  refused({ signed: false }, /not signed/);
  refused({ signed: null }, /not signed/);
  refused({ packaged: false }, /from source/);
  refused({ release: release('2.0.0') }, /not newer/);                 // same version
  refused({ release: release('1.9.0') }, /not newer/);                 // downgrade
  refused({ release: release('2.0.0-rc.1') }, /not newer/);            // a prerelease of the running version
  refused({ release: release('2.1.0', { url: 'https://evil.example/kevinsh25/AgentSutra/releases/tag/v2.1.0' }) }, /not one of this repository/);
  refused({ release: release('2.1.0', { url: 'https://github.com/other/AgentSutra/releases/tag/v2.1.0' }) }, /not one of this repository/);
  refused({ release: release('2.1.0', { url: page('v2.1.0') + '/../../x' }) }, /not one of this repository/);
  refused({ release: null }, /no valid version/);
  refused({ current: 'junk' }, /no valid version/);
  refused({ platform: 'linux' }, /not offered on this system/);
  assert.equal(planInstall({ ...base, current: '2.0.0-alpha.1', release: release('2.0.0-alpha.2') }).ok, true);
});

test('only this repository\'s release files can be addressed', () => {
  assert.equal(tagFromReleaseUrl(page('v1.0.0')), 'v1.0.0');
  assert.equal(tagFromReleaseUrl('https://github.com/x/y/releases/tag/v1'), null);
  assert.equal(downloadUrl('v2.1.0', 'SHA256SUMS'), 'https://github.com/kevinsh25/AgentSutra/releases/download/v2.1.0/SHA256SUMS');
  assert.equal(downloadUrl('v2.1.0', 'AgentSutra-2.1.0-win-x64.exe').startsWith('https://github.com/kevinsh25/AgentSutra/releases/download/'), true);
  for (const name of ['../evil.exe', 'AgentSutra-1.0.0-linux-x64.AppImage', 'evil.exe', 'AgentSutra-1.0.0-win-x64.exe/../../x', 'AgentSutra-1-win-x64.exe?x=1'])
    assert.throws(() => downloadUrl('v1.0.0', name), /not one of this app/, name);
  for (const tag of ['', '..', 'v1/../x', 'a b', 'v1?x'])
    assert.throws(() => downloadUrl(tag, 'SHA256SUMS'), /tag is not valid/, tag);
});

// ---- downloads
const NAME = 'AgentSutra-2.1.0-mac-arm64.zip';
const BODY = Buffer.from('pretend this is a zip file');
const reply = (status, { body = Buffer.alloc(0), headers = {} } = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: key => headers[key.toLowerCase()] ?? null },
  body: (async function* () { for (let i = 0; i < body.length; i += 7) yield body.subarray(i, i + 7); })()
});
const sums = (hash, name = NAME) => Buffer.from(hash + '  ' + name + '\n' + sha('other') + ' *AgentSutra-2.1.0-win-x64.exe\n');
// A fake GitHub: the release files at github.com redirect to the storage host, as they do for real.
function github({ file = BODY, sumsBody = sums(sha(BODY)), calls = [], redirectTo = 'https://release-assets.githubusercontent.com/x/', headers } = {}) {
  return async (url, options) => {
    calls.push({ url, options });
    const u = new URL(url);
    if (u.hostname === 'github.com') return reply(302, { headers: { location: redirectTo + u.pathname.split('/').pop() } });
    if (u.pathname.endsWith('SHA256SUMS')) return reply(200, { body: sumsBody });
    return reply(200, { body: file, headers: headers ?? { 'content-length': String(file.length) } });
  };
}

test('SHA256SUMS lines are parsed in both common spellings', () => {
  const map = parseSums('a'.repeat(64) + '  one.zip\n' + 'B'.repeat(64) + ' *two.exe\r\nnot a line\n' + 'c'.repeat(64) + '  ../three\n');
  assert.deepEqual([...map], [['one.zip', 'a'.repeat(64)], ['two.exe', 'b'.repeat(64)]]);
});

test('a download whose hash matches SHA256SUMS is kept', async t => {
  const dir = tempDir(t), calls = [], progress = [];
  const { file, sha256 } = await downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github({ calls }), onProgress: value => progress.push(value) });
  assert.equal(sha256, sha(BODY));
  assert.deepEqual(readFileSync(file), BODY);
  assert.equal(progress.at(-1), 1);
  for (const call of calls) {
    assert.equal(call.options.redirect, 'manual', 'redirects are followed by hand');
    assert.equal(call.options.credentials, 'omit');
    assert.equal(new URL(call.url).protocol, 'https:');
    assert.ok(!('authorization' in Object.fromEntries(Object.entries(call.options.headers).map(([k, v]) => [k.toLowerCase(), v]))));
  }
});

test('a wrong hash is refused and the file is deleted', async t => {
  const dir = tempDir(t);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github({ file: Buffer.from('tampered') }) }), /does not match the checksum/);
  assert.equal(existsSync(join(dir, NAME)), false);
});

test('a file that SHA256SUMS does not list is refused, and a missing release says so', async t => {
  const dir = tempDir(t);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github({ sumsBody: sums(sha(BODY), 'something-else.zip') }) }), /does not list/);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: async () => reply(404) }), /no such file/);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: async () => { throw new TypeError('fetch failed'); } }), /network was not reachable/);
  assert.equal(existsSync(join(dir, NAME)), false);
});

test('a redirect to any other address is refused', async t => {
  const dir = tempDir(t);
  for (const target of ['https://evil.example/', 'http://objects.githubusercontent.com/', 'https://objects.githubusercontent.com.evil.example/', 'https://user@objects.githubusercontent.com/',
    'https://objects.githubusercontent.com:8443/', 'https://raw.githubusercontent.com/', 'https://api.github.com/', 'file:///etc/passwd'])
    await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github({ redirectTo: target }) }), /refusing to download from|refusing/, target);
  assert.equal(existsSync(join(dir, NAME)), false);
  const loop = async () => reply(302, { headers: { location: 'https://github.com/kevinsh25/AgentSutra/releases/download/v2.1.0/' + NAME } });
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: loop }), /too many redirects/);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: async () => reply(302) }), /no address/);
});

test('files above the limit are refused, declared or not', async t => {
  const dir = tempDir(t);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github({ headers: { 'content-length': String(MAX_ASSET + 1) } }) }), /larger than the limit/);
  assert.equal(existsSync(join(dir, NAME)), false);
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github({ sumsBody: Buffer.alloc(1024 * 1024 + 1, 'a') }) }), /too large/);
});

// ---- signatures
const CODESIGN_OK = 'Identifier=io.github.kevinsh25.agentsutra\nAuthority=Developer ID Application: Example (ABCDE12345)\nTeamIdentifier=ABCDE12345\n';

test('codesign and Authenticode output is read strictly', () => {
  assert.deepEqual(parseCodesign(CODESIGN_OK), { teamId: 'ABCDE12345' });
  assert.deepEqual(parseCodesign('Signature=adhoc\nTeamIdentifier=not set\n'), { teamId: null });
  assert.deepEqual(parseCodesign('Signature=adhoc\nTeamIdentifier=ABCDE12345\n'), { teamId: null });
  assert.deepEqual(parseCodesign('TeamIdentifier=lowercase1\n'), { teamId: null });
  assert.deepEqual(parseCodesign(''), { teamId: null });
  assert.deepEqual(parseAuthenticode('{"Status":"Valid","Subject":"CN=Example, O=Example"}'), { subject: 'CN=Example, O=Example' });
  for (const bad of ['{"Status":"NotSigned","Subject":null}', '{"Status":"HashMismatch","Subject":"CN=Example"}', '{"Status":"UnknownError","Subject":"CN=Example"}', '{"Status":"Valid","Subject":""}', 'garbage', ''])
    assert.deepEqual(parseAuthenticode(bad), { subject: null }, bad);
  assert.equal(appBundle('/Applications/AgentSutra.app/Contents/MacOS/AgentSutra'), '/Applications/AgentSutra.app');
  assert.equal(appBundle('/usr/local/bin/electron'), null);
  assert.equal(sameSigner('ABCDE12345', 'ABCDE12345'), true);
  assert.equal(sameSigner('ABCDE12345', 'OTHER12345'), false);
  assert.equal(sameSigner(null, null), false);
  assert.equal(sameSigner('', ''), false);
});

test('macIdentity wants a valid signature and a real team', async () => {
  const run = (verify, text) => async (command, args) => {
    if (args[0] === '--verify') { if (!verify) throw new Error('invalid'); return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: text };
  };
  assert.equal(await macIdentity('/A.app', run(true, CODESIGN_OK)), 'ABCDE12345');
  await assert.rejects(macIdentity('/A.app', run(false, CODESIGN_OK)), /not valid/);
  await assert.rejects(macIdentity('/A.app', run(true, 'Signature=adhoc\nTeamIdentifier=not set\n')), /not signed by an Apple/);
});

test('winIdentity wants a valid signature with a subject, and passes the path in the environment', async () => {
  let seen;
  const run = text => async (command, args, options) => { seen = { command, args, options }; return { stdout: text, stderr: '' }; };
  assert.equal(await winIdentity('C:\\x y\\a.exe', run('{"Status":"Valid","Subject":"CN=Example"}')), 'CN=Example');
  assert.equal(seen.options.env.AGENTSUTRA_FILE, 'C:\\x y\\a.exe');
  assert.ok(!seen.args.join(' ').includes('x y'), 'the path is not part of the script text');
  await assert.rejects(winIdentity('a.exe', run('{"Status":"NotSigned","Subject":null}')), /valid signature/);
  await assert.rejects(winIdentity('a.exe', async () => { throw new Error('no powershell'); }), /could not be checked/);
});

test('a running build is "signed" only when its signature checks out; on any doubt it is not', async () => {
  const mac = '/Applications/AgentSutra.app/Contents/MacOS/AgentSutra';
  const good = async (command, args) => args[0] === '--verify' ? { stdout: '', stderr: '' } : { stdout: '', stderr: CODESIGN_OK };
  assert.equal(await runningIdentity({ platform: 'darwin', execPath: mac, run: good }), 'ABCDE12345');
  assert.equal(await runningIdentity({ platform: 'darwin', execPath: mac, run: async () => { throw new Error('unsigned'); } }), null);
  assert.equal(await runningIdentity({ platform: 'darwin', execPath: '/x/electron', run: good }), null);
  assert.equal(await runningIdentity({ platform: 'linux', execPath: '/x/agentsutra', run: good }), null);
  assert.equal(await runningIdentity({ platform: 'win32', execPath: 'C:\\a.exe', run: async () => ({ stdout: '{"Status":"NotSigned","Subject":null}', stderr: '' }) }), null);
});

// ---- installing
// A fake ditto and codesign that work on folders, so the real renames happen.
function fakeMac(t, { team = { new: 'ABCDE12345' }, plistVersion = '2.1.0', failCopy = false, failAfterSwap = false } = {}) {
  const dir = tempDir(t, 'sutra-install-');
  const apps = join(dir, 'Applications'), dl = join(dir, 'dl');
  mkdirSync(apps, { recursive: true }); mkdirSync(dl, { recursive: true });
  const running = join(apps, 'AgentSutra.app');
  mkdirSync(join(running, 'Contents'), { recursive: true });
  writeFileSync(join(running, 'Contents', 'marker'), 'old');
  const zip = join(dl, NAME);
  writeFileSync(zip, 'zip');
  let swapped = false;
  const run = async (command, args) => {
    if (command.endsWith('ditto') && args[0] === '-x') {
      const app = join(args[3], 'AgentSutra.app');
      mkdirSync(join(app, 'Contents'), { recursive: true });
      writeFileSync(join(app, 'Contents', 'marker'), 'new');
      writeFileSync(join(app, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleShortVersionString</key>\n<string>' + plistVersion + '</string></dict></plist>');
      return { stdout: '', stderr: '' };
    }
    if (command.endsWith('ditto')) {
      if (failCopy) throw new Error('permission denied');
      cpSync(args[0], args[1], { recursive: true });
      return { stdout: '', stderr: '' };
    }
    const path = args.at(-1);
    const isNew = readFileSync(join(path, 'Contents', 'marker'), 'utf8') === 'new';
    if (isNew && path === running) swapped = true;
    if (args[0] === '--verify') { if (failAfterSwap && swapped) throw new Error('broken'); return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: 'TeamIdentifier=' + (isNew ? team.new : 'ABCDE12345') + '\n' };
  };
  return { dir, running, zip, run, marker: () => readFileSync(join(running, 'Contents', 'marker'), 'utf8') };
}

test('macOS: the same team and the announced version replace the running app', async t => {
  const m = fakeMac(t);
  const result = await installMac({ zip: m.zip, runningApp: m.running, runningTeam: 'ABCDE12345', version: '2.1.0', current: '2.0.0', run: m.run });
  assert.equal(result, m.running);
  assert.equal(m.marker(), 'new');
  assert.equal(existsSync(m.running + '.old'), false);
  assert.equal(existsSync(m.running + '.new'), false);
});

test('macOS: another team, another version or no running signature leaves the app untouched', async t => {
  const refuse = async (options, setup, pattern) => {
    const m = fakeMac(t, setup);
    await assert.rejects(installMac({ zip: m.zip, runningApp: m.running, runningTeam: 'ABCDE12345', version: '2.1.0', current: '2.0.0', run: m.run, ...options }), pattern);
    assert.equal(m.marker(), 'old');
    assert.equal(existsSync(m.running + '.old'), false);
  };
  await refuse({}, { team: { new: 'EVIL123456' } }, /different team/);
  await refuse({}, { plistVersion: '1.0.0' }, /not the version that was announced/);       // a replayed older build
  await refuse({ version: '2.1.0', current: '2.1.0' }, {}, /not the version that was announced/);
  await refuse({ runningTeam: null }, {}, /not a signed macOS app/);
  await refuse({}, { failCopy: true }, /could not be copied/);
});

test('macOS: if the installed app does not verify, the old one is put back', async t => {
  const m = fakeMac(t, { failAfterSwap: true });
  await assert.rejects(installMac({ zip: m.zip, runningApp: m.running, runningTeam: 'ABCDE12345', version: '2.1.0', current: '2.0.0', run: m.run }), /broken|did not verify|not valid/);
  assert.equal(m.marker(), 'old');
  assert.equal(existsSync(m.running + '.old'), false);
});

test('Windows: the installer starts only with the same publisher as the running app', async () => {
  const run = subject => async () => ({ stdout: JSON.stringify({ Status: 'Valid', Subject: subject }), stderr: '' });
  const started = [];
  const start = (file, args, options) => { started.push({ file, args, options }); return { on() {}, unref() {} }; };
  await installWindows({ installer: 'C:\\t\\AgentSutra-2.1.0-win-x64.exe', runningSubject: 'CN=Example', run: run('CN=Example'), start });
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].args, []);
  await assert.rejects(installWindows({ installer: 'a.exe', runningSubject: 'CN=Example', run: run('CN=Example Evil'), start }), /different publisher/);
  await assert.rejects(installWindows({ installer: 'a.exe', runningSubject: 'CN=Example', run: async () => ({ stdout: '{"Status":"NotSigned","Subject":null}', stderr: '' }), start }), /valid signature/);
  await assert.rejects(installWindows({ installer: 'a.exe', runningSubject: null, run: run('CN=Example'), start }), /not a signed Windows app/);
  assert.equal(started.length, 1, 'nothing else was started');
});
