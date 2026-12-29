import { githubLink, plain } from './forge.mjs';
import { HttpError, record } from './util.mjs';

// The issue a session was started from, remembered in the session's metadata. It is written by the person's own browser from the
// list they picked in, but the title and the key come from strangers, so both are cut and shown as plain text, and the link is kept
// only when it points where that tracker's own links point: github.com, linear.app, or the Jira site the person saved.

const SOURCES = ['github', 'linear', 'jira'];
const KEY = { linear: /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,9}$/, jira: /^[A-Za-z][A-Za-z0-9_]{0,29}-\d{1,9}$/ };

const originOf = text => { try { return new URL(text).origin; } catch { return ''; } };

// The repository and number a GitHub issue address names, whether or not the address is one that is kept as a link.
export function githubIssue(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null;
    const found = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\/?$/.exec(url.pathname);
    return found ? { repo: found[1] + '/' + found[2], number: found[3] } : null;
  } catch { return null; }
}

// A link to an issue, or '' when it is not one this tracker would give.
export function issueAddress(source, ref, value, { jiraSite = '' } = {}) {
  if (typeof value !== 'string' || value.length > 500) return '';
  if (source === 'github') {
    const found = githubIssue(value);
    return found && '#' + found.number === ref ? githubLink(value).replace(/\/$/, '') : '';
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return '';
    if (source === 'linear') return url.hostname === 'linear.app' && url.pathname.split('/').includes(ref.toUpperCase()) ? url.href : '';
    if (source === 'jira') return jiraSite && url.origin === originOf(jiraSite) && url.pathname === '/browse/' + ref ? url.href : '';
  } catch { /* not an address */ }
  return '';
}

// What a session keeps, or undefined when none was given. A malformed one is refused so that a mistake is seen.
export function checkIssue(value, options = {}) {
  if (value === undefined || value === null) return undefined;
  if (!record(value) || !SOURCES.includes(value.source) || typeof value.ref !== 'string') throw new HttpError(400, 'The issue must say where it is from (github, linear or jira) and give its number or key.');
  const { source } = value;
  const ref = value.ref.trim();
  if (source === 'github' ? !/^#\d{1,9}$/.test(ref) : !KEY[source].test(ref)) throw new HttpError(400, 'That is not a ' + (source === 'github' ? 'GitHub issue number such as #12' : 'issue key such as ABC-12') + '.');
  const url = issueAddress(source, ref, value.url, options);
  const named = source === 'github' ? githubIssue(value.url) : null;
  const found = named && '#' + named.number === ref ? named : null;   // the repository counts even when the address is not kept as a link
  return {
    source, ref: source === 'github' ? ref : ref.toUpperCase(), title: plain(typeof value.title === 'string' ? value.title : '', 300).replace(/\s+/g, ' ').trim(),
    ...(url ? { url } : {}), ...(found ? { repo: found.repo } : {})
  };
}
