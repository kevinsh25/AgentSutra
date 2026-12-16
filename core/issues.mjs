import { lookup as dnsLookup } from 'node:dns/promises';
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

// The address Linear's API is at. AGENTSUTRA_LINEAR_URL exists so that tests can use a stand-in; it is read from the
// environment of the process, like AGENTSUTRA_GH.
export const linearUrl = () => (process.env.AGENTSUTRA_LINEAR_URL || LINEAR_ORIGIN + '/graphql');
export const originOf = url => { try { return new URL(url).origin; } catch { return ''; } };

// ---- which addresses count as this computer or a private network ----------------------------------------------
export function privateAddress(address) {
  const a = String(address).toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
  if (isIP(a) === 4) {
    const [p, q] = a.split('.').map(Number);
    return p === 0 || p === 10 || p === 127 || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 100 && q >= 64 && q <= 127) || p >= 224;
  }
  if (isIP(a) === 6) return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
  return false;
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

// `origin` is where the key may go. A request to anywhere else is refused before it is made.
async function call(url, { origin, headers, body, key, timeout = 15000, lookup = dnsLookup, checkAddress = false }) {
  const target = new URL(url);
  if (target.origin !== origin) throw new HttpError(400, 'Refused to send a saved key anywhere but the address it was saved for.');
  const host = target.hostname;
  if (checkAddress && !isIP(host.replace(/^\[|\]$/g, ''))) {   // a public-looking name that points inside the network is refused
    let found;
    try { found = await lookup(host, { all: true }); } catch { throw new HttpError(502, 'Could not find ' + host + '. Check the address and that you are online.'); }
    if (found.some(entry => privateAddress(entry.address))) throw new HttpError(400, host + ' points at this computer or a private network. If that is what you mean, confirm the address in the settings and save again.');
  }
  let response;
  try {
    response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') throw new HttpError(502, 'Gave up waiting for ' + target.host + ' after ' + Math.round(timeout / 1000) + ' seconds.');
    throw new HttpError(502, 'Could not reach ' + target.host + '.');
  }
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
  const result = await call(url, { origin: options.origin || originOf(url), headers: { authorization: key, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query: LINEAR_QUERY }), ...options.call });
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
  const origin = originOf(site);
  const headers = { authorization: 'Basic ' + Buffer.from(email + ':' + token).toString('base64'), accept: 'application/json' };
  const query = '?jql=' + encodeURIComponent(JQL) + '&fields=summary,description,status,reporter,labels&maxResults=' + LIST;
  // Jira Cloud replaced /search with /search/jql; a server that has only the old one answers 404 or 410 to the new.
  let result = await call(site + '/rest/api/3/search/jql' + query, { origin, headers, ...options });
  if (result.gone) result = await call(site + '/rest/api/3/search' + query, { origin, headers, ...options });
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
