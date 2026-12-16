// Pure helpers for remotes and for text that comes from other people. Nothing here runs a program or reads a file.
// A remote's URL can carry a password or token, so every spelling that leaves this module has had it removed.

const FORGES = { 'github.com': 'github', 'gitlab.com': 'gitlab', 'bitbucket.org': 'bitbucket' };
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const SCP = /^(?:[^@/\\\s:]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(?!\/\/)(.*)$/;

export const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const validRemoteName = name => typeof name === 'string' && REMOTE_NAME.test(name) && !name.includes('..') && !name.endsWith('.') && !name.endsWith('.lock');

// A branch name that is safe to hand to Git after `--` and to put in an address: no option-looking start,
// no characters Git refuses, nothing that needs quoting.
export function validBranch(name) {
  return typeof name === 'string' && name.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) &&
    !name.includes('..') && !name.includes('//') && !name.includes('/.') && !/[./]$/.test(name) && !name.endsWith('.lock') && !name.includes('.lock/');
}

// One address from text: userinfo is dropped up to the LAST @ before the host (a password can hold @, # or ?),
// and everything from the first ? or # after that, where Git and forges put tokens.
function cleanAddress(address) {
  const start = address.indexOf('://') + 3, slash = address.indexOf('/', start);
  const authority = address.slice(start, slash < 0 ? undefined : slash);
  const clean = address.slice(0, start) + authority.slice(authority.lastIndexOf('@') + 1) + (slash < 0 ? '' : address.slice(slash));
  return clean.replace(/[?#].*$/s, '');
}
const ADDRESS = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi;

// Removes `user:password@` and anything after ? or # from text that may hold a remote's address.
export function stripCredentials(text, max = 300) {
  let clean = String(text ?? '').trim();
  clean = /^[a-z][a-z0-9+.-]*:\/\//i.test(clean) ? cleanAddress(clean) : clean.replace(/^[^/\\\s]*@/, '').replace(/[?#].*$/s, '');
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}
// Git's messages repeat the remote's address, so credentials are removed from them as well.
export const hideCredentials = text => String(text ?? '').replace(ADDRESS, cleanAddress);

function repoPath(path, forge) {
  const parts = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/');
  if (parts.some(part => !SEGMENT.test(part) || part === '.' || part === '..')) return null;
  if (forge === 'gitlab' ? parts.length < 2 || parts.length > 20 : parts.length !== 2) return null;
  return parts;
}

// What a remote's address says: a spelling that is safe to show, its host, and for GitHub, GitLab and
// Bitbucket the repository. `parts` stays null for any address that is not clearly one of those.
export function describeRemote(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const out = { display: stripCredentials(text), host: null, forge: null, parts: null };
  if (!text || text.length > 2000 || /[\u0000-\u001f\u007f\s]/.test(text)) return out;
  let host = '', path = '', web = true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return out; }
    const scheme = url.protocol.slice(0, -1).toLowerCase();
    if (!['http', 'https', 'ssh', 'git'].includes(scheme)) return out;
    host = url.hostname.toLowerCase();
    path = url.pathname;
    // Git does not read a backslash as a slash, so what it connects to may differ from what this parser sees.
    if (text.includes('\\')) return { ...out, display: '(an address Git and browsers may read differently)' };
    if (scheme.startsWith('http') && url.port) web = false;
  } else {
    const match = SCP.exec(text);
    if (!match || match[1].length < 2) return out;   // a Windows drive letter is not a host
    host = match[1].toLowerCase();
    path = match[2];
  }
  out.host = host;
  const forge = FORGES[host];
  if (!forge || !web) return out;
  const parts = repoPath(path, forge);
  if (parts) { out.forge = forge; out.parts = parts; }
  return out;
}

// The page where a pull request (a merge request, on GitLab) for `branch` can be opened, or null.
export function pullRequestUrl(remoteUrl, branch) {
  const { forge, host, parts } = describeRemote(remoteUrl);
  if (!forge || !validBranch(branch)) return null;
  const repo = parts.join('/'), query = encodeURIComponent(branch);
  if (forge === 'github') return 'https://' + host + '/' + repo + '/pull/new/' + branch.split('/').map(encodeURIComponent).join('/');
  if (forge === 'gitlab') return 'https://' + host + '/' + repo + '/-/merge_requests/new?merge_request%5Bsource_branch%5D=' + query;
  return 'https://' + host + '/' + repo + '/pull-requests/new?source=' + query;
}

// ---- text from other people -------------------------------------------------------------
// Control characters, zero-width and direction-changing characters.
const HIDDEN = new RegExp('[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]', 'g');
// Pull request titles, review comments and check names are written by strangers. They are shown as text,
// with the characters that can hide or reorder text removed, and cut to a length.
export function plain(value, max = 2000) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/\r\n?/g, '\n').replace(HIDDEN, '');
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

// A link is only kept when it is https on github.com itself.
export function githubLink(value) {
  if (typeof value !== 'string' || value.length > 500) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) return '';
    url.hash = '';
    return url.href;
  } catch { return ''; }
}
