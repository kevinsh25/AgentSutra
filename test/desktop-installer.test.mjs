// The install path of signed desktop builds, with no Electron, no network and no real codesign or PowerShell.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { MAX_ASSET, appBundle, assetName, bundleVersion, downloadUrl, downloadVerified, installMac, installWindows, macIdentity, macRequirement, parseAuthenticode,
  parseSums, parseTeamIdentifier, planInstall, powershellPath, runningIdentity, sameSigner, sameWinSigner, tagFromReleaseUrl, winIdentity, windowsVersionMatches,
  withCleanup } from '../desktop/installer.mjs';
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

test('a write error rejects, removes the partial file and does not hang', async t => {
  const dir = tempDir(t);
  const failing = (file) => {
    writeFileSync(file, 'partial');
    return new Writable({ write(chunk, encoding, done) { done(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })); } });
  };
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir, fetchImpl: github(), createWrite: failing }), /no space left/);
  assert.equal(existsSync(join(dir, NAME)), false);
  // the real stream too: the file name is taken by a folder, so the open fails (an error event on the stream)
  const blocked = tempDir(t);
  mkdirSync(join(blocked, NAME));
  await assert.rejects(downloadVerified({ tag: 'v2.1.0', name: NAME, dir: blocked, fetchImpl: github() }));
});

// ---- signatures
const TEAM = 'ABCDE12345';
const REQ = team => 'anchor apple generic and identifier "io.github.kevinsh25.agentsutra" and certificate leaf[subject.OU] = "' + team + '" and ' +
  'certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
const CODESIGN_OK = 'Executable=/Applications/AgentSutra.app/Contents/MacOS/AgentSutra\nIdentifier=io.github.kevinsh25.agentsutra\nAuthority=Developer ID Application: Example (ABCDE12345)\nTeamIdentifier=ABCDE12345\n';

test('the macOS requirement is built from constants and a checked team id only', () => {
  assert.equal(macRequirement(TEAM), REQ(TEAM));
  for (const bad of ['', 'abcde12345', 'ABCDE1234', 'ABCDE123456', 'ABCDE12345" or anchor apple', 'ABCDE1234\n', null, undefined, 5])
    assert.throws(() => macRequirement(bad), /team identifier is not valid/, String(bad));
});

test('codesign display output is read strictly: one anchored TeamIdentifier line of ten capitals or digits', () => {
  assert.equal(parseTeamIdentifier(CODESIGN_OK), TEAM);
  assert.equal(parseTeamIdentifier('Signature=adhoc\nTeamIdentifier=not set\n'), null);
  assert.equal(parseTeamIdentifier('TeamIdentifier=lowercase1\n'), null);
  assert.equal(parseTeamIdentifier('TeamIdentifier=ABCDE12345 \n'), null);
  assert.equal(parseTeamIdentifier('  TeamIdentifier=ABCDE12345\n'), null);
  assert.equal(parseTeamIdentifier(''), null);
  // a path with a newline in it puts a second TeamIdentifier line into the output: refused, whichever comes first
  assert.equal(parseTeamIdentifier('Executable=/x\nTeamIdentifier=ABCDE12345/Contents\nTeamIdentifier=EVIL123456\n'), null);
  assert.equal(parseTeamIdentifier('Executable=/x\nTeamIdentifier=ABCDE12345\nIdentifier=a\nTeamIdentifier=ABCDE12345\n'), null);
  assert.equal(appBundle('/Applications/AgentSutra.app/Contents/MacOS/AgentSutra'), '/Applications/AgentSutra.app');
  assert.equal(appBundle('/usr/local/bin/electron'), null);
  assert.equal(sameSigner(TEAM, TEAM), true);
  assert.equal(sameSigner(TEAM, 'OTHER12345'), false);
  assert.equal(sameSigner(null, null), false);
  assert.equal(sameSigner('', ''), false);
});

// A fake codesign that checks what it is called with. `bundles` maps a path to the team it is really signed by.
function codesign({ teams, display = CODESIGN_OK, calls = [] }) {
  const run = async (command, args) => {
    calls.push({ command, args });
    assert.equal(command, '/usr/bin/codesign');
    const path = args.at(-1);
    if (args[0] === '-dv') { assert.deepEqual(args, ['-dv', '--verbose=4', path]); return { stdout: '', stderr: display }; }
    assert.deepEqual(args.slice(0, 3), ['--verify', '--deep', '--strict']);
    assert.equal(args.length, 5);
    assert.match(args[3], /^-R=/);
    const req = args[3].slice(3);
    const team = teams[path];
    if (!team) throw new Error('not signed');
    // a real codesign evaluates the requirement against the bundle's certificate: so does this fake
    if (req !== REQ(team)) throw new Error('code failed to satisfy specified code requirement(s)');
    return { stdout: '', stderr: '' };
  };
  return run;
}

