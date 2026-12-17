// Download-and-install for signed desktop builds. No Electron imports, so the root tests can run it.
//
// It is used only after the person clicked "Download and install", only by a build that is itself signed,
// and only for a release of this repository that is newer than the running one. The file comes from the
// GitHub release over https, its SHA-256 must match the SHA256SUMS file of the same release, and the
// platform's signature check must pass: on macOS the downloaded app must satisfy a designated requirement
// (Developer ID, this app's identifier, the running app's team) that codesign itself evaluates, on Windows the
// installer's Authenticode signature must be valid, come from the same certificate issuer and key as the running
// program, and carry the announced version. Anything else is refused and nothing is installed. Nothing in the
// downloaded files is ever parsed to decide who signed them, and none of it goes into a requirement.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { REPO, compareVersions, parseVersion } from './updates.mjs';

export const SUMS_NAME = 'SHA256SUMS';
export const MAX_ASSET = 800 * 1024 * 1024;
export const MAX_SUMS = 1024 * 1024;
export const MAX_REDIRECTS = 5;
const ASSET_TIMEOUT_MS = 20 * 60 * 1000;
const SUMS_TIMEOUT_MS = 30 * 1000;
// GitHub answers a release download with a redirect to its own storage. These are the only hosts it may name.
const CDN_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const ASSET = /^AgentSutra-[A-Za-z0-9._+-]+-(?:mac-(?:x64|arm64)\.zip|win-x64\.exe)$/;

const fail = message => { throw new Error(message); };

// ---- what to download

// The file name electron-builder gives this platform (see artifactName in electron-builder.yml), or null.
export function assetName({ version, platform, arch }) {
  if (!parseVersion(version) || /^v/.test(version)) return null;
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) return 'AgentSutra-' + version + '-mac-' + arch + '.zip';
  if (platform === 'win32' && arch === 'x64') return 'AgentSutra-' + version + '-win-x64.exe';
  return null;
}

export function tagFromReleaseUrl(url) {
  const prefix = 'https://github.com/' + REPO + '/releases/tag/';
  const tag = typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : '';
  return TAG.test(tag) && !tag.includes('..') ? tag : null;
}

export function downloadUrl(tag, name) {
  if (!TAG.test(tag) || tag.includes('..')) fail('the release tag is not valid');
  if (name !== SUMS_NAME && !ASSET.test(name)) fail('the file name is not one of this app\'s release files');
  return 'https://github.com/' + REPO + '/releases/download/' + tag + '/' + name;
}

// Decides whether this running app may offer an install at all. `signed` is what runningIdentity found.
export function planInstall({ current, release, packaged, signed, platform, arch }) {
  if (!packaged) return { ok: false, reason: 'this copy runs from source, not from an installed app' };
  if (!signed) return { ok: false, reason: 'this build is not signed, so it cannot check that an update comes from the same publisher' };
  if (!release || !parseVersion(release.version) || !parseVersion(current)) return { ok: false, reason: 'there is no valid version to install' };
  if (compareVersions(release.version, current) <= 0) return { ok: false, reason: 'the release is not newer than the running version' };
  const tag = tagFromReleaseUrl(release.url);
  if (!tag) return { ok: false, reason: 'the release is not one of this repository\'s releases' };
  const name = assetName({ version: release.version, platform, arch });
  if (!name) return { ok: false, reason: 'automatic installs are not offered on this system; download the release by hand' };
  return { ok: true, tag, name, version: release.version };
}

// ---- download and hash

export function parseSums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *]?([^\s/\\]+)$/.exec(line.trim());
    if (match && !sums.has(match[2])) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

// One GET that follows redirects by hand, so every hop is checked.
async function guardedGet(url, fetchImpl, timeoutMs) {
  let current = url;
  if (!current.startsWith('https://github.com/' + REPO + '/releases/download/')) fail('refusing to download from another address');
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || !CDN_HOSTS.has(u.hostname)) fail('refusing to download from ' + u.hostname);
    let response;
    try {
      response = await fetchImpl(current, { method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { 'User-Agent': 'AgentSutra-desktop' }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      fail(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'the download took too long' : 'the network was not reachable');
    }
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('location');
      if (!next) fail('GitHub sent a redirect with no address');
      current = new URL(next, current).href;
      continue;
    }
    if (response.status === 404) fail('the release has no such file (' + current.split('/').pop() + ')');
    if (!response.ok) fail('GitHub answered with status ' + response.status);
    return response;
  }
  return fail('too many redirects');
}

