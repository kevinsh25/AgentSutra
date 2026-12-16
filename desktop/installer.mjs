// Download-and-install for signed desktop builds. No Electron imports, so the root tests can run it.
//
// It is used only after the person clicked "Download and install", only by a build that is itself signed,
// and only for a release of this repository that is newer than the running one. The file comes from the
// GitHub release over https, its SHA-256 must match the SHA256SUMS file of the same release, and the
// platform's signature check must pass: on macOS the downloaded app must verify and carry the same Apple
// team as the running app, on Windows the installer's Authenticode signature must be valid and have the
// same subject as the running program. Anything else is refused and nothing is installed.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
export async function downloadVerified({ tag, name, dir, fetchImpl = globalThis.fetch, onProgress }) {
  const sumsText = await readText(await guardedGet(downloadUrl(tag, SUMS_NAME), fetchImpl, SUMS_TIMEOUT_MS), MAX_SUMS);
  const expected = parseSums(sumsText).get(name);
  if (!expected) fail('the release\'s ' + SUMS_NAME + ' file does not list ' + name);
  const response = await guardedGet(downloadUrl(tag, name), fetchImpl, ASSET_TIMEOUT_MS);
  const total = Number(response.headers.get('content-length'));
  if (total > MAX_ASSET) fail('the file is larger than the limit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  const hash = createHash('sha256');
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > MAX_ASSET) fail('the file is larger than the limit');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve));
      if (onProgress && total > 0) onProgress(Math.min(1, size / total));
    }
    await new Promise((resolve, reject) => { out.once('error', reject); out.end(resolve); });
    const actual = hash.digest('hex');
    if (actual !== expected) fail('the downloaded file does not match the checksum in ' + SUMS_NAME + '; it was deleted');
    return { file, sha256: actual };
  } catch (error) {
    out.destroy();
    rmSync(file, { force: true });
    throw error;
  }
}

// ---- signatures

export const defaultRun = (command, args, { env } = {}) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, ...env }, windowsHide: true }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }));
    else resolve({ stdout, stderr });
  });
});

// `codesign -dv --verbose=4` writes to stderr. A usable identity is a real team, not an ad-hoc signature.
export function parseCodesign(text) {
  const team = /^TeamIdentifier=(.+)$/m.exec(text)?.[1].trim();
  const adhoc = /^Signature=adhoc$/m.test(text);
  return { teamId: team && team !== 'not set' && /^[A-Z0-9]{10}$/.test(team) && !adhoc ? team : null };
}

// The bundle of a running macOS app, from the path of its program.
export const appBundle = execPath => /^(.*?\.app)\/Contents\//.exec(execPath)?.[1] ?? null;

// The signer of a macOS app: its signature must verify and name a real team. Throws when it does not.
export async function macIdentity(appPath, run = defaultRun) {
  try { await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]); }
  catch { fail('the app\'s code signature is not valid'); }
  let text;
  try { const r = await run('/usr/bin/codesign', ['-dv', '--verbose=4', appPath]); text = r.stderr + '\n' + r.stdout; }
  catch { fail('the app\'s code signature could not be read'); }
  const { teamId } = parseCodesign(text);
  if (!teamId) fail('the app is not signed by an Apple developer team');
  return teamId;
}

export function parseAuthenticode(text) {
  let data;
  try { data = JSON.parse(String(text).trim()); } catch { return { subject: null }; }
  const subject = data && data.Status === 'Valid' && typeof data.Subject === 'string' && data.Subject.trim() ? data.Subject.trim() : null;
  return { subject };
}

// The signer of a Windows program or installer: the signature must be valid. Throws when it is not.
export async function winIdentity(file, run = defaultRun) {
  const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:AGENTSUTRA_FILE; ' +
    '[pscustomobject]@{ Status = $s.Status.ToString(); Subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null } } | ConvertTo-Json -Compress';
  let result;
  try { result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env: { AGENTSUTRA_FILE: file } }); }
  catch { fail('the signature could not be checked'); }
  const { subject } = parseAuthenticode(result.stdout);
  if (!subject) fail('the file does not have a valid signature');
  return subject;
}

// What the running app is signed with, or null for an unsigned or unreadable build. Never throws.
export async function runningIdentity({ platform, execPath, run = defaultRun }) {
  try {
    if (platform === 'darwin') { const bundle = appBundle(execPath); return bundle ? await macIdentity(bundle, run) : null; }
    if (platform === 'win32') return await winIdentity(execPath, run);
  } catch { /* unsigned, or the check could not run: treated as unsigned */ }
  return null;
}

export const sameSigner = (running, candidate) => typeof running === 'string' && running.length > 0 && running === candidate;

// ---- installing

export function bundleVersion(appPath) {
  try {
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8'))?.[1] ?? null;
  } catch { return null; }
}

// Unpacks the zip, checks the app inside against the running one, and swaps it in for the running bundle.
// The old bundle is kept until the new one verifies, and put back if anything fails. Returns the bundle path.
export async function installMac({ zip, runningApp, runningTeam, version, current, run = defaultRun }) {
  if (!runningApp || !runningTeam) fail('the running app is not a signed macOS app');
  const unpacked = join(dirname(zip), 'unpacked');
  mkdirSync(unpacked, { recursive: true, mode: 0o700 });
  await run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]).catch(() => fail('the download could not be unpacked'));
  const apps = readdirSync(unpacked).filter(entry => entry.endsWith('.app'));
  if (apps.length !== 1) fail('the download does not hold exactly one app');
  const fresh = join(unpacked, apps[0]);
  const team = await macIdentity(fresh, run);
  if (!sameSigner(runningTeam, team)) fail('the downloaded app is signed by a different team than the running one');
  const found = bundleVersion(fresh);
  if (found && (found !== version || compareVersions(found, current) <= 0)) fail('the downloaded app is not the version that was announced');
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
    const after = await macIdentity(runningApp, run);
    if (!sameSigner(runningTeam, after)) fail('the installed app did not verify');
  } catch (error) {
    if (moved) { rmSync(runningApp, { recursive: true, force: true }); renameSync(backup, runningApp); }
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
  return runningApp;
}

// Checks the installer's signature against the running program's, then starts it. The caller quits the app.
export async function installWindows({ installer, runningSubject, run = defaultRun, start = spawn }) {
  if (!runningSubject) fail('the running app is not a signed Windows app');
  const subject = await winIdentity(installer, run);
  if (!sameSigner(runningSubject, subject)) fail('the installer is signed by a different publisher than the running app');
  const child = start(installer, [], { detached: true, stdio: 'ignore' });
  child.on?.('error', () => {});
  child.unref?.();
}
