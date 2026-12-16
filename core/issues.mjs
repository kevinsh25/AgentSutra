import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { plain } from './forge.mjs';
import { checkKey } from './models.mjs';
import { redact } from './secrets.mjs';
import { HttpError, record } from './util.mjs';

// Issues from Linear and Jira, for the "From an issue" list when starting a session. Each connection has one key, kept in
// secrets.json (never in state.json, never sent to the browser) and sent only to the origin it was saved for, with no
// redirect followed. What comes back is capped in size and shown as plain text; nothing here starts anything.

export const LINEAR_ORIGIN = 'https://api.linear.app';
export const MAX_REPLY = 1024 * 1024;
const LIST = 30, BODY = 6000, TITLE = 300;
export const secretId = name => 'int-' + name;

// The address Linear's API is at. AGENTSUTRA_LINEAR_URL points it at a stand-in, and it is read only when NODE_ENV is "test": a
// variable like that must never be able to send the real key to another address. (Other test-only overrides, such as AGENTSUTRA_GH, name a
// program rather than an address.) The saved key is also bound to the address it was saved for (keyOrigin, core/routes/issues.mjs).
export const linearUrl = () => (process.env.NODE_ENV === 'test' && process.env.AGENTSUTRA_LINEAR_URL) || LINEAR_ORIGIN + '/graphql';
export const originOf = url => { try { return new URL(url).origin; } catch { return ''; } };

// ---- which addresses count as this computer or a private network ----------------------------------------------
// An IPv6 address as eight 16-bit numbers, or null.
function groups(address) {
  let text;
  try { text = new URL('http://[' + address + ']').hostname.replace(/^\[|\]$/g, ''); } catch { return null; }   // the URL parser also turns ::ffff:1.2.3.4 into hex
  const [head, tail] = text.split('::');
  const part = value => (value ? value.split(':').map(group => parseInt(group, 16)) : []);
  const first = part(head), last = tail === undefined ? [] : part(tail);
  const all = tail === undefined ? first : [...first, ...Array(8 - first.length - last.length).fill(0), ...last];
  return all.length === 8 && all.every(Number.isInteger) ? all : null;
}
const dotted = (high, low) => [high >> 8, high & 255, low >> 8, low & 255].join('.');
export function privateAddress(address) {
  const a = String(address).toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(a) === 4) {
    const [p, q] = a.split('.').map(Number);
    return p === 0 || p === 10 || p === 127 || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 100 && q >= 64 && q <= 127) || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  if (isIP(a) !== 6) return false;
  const g = groups(a);
  if (!g) return true;   // cannot be read, so it is not trusted
  const zeros = n => g.slice(0, n).every(group => group === 0);
  if (zeros(5) && g[5] === 0xffff) return privateAddress(dotted(g[6], g[7]));   // IPv4-mapped, in any spelling
  if (zeros(6)) return true;                                                      // ::, ::1 and the old IPv4-compatible form
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;                              // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g[0] === 0x2002) return privateAddress(dotted(g[1], g[2]));                // 6to4 carries an IPv4 address
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;   // fc00::/7, fe80::/10, fec0::/10, multicast
}
// A name or address that points at this computer or a network the person is on, or that is no name on the internet at all.
export function looksLocal(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(h)) return true;   // a Jira site is a name; an address is something the person must mean
  return !h.includes('.') || /\.(localhost|local|internal|lan|home|corp|intranet|home\.arpa)$/.test(h);
}

