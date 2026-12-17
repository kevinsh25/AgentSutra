import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { run } from './proc.mjs';
import { HttpError } from './util.mjs';

// ---- running Git -----------------------------------------------------------------------------------------------------
// Every Git command the app runs goes through `git` below (checkpoints.mjs builds its own calls from the same settings).
// Two rules make sure that nothing an agent or a container wrote in a session's folder becomes a program the app runs:
//
// 1. No discovery. Git is never left to find the repository by walking up from a folder an agent can write. The app
//    records, when a project is added and when a worktree is made, which Git folder and which working folder belong
//    to each folder it works in (the registry below), and every call names them in GIT_DIR and GIT_WORK_TREE. A `.git`
//    that appears in a session's folder later (a new repository, a replaced `.git` file, a link) is never read.
//    A folder that was not in a repository when it was recorded stays without Git, whatever appears in it.
// 2. Settings that name a program are switched off on the command line, which wins over every config file and is
//    passed on to the Git processes Git starts itself: no hooks, no file watcher, no pager, no editor, no signing,
//    no submodule recursion, no background maintenance, and no network for commands that need none.
//    External diff and text conversion are switched off by flags on each command that compares files.
// Clean and smudge filters, merge drivers and the attributes file come from the person's own Git config: they run
// as they would in a terminal. A `.gitattributes` in the folder can only choose among the filters that config defines.

// Variables of the person's environment that would point Git at another repository, index or program. They are not
// passed to Git. Commands that use the network keep the person's own SSH, proxy, certificate and config variables.
export const DROPPED_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
  'GIT_PREFIX', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_PROXY_COMMAND'];
const KEEP_LOCAL = new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE']);
const KEEP_NETWORK = /^GIT_(SSH|SSH_COMMAND|SSH_VARIANT|SSL_\w+|HTTP_\w+|PROXY_\w+|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS|TERMINAL_PROMPT)$/;

// The environment for Git: every GIT_* variable is dropped except the person's config file locations and identity, and,
// for `network`, their SSH, proxy and certificate settings. `extra` is added last.
export function gitEnv(extra = {}, { network = false, base = process.env } = {}) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (upper === 'SSH_ASKPASS' || upper === 'GIT_ASKPASS') continue;
    if (upper.startsWith('GIT_') && !KEEP_LOCAL.has(upper) && !(network && KEEP_NETWORK.test(upper))) continue;
    env[name] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', ...extra };
}

// A private folder of this process: an empty hooks folder, and an empty folder to start `gh` in. Removed on exit.
let own = null;
function ownFolder() {
  if (own && existsSync(own)) return own;
  own = mkdtempSync(join(tmpdir(), 'agentsutra-git-'));
  mkdirSync(join(own, 'no-hooks')); mkdirSync(join(own, 'no-repo'));
  const made = own;
  process.once('exit', () => { try { rmSync(made, { recursive: true, force: true }); } catch { /* gone */ } });
  return own;
}
function emptyFolder(name) {
  const path = join(ownFolder(), name);
  mkdirSync(path, { recursive: true });
  if (readdirSync(path).length) throw new Error('the folder ' + path + ' should be empty; remove what is in it');
  return path;
}
export const emptyHooks = () => emptyFolder('no-hooks');
// Where `gh` is started: an empty folder with nothing above it that Git may look at (GIT_CEILING_DIRECTORIES).
export const neutralFolder = () => emptyFolder('no-repo');
export const ghEnv = extra => ({ ...gitEnv({}, { network: true }), GIT_CEILING_DIRECTORIES: ownFolder(), ...extra });

