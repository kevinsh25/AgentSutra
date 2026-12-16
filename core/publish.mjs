import { commitAll } from './git.mjs';
import { describeRemote, hideCredentials, pullRequestUrl, validBranch, validRemoteName } from './forge.mjs';
import { run } from './proc.mjs';
import { HttpError, clip, isDirectory, now } from './util.mjs';

const PUSH_SECONDS = 120;
const bad = (message, status = 409) => new HttpError(status, message);

// Git must never wait for a person: no prompt on the terminal, no credential window, no ssh question.
function quietEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never' };
  delete env.GIT_ASKPASS; delete env.SSH_ASKPASS;
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}
export const git = (cwd, args, options) => run('git', args, { cwd, env: quietEnv(), ...options });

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
    const url = await git(cwd, ['remote', 'get-url', '--', name]);
    const described = describeRemote(url.code === 0 ? url.stdout.trim() : '');
    // Where the push goes is shown; the address for the pull request page comes from the address the remote is read from.
    const target = await git(cwd, ['remote', 'get-url', '--push', '--', name]);
    out.push({ name, url: target.code === 0 ? describeRemote(target.stdout.trim()).display : described.display, host: described.host, forge: described.forge, raw: url.stdout.trim() });
  }
  return out;
}

function explain(result, remote, branch, cwd) {
  const text = hideCredentials(result.stderr || result.stdout || '');
  if (result.timedOut) return 'Git did not finish within ' + PUSH_SECONDS + ' seconds, so the push was stopped. Check your connection, then try again.';
  if (/terminal prompts disabled|could not read (username|password)|authentication failed|permission denied|publickey|host key verification|invalid username or password|returned error: 40[13]|access denied|repository not found|could not read from remote/i.test(text)) {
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

export function createPublish({ get, leaving, checks, touch, note }) {
  const running = new Set();

  async function plan(id) {
    const session = get(id);
    const tree = publishable(session);
    const remotes = await remotesOf(tree.path);
    return {
      branch: tree.branch, baseBranch: tree.baseBranch || null,
      remotes: remotes.map(({ name, url, host, forge }) => ({ name, url, host, forge })),
      defaultRemote: remotes.some(entry => entry.name === 'origin') ? 'origin' : remotes[0]?.name || null,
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
    const tree = publishable(session);
    const refuseIfBusy = () => {
      leaving(session);
      if (session.busy) throw bad('Wait for the agent to finish, or stop it first.');
      if (checks.running(session)) throw bad('Wait for the check to finish, or stop it first.');
    };
    refuseIfBusy();
    if (running.has(id)) throw bad('This session is already being published.');
    running.add(id);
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

      const [ahead, status, head0] = await Promise.all([
        git(tree.path, ['rev-list', '--count', tree.base + '..HEAD']),
        git(tree.path, ['status', '--porcelain', '--untracked-files=all']),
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
      const result = await git(tree.path, ['push', '--', name, 'refs/heads/' + branch + ':refs/heads/' + branch], { timeout: PUSH_SECONDS * 1000 });
      if (result.code !== 0) throw bad((committed ? 'The changes were committed, but not pushed. ' : '') + explain(result, name, branch, tree.path));

      const url = pullRequestUrl(remote.raw, branch);
      const published = { remote: name, branch, head, url, at: now() };
      touch(session, { published });
      note(session, 'Pushed ' + branch + ' to ' + name + '.');
      return {
        published, committed, remoteUrl: remote.url, host: remote.host,
        message: url ? 'Pushed ' + branch + ' to ' + name + '. Open the address to create a pull request; nothing has been merged.'
          : 'Pushed ' + branch + ' to ' + name + '. AgentSutra does not know how to build a pull request address for this host, so open one there by hand.'
      };
    } finally { running.delete(id); }
  }

  return { plan, publish };
}
