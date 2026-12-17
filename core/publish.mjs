import { assertSafeRemoteConfig, commitAll, git as gitIn } from './git.mjs';
import { describeRemote, hideCredentials, pullRequestUrl, validBranch, validRemoteName } from './forge.mjs';
import { HttpError, clip, isDirectory, now } from './util.mjs';

const PUSH_SECONDS = 120, MAX_FILES = 200;
export const PUBLISHING = 'This session\'s branch is being published. Wait for it to finish.';
const bad = (message, status = 409) => new HttpError(status, message);

// Git must never wait for a person: no prompt on the terminal, no credential window, no ssh question.
// ssh must not ask a question either, unless the person chose how ssh runs: the environment or `core.sshCommand`
// (repository or global) then decides, and the time limit still ends a prompt. Only the variables to add are returned;
// core/git.mjs builds the rest of the environment. assertSafeRemoteConfig says which repository settings are refused.
export async function pushEnv(cwd) {
  const env = { GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never' };
  await assertSafeRemoteConfig(cwd);
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || (await git(cwd, ['config', '--get', 'core.sshCommand'])).stdout.trim()) return env;
  return { ...env, GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
}
// Every Git call goes through core/git.mjs. `network: true` only for the push itself.
export const git = (cwd, args, options) => gitIn(cwd, args, options);

// The folder holding the session's branch, or a refusal that says why there is none.
export function publishable(session) {
  const tree = session.meta.worktree;
  if (!tree || tree.removed || session.meta.closed || !isDirectory(tree.path)) {
    throw bad('This session has no worktree on disk, so there is no branch to publish. Only sessions that ran in their own worktree can be published.');
  }
  return tree;
}

async function remotesOf(cwd) {
  const names = (await git(cwd, ['remote'])).stdout.split('\n').map(name => name.trim()).filter(Boolean);
  const out = [];
  for (const name of names) {
    if (!validRemoteName(name)) continue;
    // Where the push goes decides the pull request page and the lookup: for a fork, the repository pushed to.
    const target = await git(cwd, ['remote', 'get-url', '--push', '--', name]);
    const raw = target.code === 0 ? target.stdout.trim() : '';
    const described = describeRemote(raw);
    out.push({ name, url: described.display, host: described.host, forge: described.forge, raw });
  }
  return out;
}

// What `git add -A` would commit: a path and a status each, from `git status`.
async function pending(cwd) {
  const parts = (await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'])).stdout.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i], codes = entry.slice(0, 2);
    if (entry.length < 4) continue;
    if (/[RC]/.test(codes)) i++;   // the old name follows
    files.push({ path: entry.slice(3), status: codes === '??' || codes.includes('A') ? 'added' : codes.includes('D') ? 'deleted' : /[RC]/.test(codes) ? 'renamed' : 'modified' });
  }
  return files;
}

function explain(result, remote, branch, cwd, pushSeconds) {
  const text = hideCredentials(result.stderr || result.stdout || '');
  if (result.timedOut) return 'Git did not finish within ' + pushSeconds + ' seconds, so the push was stopped. Check your connection, then try again.';
  if (/terminal prompts disabled|could not read (username|password)|authentication failed|permission denied|publickey|host key verification|invalid username or password|returned error: 40[13]|access denied|repository '[^']*' not found|repository not found|could not read from remote/i.test(text)) {
    return 'Git could not sign in to ' + remote + ', and AgentSutra will not ask for a password. Push this branch once from a terminal so Git saves your credentials: open ' + cwd + ' and run "git push ' + remote + ' ' + branch + '". Then publish again.';
  }
  if (/non-fast-forward|fetch first|\[rejected\]|stale info/i.test(text)) {
    return remote + ' already has a branch named ' + branch + ' with work this one does not include. Nothing was forced or overwritten. Rename the session or fetch that branch and merge it by hand.';
  }
  if (/protected branch|pre-receive hook declined|remote rejected/i.test(text)) {
    return remote + ' refused the push: ' + clip(text.split('\n').find(line => /rejected|declined|protected/i.test(line)) || 'it was rejected', 300).trim();
  }
  if (/could not resolve host|unable to access|connection (refused|timed out|reset)|network is unreachable/i.test(text)) {
    return 'Git could not reach ' + remote + '. Check your connection, then try again.';
  }
  return 'The push failed: ' + (clip(text.trim().split('\n').slice(-3).join(' '), 300) || 'Git gave no reason') + '.';
}

