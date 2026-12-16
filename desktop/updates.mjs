// Update check for the desktop app: version comparison, response parsing and the one request.
// No Electron imports, so the root tests can run it. The app only tells people a newer
// version exists; the builds are unsigned, so it never downloads or installs anything.
export const REPO = 'kevinsh25/AgentSutra';
const API = 'https://api.github.com/repos/' + REPO + '/releases';
export const LATEST_URL = API + '/latest';
export const LIST_URL = API + '?per_page=30';
export const MAX_BODY = 1024 * 1024;
export const TIMEOUT_MS = 10000;
const DAY = 24 * 60 * 60 * 1000;

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseVersion(text) {
  const match = typeof text === 'string' && text.length < 100 ? SEMVER.exec(text.trim()) : null;
  if (!match) return null;
  const pre = match[4] ? match[4].split('.') : [];
  if (pre.some(part => /^\d+$/.test(part) && part.length > 1 && part[0] === '0')) return null;
  return { major: +match[1], minor: +match[2], patch: +match[3], pre };
}

// Semantic Versioning 2.0.0 precedence: a release outranks its prereleases, numeric parts
// compare as numbers and rank below text parts, and a longer set of parts wins a tie.
export function compareVersions(a, b) {
  const x = typeof a === 'string' ? parseVersion(a) : a, y = typeof b === 'string' ? parseVersion(b) : b;
  if (!x || !y) throw new TypeError('not a version');
  for (const key of ['major', 'minor', 'patch']) if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return BigInt(p) < BigInt(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length === y.pre.length ? 0 : x.pre.length < y.pre.length ? -1 : 1;
}

// The only address the app ever opens after a check.
export function releaseUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.port || u.username || u.password || u.search || u.hash) return null;
    // A release's own page, never a file under /releases/download/.
    const tag = u.pathname.startsWith('/' + REPO + '/releases/tag/') ? u.pathname.slice(('/' + REPO + '/releases/tag/').length) : '';
    return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(tag) && !tag.includes('..') ? u.href : null;
  } catch { return null; }
}

// One release object from the API, or null when it is a draft, has no usable tag or points elsewhere.
function usable(release) {
  if (!release || typeof release !== 'object' || release.draft === true) return null;
  const version = parseVersion(release.tag_name);
  const url = releaseUrl(release.html_url);
  if (!version || !url) return null;
  return { version, tag: String(release.tag_name).replace(/^v/, ''), url, prerelease: release.prerelease === true };
}

// The newest usable release in a response that is one release or a list of them.
export function newestRelease(data) {
  let best = null;
  for (const item of Array.isArray(data) ? data : [data]) {
    const release = usable(item);
    if (release && (!best || compareVersions(release.version, best.version) > 0)) best = release;
  }
  return best && { version: best.tag, url: best.url, prerelease: best.prerelease };
}

export function parseBody(text) {
  if (typeof text !== 'string' || text.length > MAX_BODY) throw new Error('the reply was too large');
  try { return JSON.parse(text); } catch { throw new Error('the reply was not JSON'); }
}

async function readCapped(response) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_BODY) throw new Error('the reply was too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('the reply was too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function get(url, fetchImpl) {
  if (!url.startsWith('https://api.github.com/')) throw new Error('refusing to contact another host');
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'User-Agent': 'AgentSutra-desktop', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('GitHub did not answer within 10 seconds');
    throw new Error(/redirect/i.test(String(error?.cause?.message || error?.message)) ? 'GitHub sent an unexpected redirect' : 'the network was not reachable');
  }
  if (response.status === 404) return { missing: true };
  if (response.status === 403 || response.status === 429) throw new Error('GitHub is limiting requests right now, try again later');
  if (!response.ok) throw new Error('GitHub answered with status ' + response.status);
  return { data: parseBody(await readCapped(response)) };
}

// Resolves to { current, newer: bool, release } where release is null when GitHub lists nothing usable.
// A stable build asks for the latest release; a prerelease build also wants newer prereleases, so it reads the list.
export async function checkForUpdate(current, fetchImpl = globalThis.fetch) {
  const running = parseVersion(current);
  if (!running) throw new Error('this app has no valid version number');
  let reply = running.pre.length ? { missing: true } : await get(LATEST_URL, fetchImpl);
  if (reply.missing) reply = await get(LIST_URL, fetchImpl);
  const release = reply.missing ? null : newestRelease(reply.data);
  return { current, release, newer: !!release && compareVersions(release.version, current) > 0 };
}

// ---- once a day, only when the person turned it on
export const dueForQuietCheck = (lastChecked, now = Date.now()) => !Number.isFinite(lastChecked) || lastChecked > now || now - lastChecked >= DAY;