// The site address as typed: a host name, https. Returns { site, origin, local }.
export function checkSite(value, confirmLocal) {
  let text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new HttpError(400, 'Type the address of your Jira site, such as your-team.atlassian.net.');
  if (/\s/.test(text)) throw new HttpError(400, 'The address cannot contain spaces.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'https://' + text;
  let url;
  try { url = new URL(text); } catch { throw new HttpError(400, 'That is not a valid address.'); }
  if (url.username || url.password || text.includes('@')) throw new HttpError(400, 'Do not put a password or token in the address. Save the token separately.');
  if (url.search || url.hash) throw new HttpError(400, 'The address cannot have a query string or fragment.');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new HttpError(400, 'The address must start with https://.');
  const local = looksLocal(url.hostname);
  if (local && !confirmLocal) {
    throw new HttpError(400, 'That address points at this computer or a private network, and a token saved for it would be sent there. If that is what you mean, tick the confirmation and save again.');
  }
  if (url.protocol === 'http:' && !local) throw new HttpError(400, 'The address must start with https://. Plain http is accepted only for a local address that you confirm.');
  return { site: url.origin + url.pathname.replace(/\/+$/, ''), origin: url.origin, local };
}

// ---- one request, with a size limit, no redirect and the key kept to its origin --------------------------------
async function readCapped(response, max = MAX_REPLY) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > max) { response.body?.cancel().catch(() => {}); return null; }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > max) { await response.body.cancel().catch(() => {}); return null; }
      chunks.push(chunk);
    }
  } catch { /* a reply cut short reads as what arrived */ }
  return Buffer.concat(chunks).toString('utf8');
}

// One request to the address given (the callers take it from the address the key was saved for), without following a redirect. With `checkAddress`
// the name is looked up once, every address it has must be public, and the connection is made to the address that was checked: the Host header
// and the certificate name stay those of the site.
async function call(url, { headers, body, timeout = 15000, lookup = dnsLookup, checkAddress = false, isPrivate = privateAddress }) {   // `lookup` and `isPrivate` are replaced in tests only
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  let pinned = null;
  if (checkAddress && !isIP(host)) {   // a public-looking name that points inside the network is refused
    let found;
    try { found = await lookup(host, { all: true }); } catch { throw new HttpError(502, 'Could not find ' + host + '. Check the address and that you are online.'); }
    if (!found.length || found.some(entry => isPrivate(entry.address))) throw new HttpError(400, host + ' points at this computer or a private network. If that is what you mean, confirm the address in the settings and save again.');
    pinned = found[0];
  }
  const response = await new Promise((resolve, reject) => {
    const send = target.protocol === 'https:' ? https : http;
    const request = send.request(target, {
      method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) }, agent: false,
      ...(pinned ? { lookup: (name, options, done) => (options?.all ? done(null, [{ address: pinned.address, family: pinned.family || isIP(pinned.address) }]) : done(null, pinned.address, pinned.family || isIP(pinned.address))) } : {})
    }, reply => resolve({ status: reply.statusCode, ok: reply.statusCode >= 200 && reply.statusCode < 300, headers: { get: name => reply.headers[name.toLowerCase()] ?? null },
      body: Object.assign(reply, { cancel: async () => { reply.destroy(); } }) }));
    const timer = setTimeout(() => request.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeout);
    request.once('close', () => clearTimeout(timer));
    request.once('error', reject);
    request.end(body);
  }).catch(error => {
    if (error.name === 'TimeoutError') throw new HttpError(502, 'Gave up waiting for ' + target.host + ' after ' + Math.round(timeout / 1000) + ' seconds.');
    throw new HttpError(502, 'Could not reach ' + target.host + '.');
  });
  if (response.status >= 300 && response.status < 400) { response.body?.cancel().catch(() => {}); throw new HttpError(502, target.host + ' redirected the request, so it was not followed and the key was not sent on. Check the address.'); }
  const text = await readCapped(response);
  if (text === null) throw new HttpError(502, target.host + ' sent more than AgentSutra will read (' + MAX_REPLY / 1024 + ' KB).');
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (response.status === 401 || response.status === 403) throw new HttpError(502, target.host + ' rejected the key (' + response.status + '). Check that you pasted the whole key and that it has not expired.');
  if (response.status === 404 || response.status === 410) return { gone: true };
  if (!response.ok) throw new HttpError(502, target.host + ' answered ' + response.status + '.');
  if (data === null) throw new HttpError(502, target.host + ' answered, but not with data AgentSutra can read.');
  return { data };
}