export function createPublish({ get, leaving, checks, touch, note, diff, pushSeconds = PUSH_SECONDS }) {
  async function plan(id) {
    const session = get(id);
    const tree = publishable(session);
    const [remotes, changed, seen] = await Promise.all([remotesOf(tree.path), pending(tree.path), diff(id)]);
    // What the changes panel cannot show in full, so the person knows what goes out unseen.
    const shown = new Map((seen.files || []).map(file => [file.path, file]));
    const files = changed.map(file => {
      const was = shown.get(file.path);
      const notShown = !was ? 'large' : was.binary ? 'binary' : was.truncated || !was.patch ? 'large' : undefined;
      return notShown ? { ...file, notShown } : file;
    });
    return {
      branch: tree.branch, baseBranch: tree.baseBranch || null,
      remotes: remotes.map(({ name, url, host, forge }) => ({ name, url, host, forge })),
      defaultRemote: remotes.some(entry => entry.name === 'origin') ? 'origin' : remotes[0]?.name || null,
      files: files.slice(0, MAX_FILES), moreFiles: Math.max(0, files.length - MAX_FILES),
      notShown: { large: files.filter(file => file.notShown === 'large').length, binary: files.filter(file => file.notShown === 'binary').length },
      published: session.meta.published || null
    };
  }

  async function publish(id, body) {
    const session = get(id);
    const { meta } = session;
    for (const key of Object.keys(body)) if (!['message', 'remote'].includes(key)) throw bad('Unknown field "' + key.slice(0, 40) + '".', 400);
    if (body.message !== undefined && typeof body.message !== 'string') throw bad('The commit message must be text.', 400);
    if (body.remote !== undefined && typeof body.remote !== 'string') throw bad('The remote must be a name such as origin.', 400);
    leaving(session);
    if (session.publishing) throw bad(PUBLISHING);
    const tree = publishable(session);
    const refuseIfBusy = () => {
      leaving(session);
      if (session.busy) throw bad('Wait for the agent to finish, or stop it first.');
      if (checks.running(session)) throw bad('Wait for the check to finish, or stop it first.');
    };
    refuseIfBusy();
    session.publishing = true;   // hub.mjs refuses discards, messages, checks and the like until this is cleared
    try {
      const branch = tree.branch;
      if (!validBranch(branch)) throw bad('The branch name ' + clip(String(branch), 60) + ' is not one AgentSutra will push. Publish it from a terminal.');
      if (tree.baseBranch && branch === tree.baseBranch) throw bad('This session\'s branch is the base branch, and AgentSutra never pushes that.');
      const here = (await git(tree.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      if (here !== branch) throw bad('The worktree is on ' + (here || 'no branch') + ', not on the session branch ' + branch + '. Switch it back, or push by hand.');

      const remotes = await remotesOf(tree.path);
      if (!remotes.length) throw bad('This project has no Git remote, so there is nowhere to push. Add one with "git remote add origin <address>", then try again.');
      const name = body.remote === undefined || body.remote === '' ? 'origin' : body.remote;
      if (!validRemoteName(name)) throw bad('That is not a valid remote name.', 400);
      const remote = remotes.find(entry => entry.name === name);
      if (!remote) throw bad('This project has no remote named ' + name + '. Its remotes are: ' + remotes.map(entry => entry.name).join(', ') + '.');
      await assertSafeRemoteConfig(tree.path);   // before anything is committed

      const [ahead, status, head0] = await Promise.all([
        git(tree.path, ['rev-list', '--count', tree.base + '..HEAD']),
        git(tree.path, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all']),
        git(tree.path, ['rev-parse', 'HEAD'])
      ]);
      const dirty = status.stdout.split('\n').some(Boolean);
      if (!dirty && (Number(ahead.stdout.trim()) || 0) === 0) throw bad('There is nothing to publish: this session has no changes since it started.');
      if (!dirty && meta.published?.head === head0.stdout.trim() && meta.published.remote === name) {
        throw bad('There is nothing new to push. ' + branch + ' was already published to ' + name + ' at this commit.');
      }

      const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim().slice(0, 2000) : meta.title;
      let committed = false;
      if (dirty) {
        try { committed = (await commitAll(tree.path, message)).committed; } catch (error) { throw bad('Git could not commit the changes: ' + hideCredentials(error.message)); }
        if (committed) note(session, 'Committed the changes: ' + message);
      }
      refuseIfBusy();   // the agent may have started while Git was working; the commit stays, nothing is pushed

      const head = (await git(tree.path, ['rev-parse', 'HEAD'])).stdout.trim();
      // Spelled out in full: this branch to the same name, never forced, never anything else.
      // Config must not widen it: no tags that follow the branch, no submodules. The group lets the time limit end Git's helpers too.
      const result = await git(tree.path, ['push', '--no-follow-tags', '--recurse-submodules=no', '--', name, 'refs/heads/' + branch + ':refs/heads/' + branch],
        { timeout: pushSeconds * 1000, group: true, network: true, env: await pushEnv(tree.path) });
      if (result.code !== 0) throw bad((committed ? 'The changes were committed, but not pushed. ' : '') + explain(result, name, branch, tree.path, pushSeconds));

      const url = pullRequestUrl(remote.raw, branch);
      const published = { remote: name, branch, head, url, at: now() };
      touch(session, { published });
      note(session, 'Pushed ' + branch + ' to ' + name + '.');
      return {
        published, committed, remoteUrl: remote.url, host: remote.host,
        message: url ? 'Pushed ' + branch + ' to ' + name + '. Open the address to create a pull request; nothing has been merged.'
          : 'Pushed ' + branch + ' to ' + name + '. AgentSutra does not know how to build a pull request address for this host, so open one there by hand.'
      };
    } finally { session.publishing = false; }
  }

  return { plan, publish };
}