async function readText(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > limit) fail('the checksum file was too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Downloads `name` of release `tag` into `dir` and returns its path, only if its SHA-256 is the one in the
// release's SHA256SUMS. On any problem the partial file is removed.
export async function downloadVerified({ tag, name, dir, fetchImpl = globalThis.fetch, onProgress, createWrite = createWriteStream }) {
  const sumsText = await readText(await guardedGet(downloadUrl(tag, SUMS_NAME), fetchImpl, SUMS_TIMEOUT_MS), MAX_SUMS);
  const expected = parseSums(sumsText).get(name);
  if (!expected) fail('the release\'s ' + SUMS_NAME + ' file does not list ' + name);
  const response = await guardedGet(downloadUrl(tag, name), fetchImpl, ASSET_TIMEOUT_MS);
  const total = Number(response.headers.get('content-length'));
  if (total > MAX_ASSET) fail('the file is larger than the limit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  const hash = createHash('sha256');
  let size = 0;
  // One pipeline, so an error anywhere (network, the size cap, the disk) rejects once and closes every stream.
  const measure = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > MAX_ASSET) return done(new Error('the file is larger than the limit'));
      hash.update(chunk);
      if (onProgress && total > 0) onProgress(Math.min(1, size / total));
      done(null, chunk);
    }
  });
  try {
    await pipeline(Readable.from(response.body ?? []), measure, createWrite(file, { flags: 'wx', mode: 0o600 }));
    const actual = hash.digest('hex');
    if (actual !== expected) fail('the downloaded file does not match the checksum in ' + SUMS_NAME + '; it was deleted');
    return { file, sha256: actual };
  } catch (error) {
    if (error?.code !== 'EEXIST') rmSync(file, { force: true });   // a file that was already there is not ours to delete
    throw error;
  }
}

// Runs `work` and removes `dir` afterwards, on every path, unless `work` called keep() (the Windows installer runs
// from that folder after the app quits).
export async function withCleanup(dir, work) {
  let kept = false;
  try { return await work(() => { kept = true; }); }
  finally { if (!kept) rmSync(dir, { recursive: true, force: true }); }
}


// ---- signatures
// Nothing here has been run against a real signed build, a real `codesign` or a real Authenticode signature
// (see docs/desktop.md). Every check therefore fails closed: an answer that is missing, odd or ambiguous is a refusal.

export const defaultRun = (command, args, { env } = {}) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, ...env }, windowsHide: true }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }));
    else resolve({ stdout, stderr });
  });
});

export const BUNDLE_ID = 'io.github.kevinsh25.agentsutra';   // appId in electron-builder.yml
export const APP_DIR = 'AgentSutra.app';                       // productName + .app
const TEAM = /^[A-Z0-9]{10}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const noControl = (value, what) => { if (typeof value !== 'string' || !value || CONTROL.test(value)) fail(what + ' is not a usable name'); return value; };

// The one rule a macOS app must satisfy, written by us from the running app's team id (checked for shape first) and
// constants. Nothing from a downloaded file can reach it. "Developer ID Application" means a certificate issued
// through Apple's Developer ID intermediate (extension 1.2.840.113635.100.6.2.6) with the Developer ID Application
// leaf marker (1.2.840.113635.100.6.1.13); `anchor apple generic` ties the chain to Apple's root.
export function macRequirement(teamId) {
  if (typeof teamId !== 'string' || !TEAM.test(teamId)) fail('the team identifier is not valid');
  return 'anchor apple generic and identifier "' + BUNDLE_ID + '" and certificate leaf[subject.OU] = "' + teamId + '" and ' +
    'certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
}