// The settings every call carries. `hooks` is an empty folder; see emptyHooks.
export function safeSettings(hooks) {
  return ['core.hooksPath=' + hooks, 'core.fsmonitor=false', 'core.untrackedCache=false', 'core.pager=cat', 'core.editor=:', 'sequence.editor=:',
    'commit.gpgSign=false', 'tag.gpgSign=false', 'push.gpgSign=false', 'merge.verifySignatures=false', 'log.showSignature=false',
    'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'push.recurseSubmodules=no', 'gc.auto=0', 'maintenance.auto=false'];
}
const asArgs = list => list.flatMap(setting => ['-c', setting]);
const localArgs = () => ['--no-pager', ...asArgs([...safeSettings(emptyHooks()), 'credential.helper=', 'protocol.allow=never'])];
// Push, fetch and ls-remote keep the person's own credential helper and SSH from their global config and environment.
// Only the usual transports are allowed: no `ext::` command and no remote helper that is not one of them.
const networkArgs = () => ['--no-pager', ...asArgs([...safeSettings(emptyHooks()), 'protocol.allow=never',
  ...['https', 'http', 'ssh', 'git', 'file'].map(name => 'protocol.' + name + '.allow=always')])];

// ---- which repository belongs to which folder ---------------------------------------------------------------------
// folder (real path) -> { repo: { gitDir, commonDir, top } } or { none: reason }. A call in a folder uses the entry
// of the nearest recorded folder at or above it. Keys are real paths, so a link inside a session folder that points
// somewhere else leads to a folder with no entry, and Git is not run there.
const places = new Map();
const pending = new Set();
const real = value => { try { return realpathSync.native(value); } catch { return resolve(value); } };
const inside = (parent, child) => { const rel = relative(parent, child); return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel)); };

