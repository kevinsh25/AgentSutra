import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { run } from './proc.mjs';

const git = (cwd, args, options) => run('git', args, { cwd, ...options });
const must = async (cwd, args, options) => {
  const result = await git(cwd, args, options);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || 'git failed').trim().split('\n').slice(-3).join(' '));
  return result.stdout;
};

export async function repoInfo(path) {
  const top = await git(path, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { git: false };
  const [branch, head, status] = await Promise.all([
    git(path, ['rev-parse', '--abbrev-ref', 'HEAD']), git(path, ['rev-parse', 'HEAD']), git(path, ['status', '--porcelain'])
  ]);
  return {
    git: true,
    dirty: status.code === 0 ? status.stdout.split('\n').filter(Boolean).length : 0,
    root: top.stdout.trim(),
    branch: branch.code === 0 ? branch.stdout.trim() : '',
    head: head.code === 0 ? head.stdout.trim() : ''   // empty in a repository without commits
  };
}

// A private checkout on its own branch, so parallel agents never share files.
export async function addWorktree(repo, path, branch, base) {
  await must(repo, ['worktree', 'add', '-b', branch, path, base]);
}

// Whether a folder is a linked worktree of this repository: its own .git file points into the repository,
// or, when an earlier removal already deleted that file, the repository still lists the folder.
async function isWorktreeOf(repo, path) {
  const common = await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.code !== 0) return false;
  const real = value => { try { return realpathSync.native(value); } catch { return resolve(value); } };
  const records = join(real(common.stdout.trim()), 'worktrees');
  let pointer = null;
  try { pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf8')); } catch { /* no .git file */ }
  if (pointer) {
    const sub = relative(records, real(resolve(path, pointer[1].trim())));
    return !!sub && !sub.startsWith('..') && !isAbsolute(sub);
  }
  if (existsSync(join(path, '.git'))) return false;   // a repository of its own, not a worktree
  let names = [];
  try { names = readdirSync(records); } catch { return false; }
  return names.some(name => {
    try { return real(dirname(readFileSync(join(records, name, 'gitdir'), 'utf8').trim())) === real(path); } catch { return false; }
  });
}

export async function removeWorktree(repo, path, branch) {
  const linked = await isWorktreeOf(repo, path);
  await git(repo, ['worktree', 'remove', '--force', path]);
  // Git stops at the first file it cannot delete, and on Windows a virus scanner or an indexer can hold
  // one for a moment. Finish the job with retries, but only for a folder that was this repository's worktree.
  if (linked && existsSync(path)) await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {});
  // While the folder is still there the repository keeps listing it, so a second attempt knows it is a worktree.
  if (linked && existsSync(path)) throw new Error('The folder ' + path + ' could not be removed. A program may still be using it, or some of its files may not be yours to delete. Close anything that has it open, then try again.');
  await git(repo, ['worktree', 'prune']);
  if (branch) await git(repo, ['branch', '-D', branch]);
}

const MAX_PATCH = 400 * 1024;