// codesign evaluates the requirement itself; we only read its exit status.
async function verifyMac(appPath, teamId, run) {
  noControl(appPath, 'the app\'s path');
  if (!isAbsolute(appPath)) fail('the app\'s path is not absolute');   // on a Mac, the only place this runs, that means it starts with /
  try { await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R=' + macRequirement(teamId), appPath]); }
  catch { fail('the app\'s code signature is not valid, or it is not signed by the same Developer ID team as the running app'); }
}

// The team id as `codesign -dv --verbose=4` prints it. Only used on the running app, never on a download, and the
// value is trusted only after the running app also passes the requirement built from it. Exactly one anchored line.
export function parseTeamIdentifier(text) {
  const lines = String(text).split('\n').map(line => /^TeamIdentifier=(.*)$/.exec(line)).filter(Boolean);
  return lines.length === 1 && TEAM.test(lines[0][1]) ? lines[0][1] : null;
}

// The bundle of a running macOS app, from the path of its program.
export const appBundle = execPath => /^(.*?\.app)\/Contents\//.exec(execPath)?.[1] ?? null;

// The team of a macOS app that is already running (trusted, but still read strictly and verified). Throws otherwise.
export async function macIdentity(appPath, run = defaultRun) {
  noControl(appPath, 'the app\'s path');
  let text;
  try { const r = await run('/usr/bin/codesign', ['-dv', '--verbose=4', appPath]); text = r.stderr + '\n' + r.stdout; }
  catch { fail('the app\'s code signature could not be read'); }
  const teamId = parseTeamIdentifier(text);
  if (!teamId) fail('the app is not signed by an Apple developer team');
  await verifyMac(appPath, teamId, run);
  return teamId;
}

const HEX64 = /^[0-9a-f]{64}$/;
const clean = value => typeof value === 'string' && value.trim() && !CONTROL.test(value) ? value.trim() : null;

// What the PowerShell script below prints. Null unless the signature is valid and the signer is fully described.
export function parseAuthenticode(output) {
  let data;
  try { data = JSON.parse(String(output).trim()); } catch { return null; }
  if (!data || data.Status !== 'Valid') return null;
  const subject = clean(data.Subject), issuer = clean(data.Issuer);
  const key = typeof data.Key === 'string' && HEX64.test(data.Key) ? data.Key : null;
  if (!subject || !issuer || !key) return null;
  return { subject, issuer, key, productVersion: typeof data.ProductVersion === 'string' ? data.ProductVersion : null, fileVersion: typeof data.FileVersion === 'string' ? data.FileVersion : null };
}

// PowerShell by its full path, the way core/proc.mjs finds system tools, so a file in the current folder cannot stand in.
export function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.SYSTEMROOT;
  const base = typeof root === 'string' && win32.isAbsolute(root) && !CONTROL.test(root) ? root : 'C:\\Windows';
  return win32.join(base, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

const WIN_SCRIPT = [
  '$f = $env:AGENTSUTRA_FILE',
  '$s = Get-AuthenticodeSignature -LiteralPath $f',
  '$c = $s.SignerCertificate',
  '$v = (Get-Item -LiteralPath $f).VersionInfo',
  '$k = $null',
  'if ($c) { $k = ([System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash($c.GetPublicKey())) -replace "-", "").ToLowerInvariant() }',
  '[pscustomobject]@{ Status = $s.Status.ToString(); Subject = if ($c) { $c.Subject } else { $null }; Issuer = if ($c) { $c.Issuer } else { $null }; Key = $k; ' +
    'ProductVersion = $v.ProductVersion; FileVersion = $v.FileVersion } | ConvertTo-Json -Compress'
].join('; ');

// The signer (subject, issuer, SHA-256 of the public key) and version fields of a Windows program or installer. The
// signature must be valid. Throws when it is not.
export async function winIdentity(file, run = defaultRun, env = process.env) {
  noControl(file, 'the file\'s path');
  let result;
  try { result = await run(powershellPath(env), ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT], { env: { AGENTSUTRA_FILE: file } }); }
  catch { fail('the signature could not be checked'); }
  const identity = parseAuthenticode(result.stdout);
  if (!identity) fail('the file does not have a valid signature');
  return identity;
}

// electron-builder (app-builder-lib 26.x, NsisTarget.computeVersionKey) writes the full version, prerelease included,
// as the ProductVersion string, and as FileVersion the same version, with ".<BUILD_NUMBER>" when that is set.
// The numeric fixed fields cannot hold a prerelease, so they are not used. Anything else is refused.
export function windowsVersionMatches(announced, { productVersion, fileVersion }) {
  if (!parseVersion(announced) || /^v/.test(announced)) return false;
  if (productVersion !== announced) return false;
  return fileVersion === announced || (typeof fileVersion === 'string' && fileVersion.startsWith(announced + '.') && /^\d{1,9}$/.test(fileVersion.slice(announced.length + 1)));
}

const signerOf = ({ subject, issuer, key }) => ({ subject, issuer, key });
export const sameWinSigner = (a, b) => !!a && !!b && !!a.subject && !!a.issuer && !!a.key && a.subject === b.subject && a.issuer === b.issuer && a.key === b.key;

// What the running app is signed with, or null for an unsigned or unreadable build. Never throws.
// macOS: the team id (string). Windows: { subject, issuer, key }.
export async function runningIdentity({ platform, execPath, run = defaultRun }) {
  try {
    if (platform === 'darwin') { const bundle = appBundle(execPath); return bundle ? await macIdentity(bundle, run) : null; }
    if (platform === 'win32') return signerOf(await winIdentity(execPath, run));
  } catch { /* unsigned, or the check could not run: treated as unsigned */ }
  return null;
}

export const sameSigner = (running, candidate) => typeof running === 'string' && running.length > 0 && running === candidate;

// ---- installing

// CFBundleShortVersionString of an app, read by plutil (which also reads binary plists). Throws when it cannot be read.
export async function bundleVersion(appPath, run = defaultRun) {
  let out;
  try { out = (await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(appPath, 'Contents', 'Info.plist')])).stdout; }
  catch { fail('the version of the app could not be read'); }
  const value = String(out).replace(/\r?\n$/, '');
  if (!/^[0-9A-Za-z.+-]{1,100}$/.test(value) || /^v/.test(value) || !parseVersion(value)) fail('the version of the app could not be read');
  return value;
}