function remember(folder, place) { places.set(real(folder), place); }
export function forgetFolder(folder) { places.delete(real(folder)); }
export function placeOf(folder) {
  if (!folder) return null;
  let at = real(folder);
  for (;;) {
    const found = places.get(at);
    if (found) return found;
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
}
// The GIT_DIR and GIT_WORK_TREE for a folder, or null when the app has no repository for it.
export function repoEnv(folder) {
  const repo = placeOf(folder)?.repo;
  return repo ? { GIT_DIR: repo.gitDir, GIT_WORK_TREE: repo.top } : null;
}
// Settles when every recording started so far has finished. Git calls wait for it.
export async function gitReady() { while (pending.size) await Promise.allSettled([...pending]); }
function track(promise) { pending.add(promise); promise.finally(() => pending.delete(promise)).catch(() => {}); return promise; }

const NOT_RECORDED = 'AgentSutra has no record of a Git repository for this folder, so it does not run Git there.';
export const APPEARED_NOTE = 'A Git folder appeared in this session\'s folder after it started. AgentSutra does not use it.';
const REASONS = {
  'not-git': 'This folder was not in a Git repository when it was added, so AgentSutra does not run Git there.',
  invalid: 'The .git entry in this session\'s folder does not point to the project\'s repository, so the app will not run Git there. Restore the file, or remove the folder.',
  include: 'This repository\'s Git config includes a file from inside its own working folder, which an agent or a container could change, so AgentSutra does not run Git there.'
};
export const reasonOf = folder => { const place = placeOf(folder); return place?.repo ? null : REASONS[place?.none] || NOT_RECORDED; };
// Whether something that looks like a Git folder is in `folder` although the app has none recorded for it.
export function gitAppeared(folder) {
  if (placeOf(folder)?.repo) return false;
  try {
    const stat = lstatSync(join(folder, '.git'));
    return !(stat.isDirectory() && !readdirSync(join(folder, '.git')).length);   // an empty folder is the sandbox's own overlay
  } catch { return false; }
}

// Runs Git in `cwd` for the repository recorded for it. A folder without a recorded repository gets a failed result and
// nothing is run, unless `discover` is set: then Git looks for the repository itself, with the same settings. Only
// folders the app made itself, or that the person chose as a project, are ever discovered.
export async function git(cwd, args, { network = false, discover = false, env, ...options } = {}) {
  if (!discover) await gitReady();   // a discovery is part of a recording, which must not wait for itself
  const where = repoEnv(cwd);
  if (!where && !discover) return { code: 128, stdout: options.binary ? Buffer.alloc(0) : '', stderr: 'fatal: ' + reasonOf(cwd), refused: true };
  let settings;
  try { settings = network ? networkArgs() : localArgs(); } catch (error) { return { code: null, stdout: '', stderr: String(error.message) }; }
  if (!discover && HOOKING.has(subcommand(args))) {
    const named = await namedHooks(cwd);
    if (named) return { code: 128, stdout: options.binary ? Buffer.alloc(0) : '', stderr: 'fatal: ' + namedHooksMessage(named), refused: true };
  }
  return run('git', [...settings, ...args], { cwd, env: gitEnv({ ...env, ...where }, { network }), ...options });
}
// Commands that can run a hook, including `reference-transaction` for any change to a branch or tag.
const HOOKING = new Set(['am', 'branch', 'checkout', 'cherry-pick', 'commit', 'fetch', 'gc', 'merge', 'pull', 'push', 'rebase', 'reset', 'revert', 'stash', 'switch', 'tag', 'update-ref', 'worktree']);
const subcommand = args => { for (let i = 0; i < args.length; i++) { if (args[i] === '-c') { i++; continue; } if (!args[i].startsWith('-')) return args[i]; } return ''; };
const namedHooksMessage = named => 'This repository\'s Git config names hooks (' + named.slice(0, 80) + '), which could run a program, so AgentSutra will not run this Git command. Run it from a terminal.';
// The same, waiting for the result: for bench/, which makes and owns its repositories and runs synchronously.
export function gitSync(cwd, args, { discover = false, env, ...options } = {}) {
  const where = repoEnv(cwd);
  if (!where && !discover) throw new Error(reasonOf(cwd));
  return execFileSync('git', [...localArgs(), ...args], { cwd, env: gitEnv({ ...env, ...where }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}
const must = async (cwd, args, options) => {
  const result = await git(cwd, args, options);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || 'git failed').trim().split('\n').slice(-3).join(' '));
  return result.stdout;
};

// Newer Git can run hooks named in config (`hook.<name>.command`), which core.hooksPath does not switch off. Commands that
// would run hooks are refused in a repository whose config names any (in git() above, and with a 409 where a person
// clicked a button). Git 2.43 and older never run them.
export async function namedHooks(cwd) {
  const found = await git(cwd, ['config', '-z', '--name-only', '--get-regexp', '^hook\\.']);
  return found.code === 0 ? found.stdout.split('\0').filter(Boolean).join(', ') : '';
}
async function refuseNamedHooks(cwd) {
  const named = await namedHooks(cwd);
  if (named) throw new HttpError(409, namedHooksMessage(named));
}

// Finds the repository of a folder the person chose (a new project), with every program-running setting switched off.
async function detect(path) {
  const found = await git(path, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { discover: true, timeout: 30000 });
  const [gitDir, commonDir, top] = found.code === 0 ? found.stdout.split('\n') : [];
  return top ? { gitDir: real(gitDir), commonDir: real(commonDir), top: real(top) } : null;
}
const validRecord = repo => !!repo && ['gitDir', 'commonDir', 'top'].every(key => typeof repo[key] === 'string' && isAbsolute(repo[key]));

// A config file of the repository that includes a file from inside the working folder (outside the Git folder) would let
// whoever can write that folder define a filter or a file watcher. Read from the files, without running Git.
function includesWorkTree(repo) {
  for (const file of [join(repo.commonDir, 'config'), join(repo.gitDir, 'config.worktree'), join(repo.commonDir, 'config.worktree')]) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    let section = '';
    for (const line of text.split(/\r?\n/)) {
      const head = /^\s*\[([^\]]*)\]/.exec(line);
      if (head) { section = head[1].trim().split(/\s+/)[0].toLowerCase(); continue; }
      const entry = /^\s*path\s*=\s*(.*)$/i.exec(line);
      if (!entry || !(section === 'include' || section === 'includeif')) continue;
      const value = entry[1].trim().replace(/^"(.*)"$/, '$1');
      const target = value.startsWith('~/') ? join(homedir(), value.slice(2)) : resolve(dirname(file), value);
      const full = real(target);
      if ((inside(repo.top, full) || inside(repo.top, target)) && !inside(repo.commonDir, full) && !inside(repo.gitDir, full)) return true;
    }
  }
  return false;
}
function rememberRepo(folder, repo) {
  const place = includesWorkTree(repo) ? { none: 'include' } : { repo };
  remember(folder, place);
  if (!places.has(repo.top)) remember(repo.top, place);   // the main working folder: where worktrees are made and merged
  return place;
}

// Records the repository of a project: from what was saved, or by looking once (a new project, or one saved before the
// app kept this record). A folder that is not in a repository is recorded as having none, and keeps that state.
// Sets `project.git` and `project.repo`; returns true when it changed them.
export function adoptProject(project) {
  return track((async () => {
    if (validRecord(project.repo)) { rememberRepo(project.path, project.repo); return false; }
    if (project.git === false) { remember(project.path, { none: 'not-git' }); return false; }
    if (!existsSync(project.path)) return false;   // looked for again at the next start
    const repo = await detect(project.path);
    if (repo) { rememberRepo(project.path, repo); project.repo = repo; project.git = true; }
    else { remember(project.path, { none: 'not-git' }); project.git = false; delete project.repo; }
    return true;
  })());
}