const item = ({ ref, title, body, author, labels, url, status }) => ({
  ref: plain(String(ref), 60), title: plain(title, TITLE), body: plain(body, BODY), author: plain(author, 80), status: plain(status, 60),
  labels: (Array.isArray(labels) ? labels : []).slice(0, 20).map(label => plain(label, 50)).filter(Boolean), url: typeof url === 'string' && url.length < 500 ? url : ''
});

// ---- Linear ---------------------------------------------------------------------------------------------------
const LINEAR_QUERY = 'query { viewer { assignedIssues(first: ' + LIST + ', orderBy: updatedAt, filter: { state: { type: { nin: ["completed", "canceled"] } } }) { nodes { identifier title description url state { name } creator { name } labels { nodes { name } } } } } }';

export async function linearIssues(key, options = {}) {
  const url = linearUrl();
  const result = await call(url, { headers: { authorization: key, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query: LINEAR_QUERY }), ...options.call });
  if (result.gone) throw new HttpError(502, 'Linear did not answer at its API address.');
  const nodes = result.data?.data?.viewer?.assignedIssues?.nodes;
  if (!Array.isArray(nodes)) throw new HttpError(502, 'Linear answered, but not with a list of issues' + (result.data?.errors?.[0]?.message ? ': ' + plain(redact(result.data.errors[0].message, key), 200) : '.'));
  return nodes.filter(record).slice(0, LIST).map(node => item({ ref: node.identifier, title: node.title, body: node.description, author: record(node.creator) ? node.creator.name : '',
    labels: node.labels?.nodes?.map(label => label?.name), url: node.url, status: record(node.state) ? node.state.name : '' }));
}

// ---- Jira -----------------------------------------------------------------------------------------------------
// Atlassian Document Format, which Jira Cloud uses for descriptions, as plain text.
export function adfText(node, depth = 0) {
  if (typeof node === 'string') return node;
  if (!record(node) || depth > 30) return '';
  if (node.type === 'text') return String(node.text ?? '');
  if (node.type === 'hardBreak') return '\n';
  const inner = Array.isArray(node.content) ? node.content.map(child => adfText(child, depth + 1)).join(node.type === 'doc' || node.type === 'bulletList' || node.type === 'orderedList' ? '\n' : '') : '';
  return /^(paragraph|heading|listItem|codeBlock|blockquote)$/.test(node.type) ? inner + '\n' : inner;
}

const JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';
export async function jiraIssues({ site, email }, token, options = {}) {
  const headers = { authorization: 'Basic ' + Buffer.from(email + ':' + token).toString('base64'), accept: 'application/json' };
  const query = '?jql=' + encodeURIComponent(JQL) + '&fields=summary,description,status,reporter,labels&maxResults=' + LIST;
  // Jira Cloud replaced /search with /search/jql; a server that has only the old one answers 404 or 410 to the new.
  let result = await call(site + '/rest/api/3/search/jql' + query, { headers, ...options });
  if (result.gone) result = await call(site + '/rest/api/3/search' + query, { headers, ...options });
  if (result.gone) throw new HttpError(502, 'This site has no issue search at the usual address. Check that it is a Jira site.');
  const issues = result.data?.issues;
  if (!Array.isArray(issues)) throw new HttpError(502, 'Jira answered, but not with a list of issues.');
  return issues.filter(record).slice(0, LIST).map(entry => {
    const f = record(entry.fields) ? entry.fields : {};
    const key = typeof entry.key === 'string' && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(entry.key) ? entry.key : '';
    return item({ ref: key || 'Issue', title: f.summary, body: typeof f.description === 'string' ? f.description : adfText(f.description).trim(), author: record(f.reporter) ? f.reporter.displayName : '',
      labels: f.labels, url: key ? site + '/browse/' + key : '', status: record(f.status) ? f.status.name : '' });
  });
}

export { checkKey, redact };