// Unpacks the zip, checks the app inside against the requirement built from the running app's team, and swaps it in
// for the running bundle. The old bundle is kept until the new one verifies, and put back if anything fails.
export async function installMac({ zip, runningApp, runningTeam, version, current, run = defaultRun }) {
  if (!runningApp || !runningTeam) fail('the running app is not a signed macOS app');
  macRequirement(runningTeam);
  noControl(zip, 'the download\'s path'); noControl(runningApp, 'the running app\'s path');
  const unpacked = join(dirname(zip), 'unpacked');
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(unpacked, { recursive: true, mode: 0o700 });
  await run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]).catch(() => fail('the download could not be unpacked'));
  const entries = readdirSync(unpacked);
  if (entries.length !== 1 || entries[0] !== APP_DIR) fail('the download does not hold exactly ' + APP_DIR + ' and nothing else');
  const fresh = join(unpacked, APP_DIR);
  const info = lstatSync(fresh);
  if (info.isSymbolicLink() || !info.isDirectory()) fail('the download\'s ' + APP_DIR + ' is not a plain folder');
  await verifyMac(fresh, runningTeam, run);
  const found = await bundleVersion(fresh, run);
  if (found !== version || compareVersions(found, current) <= 0) fail('the downloaded app is not the version that was announced');
  const staged = runningApp + '.new', backup = runningApp + '.old';
  rmSync(staged, { recursive: true, force: true });
  rmSync(backup, { recursive: true, force: true });
  try { await run('/usr/bin/ditto', [fresh, staged]); }
  catch { rmSync(staged, { recursive: true, force: true }); fail('the app could not be copied next to the old one; it may be in a folder you cannot write to. Download the release by hand'); }
  let moved = false;
  try {
    renameSync(runningApp, backup);
    moved = true;
    renameSync(staged, runningApp);
    await verifyMac(runningApp, runningTeam, run);
    if (await bundleVersion(runningApp, run) !== version) fail('the installed app is not the announced version');
  } catch (error) {
    if (moved) { rmSync(runningApp, { recursive: true, force: true }); renameSync(backup, runningApp); }
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
  rmSync(unpacked, { recursive: true, force: true });
  return runningApp;
}

// Checks the installer's signature, signer and version against the running program and the announced version, then
// starts it. The caller quits the app.
export async function installWindows({ installer, running, version, run = defaultRun, start = spawn }) {
  if (!running?.subject || !running.issuer || !running.key) fail('the running app is not a signed Windows app');
  const found = await winIdentity(installer, run);
  if (!sameWinSigner(running, found)) fail('the installer is not signed by the same publisher certificate (issuer and key) as the running app. If the certificate was renewed, download the release by hand');
  if (!windowsVersionMatches(version, found)) fail('the installer is not the version that was announced');
  const child = start(installer, [], { detached: true, stdio: 'ignore' });
  child.on?.('error', () => {});
  child.unref?.();
}