// A worktree's `.git` must be a plain file that points exactly one level under the project's `<common dir>/worktrees/`,
// and that folder must point back at it. Checked by reading files: Git is not run in the worktree for this.
function worktreeRepo(tree) {
  const owner = placeOf(tree.repo)?.repo;
  if (!owner) return null;
  try {
    const entry = join(tree.path, '.git');
    if (!lstatSync(entry).isFile()) return null;
    const pointer = /^gitdir: (.+)$/m.exec(readFileSync(entry, 'utf8'))?.[1]?.trim();
    if (!pointer) return null;
    const gitDir = real(resolve(tree.path, pointer));
    const sub = relative(join(owner.commonDir, 'worktrees'), gitDir);
    if (!sub || sub.startsWith('..') || isAbsolute(sub) || /[\\/]/.test(sub)) return null;
    if (real(dirname(readFileSync(join(gitDir, 'gitdir'), 'utf8').trim())) !== real(tree.path)) return null;
    return { gitDir, commonDir: owner.commonDir, top: real(tree.path) };
  } catch { return null; }
}
// Records a session's worktree. One that fails the check is recorded as having no Git, with a note, and nothing is run there.
export function adoptWorktree(tree) {
  if (!tree?.path || tree.removed || !existsSync(tree.path)) return null;
  const repo = worktreeRepo(tree);
  remember(tree.path, repo ? { repo } : { none: 'invalid' });
  return repo;
}
// At start: every project, then every session's worktree. `save` is called when a project's record was added.
export function adoptAll(projects, metas, save) {
  return track((async () => {
    const changed = await Promise.all(projects.map(project => adoptProject(project).catch(() => false)));
    if (changed.some(Boolean)) save();
    for (const meta of metas) if (meta.worktree && !meta.worktree.removed) adoptWorktree(meta.worktree);
  })());
}

// Before the app makes a patch from a worktree: its `.git` must still point where it pointed when it was recorded.
// Git would not use another one (see above), but a changed `.git` is a sign that something is wrong, and is refused.
export function assertOwnGitdir(repo, tree) {
  const recorded = placeOf(tree)?.repo;
  const now = worktreeRepo({ path: tree, repo });
  if (!recorded || !now || now.gitDir !== recorded.gitDir) throw new HttpError(409, REASONS.invalid);
}

// Before push, fetch or ls-remote. Git is told which repository to use (see above), so the config in force is the
// repository's real one, which a container cannot write (docs/sandbox.md) and the app's file tools do not write. Its
// ssh command, credential helper, URL rewrites and proxy are the person's and are used, as in a terminal. What is refused
// when the repository's own config sets it: settings with which the push itself starts a program on this computer
// that no ordinary setup needs (the receive-pack or upload-pack program, which runs here for a remote that is a folder,
// a proxy program for git://, a remote helper chosen by name) and transport rules, which the app sets itself (networkArgs).
const NETWORK_KEYS = [/^remote\..+\.(receivepack|uploadpack|vcs)$/, /^core\.gitproxy$/, /^protocol\./];
export async function assertSafeRemoteConfig(cwd) {
  await refuseNamedHooks(cwd);
  const listed = await git(cwd, ['config', '--list', '--show-scope', '--name-only', '-z', '--includes']);
  if (listed.code !== 0) throw new HttpError(409, 'Git could not read this repository\'s settings: ' + ((listed.stderr || '').trim().split('\n').pop() || 'unknown error'));
  const fields = listed.stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [scope, key] = [fields[i], fields[i + 1].toLowerCase()];
    if ((scope === 'local' || scope === 'worktree') && NETWORK_KEYS.some(pattern => pattern.test(key))) {
      throw new HttpError(409, 'This repository\'s own Git config sets ' + key.slice(0, 120) + ', which makes Git start a program or choose how it connects, so AgentSutra will not push with it. Push from a terminal, or remove the setting with "git config --unset ' + key.slice(0, 120) + '".');
    }
  }
}

export async function repoInfo(path) {
  const top = await git(path, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) {
    const why = placeOf(path)?.none;
    const note = why === 'invalid' || why === 'include' ? REASONS[why] : gitAppeared(path) ? APPEARED_NOTE : null;
    return { git: false, ...(note ? { note } : {}) };
  }
  const [branch, head, status] = await Promise.all([
    git(path, ['rev-parse', '--abbrev-ref', 'HEAD']), git(path, ['rev-parse', 'HEAD']), git(path, ['status', '--porcelain', '--ignore-submodules=all'])
  ]);
  return {
    git: true,
    dirty: status.code === 0 ? status.stdout.split('\n').filter(Boolean).length : 0,
    root: top.stdout.trim(),
    branch: branch.code === 0 ? branch.stdout.trim() : '',
    head: head.code === 0 ? head.stdout.trim() : ''   // empty in a repository without commits
  };
}