test('macIdentity reads the running team, then verifies the running app against the requirement built from it', async () => {
  const calls = [];
  assert.equal(await macIdentity('/A.app', codesign({ teams: { '/A.app': TEAM }, calls })), TEAM);
  assert.deepEqual(calls.map(c => c.args[0]), ['-dv', '--verify']);
  assert.equal(calls[1].args[3], '-R=' + REQ(TEAM));
  await assert.rejects(macIdentity('/A.app', codesign({ teams: {} })), /not valid/);                       // a self-signed or ad-hoc app
  await assert.rejects(macIdentity('/A.app', codesign({ teams: { '/A.app': 'OTHER12345' } })), /not valid/); // output names a team the certificate does not have
  await assert.rejects(macIdentity('/A.app', codesign({ teams: { '/A.app': TEAM }, display: 'Signature=adhoc\nTeamIdentifier=not set\n' })), /not signed by an Apple/);
  await assert.rejects(macIdentity('/A.app', codesign({ teams: { '/A.app': TEAM }, display: 'Executable=/x\nTeamIdentifier=EVIL123456\n' + CODESIGN_OK })), /not signed by an Apple/);
  await assert.rejects(macIdentity('/A\n.app', codesign({ teams: {} })), /not a usable name/);
});

const WIN_RUNNING = { subject: 'CN=Example', issuer: 'CN=Example CA', key: 'a'.repeat(64) };
const winJson = (extra = {}) => JSON.stringify({ Status: 'Valid', Subject: 'CN=Example', Issuer: 'CN=Example CA', Key: 'a'.repeat(64), ProductVersion: '2.1.0', FileVersion: '2.1.0', ...extra });

test('Authenticode output is read strictly', () => {
  assert.deepEqual(parseAuthenticode(winJson()), { subject: 'CN=Example', issuer: 'CN=Example CA', key: 'a'.repeat(64), productVersion: '2.1.0', fileVersion: '2.1.0' });
  for (const bad of ['{"Status":"NotSigned","Subject":null}', winJson({ Status: 'HashMismatch' }), winJson({ Status: 'UnknownError' }), winJson({ Subject: '' }), winJson({ Issuer: null }),
    winJson({ Key: null }), winJson({ Key: 'A'.repeat(64) }), winJson({ Key: 'a'.repeat(63) }), winJson({ Subject: 'CN=x\nY' }), 'garbage', ''])
    assert.equal(parseAuthenticode(bad), null, bad);
  assert.equal(parseAuthenticode(winJson({ ProductVersion: null })).productVersion, null);
});