export function parseNumstat(text) {
  const stats = new Map();
  for (const line of text.split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    const path = match[3].includes(' => ') ? renameTarget(match[3]) : match[3];
    stats.set(path, { additions: match[1] === '-' ? 0 : +match[1], deletions: match[2] === '-' ? 0 : +match[2], binary: match[1] === '-' });
  }
  return stats;
}
function renameTarget(text) {
  const braces = /^(.*)\{.* => (.*)\}(.*)$/.exec(text);
  if (braces) return (braces[1] + braces[2] + braces[3]).replace(/\/\//g, '/');
  return text.split(' => ')[1];
}

export function splitPatch(text) {
  const files = [];
  const parts = text.split(/^(?=diff --git )/m);
  for (const part of parts) {
    if (!part.startsWith('diff --git ')) continue;
    const header = part.slice(0, part.indexOf('\n'));
    const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(part), minus = /^--- (?:a\/)?(.+)$/m.exec(part);
    const renameTo = /^rename to (.+)$/m.exec(part);
    let path = renameTo?.[1] || (plus && plus[1] !== '/dev/null' ? plus[1] : minus?.[1]);
    if (!path || path === '/dev/null') path = /^diff --git a\/(.+) b\/\1$/.exec(header)?.[1] || header.split(' b/').pop();
    const status = /^new file mode/m.test(part) ? 'added' : /^deleted file mode/m.test(part) ? 'deleted' :
      renameTo ? 'renamed' : 'modified';
    files.push({ path: path.replace(/\t$/, ''), status, patch: part });
  }
  return files;
}

// What changed in `cwd` since `base`: commits, uncommitted edits and new files.
export async function diff(cwd, base) {
  const info = await repoInfo(cwd);
  if (!info.git) return { git: false, files: [], additions: 0, deletions: 0 };
  const range = base || (info.head ? 'HEAD' : null);
  const files = [];
  if (range) {
    const args = ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '-M', range];
    const [patch, numstat] = await Promise.all([git(cwd, [...args]), git(cwd, [...args, '--numstat'])]);
    const stats = parseNumstat(numstat.stdout);
    for (const file of splitPatch(patch.stdout)) {
      const stat = stats.get(file.path) || { additions: 0, deletions: 0 };
      files.push({ ...file, ...stat });
    }
  }
  const untracked = await git(cwd, ['-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', '-z']);
  for (const path of untracked.stdout.split('\0').filter(Boolean).slice(0, 500)) {
    files.push(untrackedFile(cwd, path));
  }
  let budget = MAX_PATCH, additions = 0, deletions = 0;
  for (const file of files) {
    additions += file.additions; deletions += file.deletions;
    if (file.patch.length > budget) { file.patch = ''; file.truncated = true; }
    else budget -= file.patch.length;
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { git: true, branch: info.branch, base: range, files, additions, deletions };
}

function untrackedFile(cwd, path) {
  const full = join(cwd, path);
  const file = { path, status: 'added', additions: 0, deletions: 0, patch: '', untracked: true };
  try {
    const size = statSync(full).size;
    if (size > 256 * 1024) return { ...file, truncated: true };
    const data = readFileSync(full);
    if (data.includes(0)) return { ...file, binary: true };
    const text = data.toString('utf8');
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    file.additions = lines.length;
    file.patch = 'diff --git a/' + path + ' b/' + path + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + path +
      '\n@@ -0,0 +1,' + lines.length + ' @@\n' + lines.map(l => '+' + l).join('\n') + '\n';
  } catch { /* vanished between listing and reading */ }
  return file;
}

export async function commitAll(cwd, message) {
  await must(cwd, ['add', '-A']);
  const staged = await git(cwd, ['diff', '--cached', '--quiet']);
  if (staged.code === 0) return { committed: false };
  await must(cwd, [...(await identity(cwd)), 'commit', '-m', message]);
  return { committed: true, head: (await must(cwd, ['rev-parse', 'HEAD'])).trim() };
}
// Commits use the user's Git identity, with a stand-in when none is configured.
async function identity(cwd) {
  const read = async (key, fallback) => (await git(cwd, ['config', key])).stdout.trim() || fallback;
  return ['-c', 'user.name=' + (await read('user.name', 'AgentSutra')), '-c', 'user.email=' + (await read('user.email', 'agentsutra@localhost'))];
}

// Bring a session branch into the project's checked-out branch. Refuses to
// touch a project with uncommitted changes so nothing of the user's is lost.
export async function mergeBranch(repo, branch) {
  const status = await must(repo, ['status', '--porcelain', '--untracked-files=no']);
  if (status.trim()) throw new Error('The project has uncommitted changes. Commit or stash them, then merge again.');
  const result = await git(repo, [...(await identity(repo)), 'merge', '--no-ff', '--no-edit', branch]);
  if (result.code !== 0) {
    const conflicted = (await git(repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim();
    await git(repo, ['merge', '--abort']);
    if (conflicted) throw new Error('Merge stopped on conflicts in ' + conflicted.split('\n').slice(0, 3).join(', ') + ' and was rolled back. Merge ' + branch + ' by hand to resolve them.');
    throw new Error('Git could not merge ' + branch + ': ' + ((result.stderr || result.stdout).trim().split('\n')[0] || 'unknown error'));
  }
  return { merged: true, head: (await must(repo, ['rev-parse', 'HEAD'])).trim() };
}

export async function branches(repo) {
  const result = await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  return result.code === 0 ? result.stdout.split('\n').filter(Boolean) : [];
}

export const isWorktreePresent = path => existsSync(join(path, '.git'));

// ---- helpers for the dashboard ---------------------------------------------

// A cheap summary of one checkout: uncommitted files, commits ahead of `base`
// and the size of the change, without building any patch text.
export async function worktreeStatus(cwd, base) {
  const [status, ahead, numstat] = await Promise.all([
    git(cwd, ['status', '--porcelain', '--untracked-files=all']),
    base ? git(cwd, ['rev-list', '--count', base + '..HEAD']) : null,
    base ? git(cwd, ['diff', '--numstat', base]) : null
  ]);
  let additions = 0, deletions = 0;
  for (const line of (numstat?.stdout || '').split('\n')) {
    const match = /^(\d+)\t(\d+)\t/.exec(line);
    if (match) { additions += +match[1]; deletions += +match[2]; }
  }
  return {
    ok: status.code === 0,
    dirty: status.code === 0 ? status.stdout.split('\n').filter(Boolean).length : 0,
    ahead: ahead?.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0,
    additions, deletions
  };
}

// A linked worktree's `.git` file names the repository that owns it. Used to
// tidy that repository after a leftover folder is deleted by hand.
export function repoOfWorktree(path) {
  try {
    const text = readFileSync(join(path, '.git'), 'utf8');
    const target = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
    const match = target && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(target);
    return match ? match[1] : null;
  } catch { return null; }
}

export async function pruneWorktrees(repo) {
  return (await git(repo, ['worktree', 'prune'])).code === 0;
}