// A private checkout on its own branch, so parallel agents never share files. The new folder is recorded at once.
export async function addWorktree(repo, path, branch, base) {
  await refuseNamedHooks(repo);
  await must(repo, ['worktree', 'add', '-b', branch, path, base]);
  if (!adoptWorktree({ path, repo })) throw new Error('Git made the worktree ' + path + ', but its .git file does not point into the project\'s repository.');
}

// Whether a folder is a linked worktree of this repository: its own .git file points into the repository,
// or, when an earlier removal already deleted that file, the repository still lists the folder.
async function isWorktreeOf(repo, path) {
  const common = placeOf(repo)?.repo?.commonDir;
  if (!common) return false;
  const records = join(common, 'worktrees');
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
  forgetFolder(path);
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
  if (!info.git) return { git: false, files: [], additions: 0, deletions: 0, ...(info.note ? { note: info.note } : {}) };
  const range = base || (info.head ? 'HEAD' : null);
  const files = [];
  if (range) {
    const args = ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '-M', range];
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

// A new file as a patch. The folder is an agent's, so what is in it is not trusted: a link is never followed (as Git does, it shows the
// text of the link and not the file it points to), a file with other names (a hard link) is not shown because the other name may be a
// file that does not belong here (see core/files.mjs), and a file is read through the descriptor that was checked, not by its name again.
const MAX_NEW_FILE = 256 * 1024;
function untrackedFile(cwd, path) {
  const full = join(cwd, path);
  const file = { path, status: 'added', additions: 0, deletions: 0, patch: '', untracked: true };
  const head = 'diff --git a/' + path + ' b/' + path + '\nnew file mode ';
  let fd = null;
  try {
    if (lstatSync(full).isSymbolicLink()) {
      const target = readlinkSync(full).slice(0, 4096);
      return { ...file, additions: 1, patch: head + '120000\n--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +1 @@\n+' + target.replace(/[\r\n]/g, ' ') + '\n\\ No newline at end of file\n' };
    }
    fd = openSync(full, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ...file, binary: true };
    if (stat.nlink > 1) return { ...file, truncated: true, linked: true };
    if (stat.size > MAX_NEW_FILE) return { ...file, truncated: true };
    const data = Buffer.alloc(stat.size);
    let at = 0;
    while (at < data.length) { const got = readSync(fd, data, at, data.length - at, at); if (!got) break; at += got; }
    const bytes = data.subarray(0, at);
    if (bytes.includes(0)) return { ...file, binary: true };
    const lines = bytes.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    file.additions = lines.length;
    file.patch = head + '100644\n--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +1,' + lines.length + ' @@\n' + lines.map(l => '+' + l).join('\n') + '\n';
  } catch (error) {
    if (error.code === 'ELOOP' || error.code === 'EMLINK') return { ...file, truncated: true };   // turned into a link after the check
    /* vanished between listing and reading */
  } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
  return file;
}

// Hooks do not run: the app's own commit never runs a pre-commit or commit-msg hook (see docs/review.md).
export async function commitAll(cwd, message) {
  await refuseNamedHooks(cwd);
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
  await refuseNamedHooks(repo);
  await refuseInProgress(repo);
  const status = await must(repo, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all']);
  if (status.trim()) throw new Error('The project has uncommitted changes. Commit or stash them, then merge again.');
  const tip = await branchTip(repo, branch);
  const result = await git(repo, [...(await identity(repo)), 'merge', '--no-ff', '--no-edit', branch]);
  if (result.code !== 0) {
    const conflicted = (await git(repo, ['diff', '--name-only', '--no-ext-diff', '--no-textconv', '--diff-filter=U'])).stdout.trim();
    // Only a merge this call started is rolled back, never anything else that is under way in the project.
    const ours = tip && (await git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim() === tip;
    if (ours) await git(repo, ['merge', '--abort']);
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
    git(cwd, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all']),
    base ? git(cwd, ['rev-list', '--count', base + '..HEAD']) : null,
    base ? git(cwd, ['diff', '--numstat', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', base]) : null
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

// ---- bringing a session's branch up to date, and undoing a merge --------------------------------------------------------
// Updating merges the base branch into the session's branch: a merge, never a rebase, because the branch may already be
// published and the app never rewrites history or force-pushes. See core/update.mjs and docs/review.md.

const COMMIT = /^[0-9a-f]{40}$/;
const lines = text => text.split('\n').filter(Boolean);
export const commitOf = async (cwd, ref) => {
  const result = await git(cwd, ['rev-parse', '--verify', '-q', ref + '^{commit}']);
  const sha = result.code === 0 ? result.stdout.trim() : '';
  return COMMIT.test(sha) ? sha : null;
};
// The commit a branch of the project points to now, or null when there is no such branch.
export const branchTip = (repo, branch) => typeof branch === 'string' && branch && !branch.startsWith('-') ? commitOf(repo, 'refs/heads/' + branch) : Promise.resolve(null);
export const headOf = cwd => commitOf(cwd, 'HEAD');
// How many commits `sha` has that the checkout's HEAD does not.
export async function behindCount(cwd, sha) {
  const result = await git(cwd, ['rev-list', '--count', 'HEAD..' + sha, '--']);
  return result.code === 0 ? Number(result.stdout.trim()) || 0 : 0;
}
export async function isAncestor(cwd, ancestor, descendant) {
  return (await git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
}
// The parents of a commit, or null when it cannot be read.
export async function parentsOf(cwd, sha) {
  const result = await git(cwd, ['rev-list', '--parents', '-n', '1', sha, '--']);
  return result.code === 0 ? result.stdout.trim().split(/\s+/).slice(1) : null;
}
const trackedChanges = async cwd => (await must(cwd, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all'])).trim();
export const hasChanges = async cwd => !!await trackedChanges(cwd);

// An operation of the person's own that is under way in a checkout: a merge, a cherry-pick or revert sequence, a rebase, a bisect.
// The app starts nothing on top of one, and never aborts one.
const OPERATIONS = { MERGE_HEAD: 'a merge', CHERRY_PICK_HEAD: 'a cherry-pick', REVERT_HEAD: 'a revert', sequencer: 'a cherry-pick or revert sequence', 'rebase-merge': 'a rebase', 'rebase-apply': 'a rebase or patch application', BISECT_LOG: 'a bisect' };
export async function operationInProgress(cwd) {
  for (const name of Object.keys(OPERATIONS)) {
    const result = await git(cwd, ['rev-parse', '--git-path', name]);
    if (result.code === 0 && result.stdout.trim() && existsSync(resolve(cwd, result.stdout.trim()))) return OPERATIONS[name];
  }
  return null;
}
async function refuseInProgress(cwd, { except } = {}) {
  const busy = await operationInProgress(cwd);
  if (busy && busy !== except) throw new Error('This folder has ' + busy + ' in progress. Finish or abort it, then try again.');
}

// Whether a merge is under way in this checkout, and which paths are still unmerged.
export async function mergeState(cwd) {
  const [head, unmerged] = await Promise.all([
    git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']),
    git(cwd, ['-c', 'core.quotepath=off', 'diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--diff-filter=U'])
  ]);
  return { merging: head.code === 0, unmerged: unmerged.stdout.split('\0').filter(Boolean) };
}

// What the index holds, against HEAD, for files that are not in conflict: { path: blob }. Taken when a merge stops, to tell later
// which files something else changed. Null when the merge touched too many files to note.
const SNAPSHOT_MAX = 20000;
export async function stagedSnapshot(cwd) {
  const result = await git(cwd, ['diff', '--cached', '--raw', '--no-renames', '-z', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', 'HEAD', '--']);
  if (result.code !== 0) return null;
  const parts = result.stdout.split('\0');
  const out = {};
  let count = 0;
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const fields = parts[i].split(' ');
    if (fields.at(-1) === 'U') continue;
    if (++count > SNAPSHOT_MAX) return null;
    out[parts[i + 1]] = fields[3] || '';
  }
  return out;
}
// Tracked files, outside `conflicted`, that differ from what the merge left: changed in the working folder, or staged since.
export async function changedOutside(cwd, snapshot, conflicted) {
  const [unstaged, now] = await Promise.all([
    git(cwd, ['-c', 'core.quotepath=off', 'diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all']),
    snapshot ? stagedSnapshot(cwd) : null
  ]);
  const names = new Set(unstaged.stdout.split('\0').filter(Boolean));
  if (snapshot && now) {
    for (const name of new Set([...Object.keys(snapshot), ...Object.keys(now)])) if (snapshot[name] !== now[name]) names.add(name);
  }
  return [...names].filter(name => !conflicted.has(name));
}

// Merges commit `sha` into the session's branch. Resolves { state: 'clean', head } or { state: 'conflict', files }; in the second
// case the merge is left as it stopped, for the person or the agent to finish or abort. Refuses uncommitted changes. The options
// make the merge independent of the person's merge.ff and similar settings.
export async function startUpdate(cwd, sha, message) {
  if (!COMMIT.test(sha)) throw new Error('That is not a commit.');
  await refuseInProgress(cwd);
  if (await trackedChanges(cwd)) throw new Error('This session has uncommitted changes. Commit them first, then update.');
  const result = await git(cwd, [...(await identity(cwd)), 'merge', '--ff', '--no-edit', '--no-verify', '--no-autostash', '--no-rerere-autoupdate', '-m', message, sha]);
  if (result.code === 0) return { state: 'clean', head: await headOf(cwd) };
  const now = await mergeState(cwd);
  const first = (result.stderr || result.stdout).trim().split('\n').find(line => line.trim()) || 'no reason given';
  if (now.merging && now.unmerged.length) return { state: 'conflict', files: now.unmerged };
  // Only the merge started here is rolled back.
  if (now.merging && (await git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim() === sha) await git(cwd, ['merge', '--abort']);
  throw new Error('Git could not update the branch: ' + first.slice(0, 300));
}
export async function abortMerge(cwd) {
  const result = await git(cwd, ['merge', '--abort']);
  if (result.code !== 0) throw new Error('Git could not abort the merge: ' + (result.stderr || result.stdout).trim().split('\n')[0]);
}
// The merge commit. Only `paths` are staged, each as it is now (a file that is gone is staged as deleted); nothing else the agent
// touched goes in. Hooks do not run, as for every commit the app makes.
export async function finishMerge(cwd, message, paths = []) {
  await refuseNamedHooks(cwd);
  const state = await mergeState(cwd);
  if (!state.merging) throw new Error('No merge is under way in this session.');
  const present = [], gone = [];
  for (const name of paths) {
    let exists = true;
    try { lstatSync(join(cwd, name)); } catch { exists = false; }
    (exists ? present : gone).push(name);
  }
  for (let i = 0; i < present.length; i += 200) await must(cwd, ['--literal-pathspecs', 'add', '-A', '--', ...present.slice(i, i + 200)]);
  for (let i = 0; i < gone.length; i += 200) await must(cwd, ['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '-q', '--', ...gone.slice(i, i + 200)]);
  const left = (await mergeState(cwd)).unmerged;
  if (left.length) throw new Error('Git still lists ' + left.slice(0, 3).join(', ') + (left.length > 3 ? ' and ' + (left.length - 3) + ' more' : '') + ' as unmerged.');
  await must(cwd, [...(await identity(cwd)), 'commit', '-m', message]);
  return headOf(cwd);
}
// A revert commit on the project's checked-out branch for a merge commit the app made. Refuses uncommitted changes and refuses
// to start on top of an operation of the person's own. A failed revert is rolled back only when it is the one started here.
export async function revertMerge(repo, sha) {
  if (!COMMIT.test(sha)) throw new Error('That is not a commit.');
  await refuseInProgress(repo);
  if (await trackedChanges(repo)) throw new Error('The project has uncommitted changes. Commit or stash them, then revert again.');
  const result = await git(repo, [...(await identity(repo)), 'revert', '-m', '1', '--no-edit', sha]);
  if (result.code !== 0) {
    const conflicted = lines((await git(repo, ['diff', '--name-only', '--no-ext-diff', '--no-textconv', '--diff-filter=U'])).stdout);
    const ours = (await git(repo, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'])).stdout.trim() === sha;
    if (ours) await git(repo, ['revert', '--abort']);
    if (conflicted.length && ours) throw new Error('The revert stopped on conflicts in ' + conflicted.slice(0, 3).join(', ') + ' and was rolled back. The base branch has changed since this merge; revert it by hand.');
    throw new Error('Git could not revert the merge: ' + ((result.stderr || result.stdout).trim().split('\n').find(line => line.trim()) || 'unknown error'));
  }
  return headOf(repo);
}