test('powershell is started by its full path under System32, with no profile and no prompts', async () => {
  assert.equal(powershellPath({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(powershellPath({ SystemRoot: 'relative' }), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(powershellPath({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  let seen;
  const run = async (command, args, options) => { seen = { command, args, options }; return { stdout: winJson(), stderr: '' }; };
  const identity = await winIdentity('C:\\x y\\a.exe', run, { SystemRoot: 'C:\\Windows' });
  assert.equal(seen.command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(seen.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(seen.options.env.AGENTSUTRA_FILE, 'C:\\x y\\a.exe');
  assert.ok(!seen.args.join(' ').includes('x y'), 'the path is not part of the script text');
  assert.match(seen.args[3], /GetPublicKey/); assert.match(seen.args[3], /VersionInfo/); assert.match(seen.args[3], /Issuer/);
  assert.equal(identity.subject, 'CN=Example');
  await assert.rejects(winIdentity('a.exe', async () => ({ stdout: '{"Status":"NotSigned","Subject":null}', stderr: '' })), /valid signature/);
  await assert.rejects(winIdentity('a.exe', async () => { throw new Error('no powershell'); }), /could not be checked/);
  await assert.rejects(winIdentity('a\r.exe', run), /not a usable name/);
});

test('Windows version fields must carry exactly the announced version', () => {
  const ok = (version, productVersion, fileVersion) => windowsVersionMatches(version, { productVersion, fileVersion });
  assert.equal(ok('2.1.0', '2.1.0', '2.1.0'), true);
  assert.equal(ok('2.1.0-beta.1', '2.1.0-beta.1', '2.1.0-beta.1'), true);   // electron-builder writes the full string
  assert.equal(ok('2.1.0', '2.1.0', '2.1.0.17'), true);                     // FileVersion gains the build number when one is set
  for (const [v, p, f] of [['2.1.0', '2.0.0', '2.0.0'], ['2.1.0', '2.1.0.0', '2.1.0.0'], ['2.1.0', null, '2.1.0'], ['2.1.0', '2.1.0', null], ['2.1.0', '', ''],
    ['2.1.0', '2.1.0', '2.0.0'], ['2.1.0', '2.1.0', '2.1.0.x'], ['2.1.0', '2.1.0', '2.1.0-rc.1'], ['2.1.0-beta.1', '2.1.0', '2.1.0'], ['2.1.0', '2.1.0-beta.1', '2.1.0-beta.1'],
    ['v2.1.0', 'v2.1.0', 'v2.1.0'], ['junk', 'junk', 'junk']])
    assert.equal(ok(v, p, f), false, [v, p, f].join(' | '));
});

test('a running build is "signed" only when its signature checks out; on any doubt it is not', async () => {
  const mac = '/Applications/AgentSutra.app/Contents/MacOS/AgentSutra';
  const good = codesign({ teams: { '/Applications/AgentSutra.app': TEAM } });
  assert.equal(await runningIdentity({ platform: 'darwin', execPath: mac, run: good }), TEAM);
  assert.equal(await runningIdentity({ platform: 'darwin', execPath: mac, run: async () => { throw new Error('unsigned'); } }), null);
  assert.equal(await runningIdentity({ platform: 'darwin', execPath: '/x/electron', run: good }), null);
  assert.equal(await runningIdentity({ platform: 'linux', execPath: '/x/agentsutra', run: good }), null);
  assert.equal(await runningIdentity({ platform: 'win32', execPath: 'C:\\a.exe', run: async () => ({ stdout: '{"Status":"NotSigned","Subject":null}', stderr: '' }) }), null);
  assert.deepEqual(await runningIdentity({ platform: 'win32', execPath: 'C:\\a.exe', run: async () => ({ stdout: winJson(), stderr: '' }) }), WIN_RUNNING);
});

test('Windows signers are the same only with the same subject, issuer and key', () => {
  assert.equal(sameWinSigner(WIN_RUNNING, { ...WIN_RUNNING }), true);
  for (const change of [{ subject: 'CN=Other' }, { issuer: 'CN=Other CA' }, { key: 'b'.repeat(64) }]) assert.equal(sameWinSigner(WIN_RUNNING, { ...WIN_RUNNING, ...change }), false);
  assert.equal(sameWinSigner(null, null), false);
  assert.equal(sameWinSigner({}, {}), false);
});

// ---- installing
// A fake ditto, codesign and plutil that work on folders, so the real renames happen. Each fake checks its arguments.
function fakeMac(t, { newTeam = TEAM, plistVersion = '2.1.0', failCopy = false, failAfterSwap = false, entries, symlinkApp = false, plutilFails = false, display } = {}) {
  const dir = tempDir(t, 'sutra-install-');
  const apps = join(dir, 'Applications'), dl = join(dir, 'dl');
  mkdirSync(apps, { recursive: true }); mkdirSync(dl, { recursive: true });
  const running = join(apps, 'AgentSutra.app');
  mkdirSync(join(running, 'Contents'), { recursive: true });
  writeFileSync(join(running, 'Contents', 'marker'), 'old');
  writeFileSync(join(running, 'Contents', 'team'), TEAM);
  writeFileSync(join(running, 'Contents', 'version'), '2.0.0');
  const zip = join(dl, NAME);
  writeFileSync(zip, 'zip');
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === '/usr/bin/ditto' && args[0] === '-x') {
      assert.deepEqual(args.slice(0, 3), ['-x', '-k', zip]);
      for (const name of entries ?? ['AgentSutra.app']) {
        const app = join(args[3], name);
        if (symlinkApp) { mkdirSync(join(dir, 'elsewhere', 'Contents'), { recursive: true }); symlinkSync(join(dir, 'elsewhere'), app); continue; }
        mkdirSync(join(app, 'Contents'), { recursive: true });
        writeFileSync(join(app, 'Contents', 'marker'), 'new');
        writeFileSync(join(app, 'Contents', 'team'), newTeam);
        writeFileSync(join(app, 'Contents', 'version'), plistVersion);
      }
      return { stdout: '', stderr: '' };
    }
    if (command === '/usr/bin/ditto') {
      if (failCopy) throw new Error('permission denied');
      cpSync(args[0], args[1], { recursive: true });
      return { stdout: '', stderr: '' };
    }
    if (command === '/usr/bin/plutil') {
      assert.deepEqual(args.slice(0, 5), ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-']);
      assert.ok(args[5].endsWith(join('Contents', 'Info.plist')));
      if (plutilFails) throw new Error('could not extract');
      return { stdout: readFileSync(join(args[5], '..', 'version'), 'utf8') + '\n', stderr: '' };
    }
    assert.equal(command, '/usr/bin/codesign');
    const path = args.at(-1);
    if (args[0] === '-dv') return { stdout: '', stderr: display ?? 'TeamIdentifier=' + readFileSync(join(path, 'Contents', 'team'), 'utf8') + '\n' };
    const marker = readFileSync(join(path, 'Contents', 'marker'), 'utf8');
    if (failAfterSwap && marker === 'new' && path === running) throw new Error('broken');
    assert.deepEqual(args.slice(0, 3), ['--verify', '--deep', '--strict']);
    assert.equal(args[3], '-R=' + REQ(TEAM), 'the requirement holds the running app\'s team and nothing from the download');
    // the certificate is the bundle's real team, whatever its own display text says
    if (readFileSync(join(path, 'Contents', 'team'), 'utf8') !== TEAM) throw new Error('code failed to satisfy specified code requirement(s)');
    return { stdout: '', stderr: '' };
  };
  const install = (options = {}) => installMac({ zip, runningApp: running, runningTeam: TEAM, version: '2.1.0', current: '2.0.0', run, ...options });
  return { dir, dl, running, zip, run, calls, install, marker: () => readFileSync(join(running, 'Contents', 'marker'), 'utf8') };
}

test('macOS: the same team and the announced version replace the running app', async t => {
  const m = fakeMac(t);
  const result = await withCleanup(m.dl, () => m.install());
  assert.equal(result, m.running);
  assert.equal(m.marker(), 'new');
  assert.equal(existsSync(m.running + '.old'), false);
  assert.equal(existsSync(m.running + '.new'), false);
  assert.equal(existsSync(m.dl), false, 'the temp folder is gone after a success');
  assert.equal(m.calls.filter(c => c.args[0] === '-dv').length, 0, 'the display output of a download is never read');
  assert.equal(m.calls.filter(c => c.args[0] === '--verify').length, 2, 'verified before and after the swap');
});

test('macOS: a crafted bundle whose display output names our team is still refused', async t => {
  // This bundle is signed by someone else, but the Executable= line of codesign's display output carries a newline and a
  // TeamIdentifier= line for our team. The display output is never used, and the requirement names our team.
  const m = fakeMac(t, { newTeam: 'EVIL123456', display: 'Executable=/x\nTeamIdentifier=ABCDE12345/Contents/MacOS/AgentSutra\nTeamIdentifier=ABCDE12345\n' });
  await assert.rejects(withCleanup(m.dl, () => m.install()), /not valid|different Developer ID team/);
  assert.equal(m.marker(), 'old');
  assert.equal(existsSync(m.dl), false);
});

test('macOS: refusals leave the app untouched and remove the temp folder', async t => {
  const refuse = async (options, pattern, installOptions) => {
    const m = fakeMac(t, options);
    await assert.rejects(withCleanup(m.dl, () => m.install(installOptions)), pattern);
    assert.equal(m.marker(), 'old');
    assert.equal(existsSync(m.running + '.old'), false);
    assert.equal(existsSync(m.running + '.new'), false);
    assert.equal(existsSync(m.dl), false, 'the temp folder is gone: ' + pattern);
    return m;
  };
  await refuse({ newTeam: 'EVIL123456' }, /not valid/);
  await refuse({ plistVersion: '1.0.0' }, /not the version that was announced/);        // a replayed older build
  await refuse({}, /not the version that was announced/, { version: '2.1.0', current: '2.1.0' });
  await refuse({ plutilFails: true }, /version of the app could not be read/);           // no readable version: refused, not skipped
  await refuse({ plistVersion: '' }, /version of the app could not be read/);
  await refuse({ plistVersion: '2.1.0 ' }, /version of the app could not be read/);
  await refuse({ plistVersion: '2.1.0\nTeamIdentifier=x' }, /version of the app could not be read/);
  await refuse({}, /not a signed macOS app/, { runningTeam: null });
  await refuse({}, /team identifier is not valid/, { runningTeam: 'abc' });
  await refuse({ failCopy: true }, /could not be copied/);
  await refuse({ entries: ['Other.app'] }, /exactly AgentSutra\.app/);
  await refuse({ entries: ['AgentSutra.app', 'Other.app'] }, /exactly AgentSutra\.app/);
  await refuse({ entries: ['AgentSutra.app', '__MACOSX'] }, /exactly AgentSutra\.app/);
  await refuse({ entries: ['agentsutra.app'] }, /exactly AgentSutra\.app/);
  await refuse({ entries: [] }, /exactly AgentSutra\.app/);
  // Windows cannot make a folder whose name has a line break, so the test's own fake archive cannot hold this one there.
  if (process.platform !== 'win32') await refuse({ entries: ['AgentSutra.app\nTeamIdentifier=ABCDE12345.app'] }, /exactly AgentSutra\.app/);
});

test('macOS: a symlink named AgentSutra.app is refused', { skip: process.platform === 'win32' && 'creating symlinks needs a privilege on Windows' }, async t => {
  const m = fakeMac(t, { symlinkApp: true });
  await assert.rejects(withCleanup(m.dl, () => m.install()), /not a plain folder/);
  assert.equal(m.marker(), 'old');
  assert.equal(existsSync(m.dl), false);
  assert.equal(m.calls.filter(c => c.command === '/usr/bin/codesign').length, 0, 'nothing was verified or read through the link');
});

test('macOS: if the installed app does not verify, the old one is put back', async t => {
  const m = fakeMac(t, { failAfterSwap: true });
  await assert.rejects(withCleanup(m.dl, () => m.install()), /not valid/);
  assert.equal(m.marker(), 'old');
  assert.equal(existsSync(m.running + '.old'), false);
  assert.equal(existsSync(m.dl), false);
});

test('bundleVersion wants one clean version on stdout', async () => {
  const run = out => async () => ({ stdout: out, stderr: '' });
  assert.equal(await bundleVersion('/A.app', run('2.1.0-beta.1\n')), '2.1.0-beta.1');
  for (const bad of ['', '\n', 'v2.1.0\n', '2.1\n', '2.1.0\n2.2.0\n', ' 2.1.0\n', '2.1.0 \n', '2.1.0<x>\n'])
    await assert.rejects(bundleVersion('/A.app', run(bad)), /could not be read/, JSON.stringify(bad));
});

test('Windows: the installer starts only with the same publisher certificate and the announced version', async t => {
  const run = (extra = {}) => async () => ({ stdout: winJson(extra), stderr: '' });
  const started = [];
  const start = (file, args, options) => { started.push({ file, args, options }); return { on() {}, unref() {} }; };
  const go = (extra, options = {}) => installWindows({ installer: 'C:\\t\\AgentSutra-2.1.0-win-x64.exe', running: WIN_RUNNING, version: '2.1.0', run: run(extra), start, ...options });
  await go({});
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].args, []);
  await assert.rejects(go({ Subject: 'CN=Example Evil' }), /not signed by the same publisher/);
  await assert.rejects(go({ Issuer: 'CN=Some Other Root' }), /not signed by the same publisher/);       // a certificate from any other authority
  await assert.rejects(go({ Key: 'b'.repeat(64) }), /not signed by the same publisher/);                  // same names, different key
  await assert.rejects(go({ ProductVersion: '2.0.0', FileVersion: '2.0.0' }), /not the version that was announced/);   // an older genuine installer
  await assert.rejects(go({ ProductVersion: null }), /not the version that was announced/);
  await assert.rejects(go({ ProductVersion: '' }), /not the version that was announced/);
  await assert.rejects(go({ FileVersion: null }), /not the version that was announced/);
  await assert.rejects(go({ Status: 'NotSigned' }), /valid signature/);
  await assert.rejects(go({}, { running: null }), /not a signed Windows app/);
  await assert.rejects(go({}, { running: { subject: 'CN=Example' } }), /not a signed Windows app/);
  assert.equal(started.length, 1, 'nothing else was started');
  // the temp folder: removed after every refusal, kept only after the installer was started
  for (const extra of [{ Subject: 'CN=Evil' }, { ProductVersion: '1.0.0', FileVersion: '1.0.0' }, { ProductVersion: null }]) {
    const dir = tempDir(t, 'sutra-win-');
    writeFileSync(join(dir, 'a.exe'), 'x');
    await assert.rejects(withCleanup(dir, async keep => { await go(extra); keep(); }));
    assert.equal(existsSync(dir), false, JSON.stringify(extra));
  }
  const dir = tempDir(t, 'sutra-win-');
  writeFileSync(join(dir, 'a.exe'), 'x');
  await withCleanup(dir, async keep => { await go({}); keep(); });
  assert.equal(existsSync(dir), true, 'the folder stays for the installer that was started');
  assert.equal(started.length, 2);
});
