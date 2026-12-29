import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { savedKeys } from './export.mjs';
import { describeRemote, githubLink, hideCredentials, plain, validBranch, validRemoteName } from './forge.mjs';
import { feedbackBatch } from './pull.mjs';
import { killTree, spawnProgram } from './proc.mjs';
import { ghEnv, neutralFolder } from './git.mjs';
import { git, pushEnv } from './publish.mjs';
import { HttpError, clip, isDirectory, now, which } from './util.mjs';

// Writing to GitHub, only when the person asks: creating the pull request, merging it, and the optional
// follow-up that sends failing checks and comments from the repository's own people to the agent.
// `gh` is found and run as in core/pull.mjs: no shell, a time limit, the same environment.

const GH_SECONDS = 60, MIN_KEY = 4, MAX_SENT = 300;
const MAX_TITLE = 256, MAX_BODY = 60000, MAX_SUBJECTS = 50;
const METHODS = { merge: '--merge', squash: '--squash', rebase: '--rebase' };
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const FOLLOW_LIMIT = 30000;
const STOP_WAIT_MS = 4000;
export const FOLLOW_MIN_MS = 60000, DEFAULT_ROUNDS = 3, MAX_ROUNDS = 10;
// What an unattended push may carry. Anything under these names runs code with the repository's secrets or on a developer's machine.
const PUSH_BYTES = 5 * 1024 * 1024, PUSH_SCAN_BYTES = 50 * 1024 * 1024, PUSH_FILES = 200, PUSH_SECONDS = 120, PUSH_TRIES = 3, CHECK_NAME = 100;
const CI_DIRECTORIES = ['.github', '.circleci', '.buildkite', '.githooks', '.husky'];
const CI_FILES = ['.gitlab-ci.yml', 'azure-pipelines.yml', 'jenkinsfile'];
const bad = (message, status = 409) => new HttpError(status, message);

// Runs gh with text on its standard input. Returns { code, stdout, stderr }, or { missing } / { timedOut } / { error }.
// It is started in an empty folder of the app's, never in the session's folder: gh runs Git to look for a repository
// there, and the repository is always named with --repo instead.
function ghWrite(args, _cwd, input) {
  const env = ghEnv({ GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1', GH_PAGER: '' });
  const cwd = neutralFolder();
  const program = process.env.AGENTSUTRA_GH || 'gh';
  if (!which(program, env)) return Promise.resolve({ missing: true });
  return new Promise(resolve => {
    let child, out = '', err = '', settled = false;
    const done = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const stop = () => { try { killTree(child, 'SIGKILL'); child.kill('SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { stop(); done({ timedOut: true }); }, GH_SECONDS * 1000);
    try { child = spawnProgram(program, args, { cwd, env, stdin: 'pipe' }); } catch (error) { return done({ error: String(error.message) }); }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { out = (out + chunk).slice(-20000); });
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-4000); });
    child.stdin.on('error', () => {});
    child.once('error', error => done(error.code === 'ENOENT' ? { missing: true } : { error: String(error.message) }));
    child.once('close', code => done({ code, stdout: out, stderr: err }));
    child.stdin.end(input ?? '');
  });
}

// The line of gh's output that carries the reason. Lines that advise flags this app never uses (--auto, --admin) are dropped.
const REASON = /not mergeable|policy|required|protected|conflict|prohibit|block|queue|review|status check|cannot|can't|failed|denied|not allowed/i;
const BRANCH_RULES = /base branch policy|branch protection|protected branch|required (status )?checks?|required reviews?|review is required|approving review|at least \d+ (approving )?review/i;
function reasonOf(text) {
  const lines = text.split('\n').map(line => line.replace(/^[\s!X✓*-]+/, '').trim()).filter(line => line && !/--[a-z]/i.test(line) && !/administrator privileges/i.test(line));
  return lines.find(line => REASON.test(line)) || lines[lines.length - 1] || '';
}
const whyFailed = (result, what) => {
  if (result.missing) return 'The GitHub command-line tool (gh) is not installed. Install it from https://cli.github.com and run "gh auth login".';
  if (result.timedOut) return 'gh did not finish within ' + GH_SECONDS + ' seconds, so ' + what + ' may or may not have happened. Refresh the pull request to see.';
  if (result.error) return 'gh could not be started: ' + plain(clip(hideCredentials(result.error), 300)) + '.';
  const text = hideCredentials(result.stderr || result.stdout || '');
  if (/gh auth login|not logged in|authentication|GH_TOKEN|HTTP 401|bad credentials/i.test(text)) return 'gh is not signed in to GitHub. Run "gh auth login" in a terminal, then try again.';
  const reason = plain(clip(reasonOf(text), 300)).replace(/[.\s]+$/, '');
  let next = '';
  if (what.includes('merge')) {
    if (BRANCH_RULES.test(text)) next = ' GitHub\'s branch rules block this merge: required reviews or checks are not met. Merge on GitHub when they are.';
    else if (/conflict/i.test(text)) next = ' The branch conflicts with its base. Update the branch, publish it, then try again.';
  }
  return 'gh could not ' + what + ': ' + (reason || 'no reason given') + '.' + next;
};

export function createPullWrite({ store, get, leaving, touch, note, pull, publish, send, followMs = FOLLOW_MIN_MS }) {
  let stopped = false;   // set when the app is closing: no round starts another step
  // The session's own published branch on a GitHub remote, or a refusal that says why not.
  async function target(session) {
    const { meta } = session, published = meta.published, tree = meta.worktree;
    if (!published) throw bad('Publish this session\'s branch first. A pull request needs a branch on GitHub.');
    if (!tree || tree.removed || meta.closed || !isDirectory(tree.path)) throw bad('This session\'s worktree was removed, so its pull request cannot be changed here. Use GitHub.');
    if (!validBranch(published.branch) || published.branch !== tree.branch) throw bad('Only the session\'s own published branch can be the head of a pull request.');
    const url = await git(tree.path, ['remote', 'get-url', '--push', '--', published.remote]);
    const { forge, parts } = describeRemote(url.code === 0 ? url.stdout.trim() : '');
    if (forge !== 'github') throw bad('The remote ' + published.remote + ' is not on GitHub, so AgentSutra cannot create or merge a pull request for it.');
    return { tree, branch: published.branch, repo: 'github.com/' + parts.join('/') };
  }
  const guard = session => {
    leaving(session);
    if (session.publishing) throw bad('This session\'s branch is being published. Wait for it to finish.');
    if (session.pullWriting) throw bad('A pull request change is already running for this session.');
  };
  const keyIn = text => savedKeys(store).some(key => typeof key === 'string' && key.length >= MIN_KEY && text.includes(key));

  // What the form starts with: the session's title and one line per commit on the branch.
  async function draft(id) {
    const session = get(id);
    const { tree, branch, repo } = await target(session);
    const existing = await pull(id);
    const previous = existing.available && existing.pull.state !== 'open' ? { number: existing.pull.number, state: existing.pull.state } : null;
    const log = await git(tree.path, ['log', '--format=%s', '-n', String(MAX_SUBJECTS), tree.base + '..HEAD', '--']);
    const subjects = log.code === 0 ? log.stdout.split('\n').map(line => plain(line, 200).trim()).filter(Boolean) : [];
    return { title: session.meta.title || '', body: subjects.map(line => '- ' + line).join('\n'), base: validBranch(tree.baseBranch) ? tree.baseBranch : 'main', branch, draft: false, repo: repo.replace(/^github\.com\//, ''), remote: session.meta.published.remote, previous };
  }

  async function create(id, body) {
    const session = get(id);
    for (const key of Object.keys(body)) if (!['title', 'body', 'base', 'draft'].includes(key)) throw bad('Unknown field "' + key.slice(0, 40) + '".', 400);
    if (typeof body.title !== 'string' || !body.title.trim()) throw bad('Write a title for the pull request.', 400);
    if (/[\r\n\0]/.test(body.title) || body.title.length > MAX_TITLE) throw bad('The title must be one line of at most ' + MAX_TITLE + ' characters.', 400);
    if (body.body !== undefined && (typeof body.body !== 'string' || body.body.length > MAX_BODY || body.body.includes('\0'))) throw bad('The description must be text of at most ' + MAX_BODY + ' characters.', 400);
    if (!validBranch(body.base)) throw bad('That is not a branch name AgentSutra will use as the base.', 400);
    if (body.draft !== undefined && typeof body.draft !== 'boolean') throw bad('Draft must be true or false.', 400);
    const title = body.title.trim(), text = body.body ?? '';
    if (keyIn(title)) throw bad('The title contains a saved key or credential. Remove it, then try again.', 400);
    if (keyIn(text)) throw bad('The description contains a saved key or credential. Remove it, then try again.', 400);
    guard(session);
    const { tree, branch, repo } = await target(session);
    if (body.base === branch) throw bad('The base branch is the session\'s own branch. Choose the branch the work should go into.', 400);
    const existing = await pull(id);
    // A pull request that is closed or merged does not stand in the way of a new one from the same branch.
    if (existing.available && existing.pull.state === 'open') throw bad('Pull request #' + existing.pull.number + ' already exists for ' + branch + '.');
    if (!existing.available && existing.reason !== 'no-pull-request') throw bad(existing.message);
    session.pullWriting = true;
    try {
      // Spelled out in full: this repository, this branch as the head, the chosen base. Never --fill, never a fork.
      const args = ['pr', 'create', '--repo', repo, '--head', branch, '--base', body.base, '--title=' + title, '--body-file', '-'];
      if (body.draft === true) args.push('--draft');
      const result = await ghWrite(args, tree.path, text);
      if (result.code !== 0) throw bad(whyFailed(result, 'create the pull request'));
      const url = githubLink(result.stdout.trim().split('\n').filter(Boolean).pop() || '');
      note(session, 'Created a pull request for ' + branch + ' into ' + body.base + (body.draft === true ? ' (draft)' : '') + '.');
      return { created: true, url };
    } finally { session.pullWriting = false; }
  }

  async function merge(id, body) {
    const session = get(id);
    for (const key of Object.keys(body)) if (!['method', 'expectedHead', 'deleteBranch', 'evenIfChecksNotGreen'].includes(key)) throw bad('Unknown field "' + key.slice(0, 40) + '".', 400);
    const method = body.method ?? 'merge';
    if (!Object.hasOwn(METHODS, method)) throw bad('The merge method must be merge, squash or rebase.', 400);
    if (typeof body.expectedHead !== 'string' || !/^[0-9a-f]{40}$/i.test(body.expectedHead)) throw bad('Say which commit you are merging: expectedHead must be a full commit id.', 400);
    for (const key of ['deleteBranch', 'evenIfChecksNotGreen']) if (body[key] !== undefined && typeof body[key] !== 'boolean') throw bad(key + ' must be true or false.', 400);
    guard(session);
    const { tree, repo } = await target(session);
    session.pullWriting = true;
    try {
      // Read again now, so the decision is made on what GitHub says at this moment.
      const read = await pull(id);
      if (!read.available) throw bad(read.message);
      const p = read.pull;
      if (p.state !== 'open') throw bad('Pull request #' + p.number + ' is ' + p.state + ', not open, so it was not merged.');
      if (p.isDraft) throw bad('Pull request #' + p.number + ' is a draft. Mark it ready for review on GitHub first.');
      if (!p.headSha || p.headSha !== body.expectedHead.toLowerCase()) throw bad('The pull request changed after you looked at it: its head is now ' + (p.headSha ? p.headSha.slice(0, 7) : 'unknown') + ', not ' + body.expectedHead.slice(0, 7) + '. Refresh it, check again, then merge.');
      const { failed, running, unknown } = p.summary;
      if (failed) throw bad(failed + (failed === 1 ? ' check has' : ' checks have') + ' failed, so the pull request was not merged.');
      if (!p.summary.total && body.evenIfChecksNotGreen !== true) throw bad('No checks have reported yet. Wait for them, or confirm that you want to merge anyway.');
      if ((running || unknown) && body.evenIfChecksNotGreen !== true) throw bad((running ? running + ' still running' : '') + (running && unknown ? ' and ' : '') + (unknown ? unknown + ' with an unknown result' : '') + '. Wait for the checks, or confirm that you want to merge anyway.');
      const args = ['pr', 'merge', String(p.number), '--repo', repo, METHODS[method], '--match-head-commit', p.headSha];
      if (body.deleteBranch === true) args.push('--delete-branch');
      const result = await ghWrite(args, tree.path, '');
      if (result.code !== 0) throw bad(whyFailed(result, 'merge the pull request'));
      // Exit code 0 can also mean GitHub only queued the merge or turned on auto-merge. Say merged only when GitHub says so.
      const after = await pull(id);
      if (after.available && after.pull.state === 'merged') {
        note(session, 'Merged pull request #' + p.number + ' (' + method + '). The worktree was kept.');
        return { merged: true, number: p.number, ...after };
      }
      const message = 'GitHub accepted the request to merge pull request #' + p.number + ' but has not merged it yet. It is queued, or waiting for GitHub\'s requirements such as reviews or checks. Refresh the pull request later to see whether it merged.';
      note(session, 'Asked GitHub to merge pull request #' + p.number + ' (' + method + '). GitHub has not merged it yet: it is queued or waiting for its requirements.');
      return { merged: false, requested: true, number: p.number, message, ...after };
    } finally { session.pullWriting = false; }
  }

  // ---- follow-up ------------------------------------------------------------------------------------
  const sentFile = id => join(store.sessionDir(id), 'follow-up.json');
  function readSent(id) {
    try { const list = JSON.parse(readFileSync(sentFile(id), 'utf8')); return Array.isArray(list) ? list.filter(key => typeof key === 'string') : []; } catch { return []; }
  }
  function writeSent(id, list) {
    mkdirSync(store.sessionDir(id), { recursive: true });
    writeFileSync(sentFile(id), JSON.stringify(list.slice(-MAX_SENT)), { mode: 0o600 });
  }

  // Only the person's own request through the interface reaches this; nothing an agent or a device sends does.
  function setFollow(id, body) {
    const session = get(id);
    leaving(session);
    for (const key of Object.keys(body)) if (!['on', 'maxRounds', 'push', 'confirmFullAccess'].includes(key)) throw bad('Unknown field "' + key.slice(0, 40) + '".', 400);
    for (const key of ['on', 'push', 'confirmFullAccess']) if (body[key] !== undefined && typeof body[key] !== 'boolean') throw bad(key + ' must be true or false.', 400);
    if (body.maxRounds !== undefined && !(Number.isInteger(body.maxRounds) && body.maxRounds >= 1 && body.maxRounds <= MAX_ROUNDS)) throw bad('The number of rounds must be a whole number from 1 to ' + MAX_ROUNDS + '.', 400);
    const was = session.meta.followUp || { on: false, max: DEFAULT_ROUNDS, rounds: 0, push: false, fullAccessOk: false, pull: 0 };
    const next = { ...was };
    if (body.maxRounds !== undefined) next.max = body.maxRounds;
    if (body.push !== undefined) next.push = body.push;
    if (body.on === true) {
      if (!session.meta.published) throw bad('Publish the branch first. Follow-up looks at the pull request of the published branch.');
      if (session.meta.mode === 'full' && body.confirmFullAccess !== true) throw bad('This session has Full access, so the agent will run without asking. Confirm that you want follow-up on with Full access, or change the permission mode first.');
      next.on = true;
      next.fullAccessOk = session.meta.mode === 'full';
      next.stopped = undefined;
      if (!was.on) { next.rounds = 0; next.pull = 0; }   // turning it on again starts a new count
    } else if (body.on === false) { next.on = false; next.stopped = undefined; }
    touch(session, { followUp: next });
    return next;
  }

  const idle = session => !session.busy && !session.permissions?.size && session.meta.status === 'idle' && !session.publishing && !session.pullWriting && !session.removing && !session.gone && !session.meta.closed;
  const stopWith = (session, id, reason) => {
    const was = session.meta.followUp;
    touch(session, { followUp: { ...was, on: false, stopped: reason } });
    note(session, 'Follow-up stopped: ' + reason);
  };

  const pushOff = (session, f, reason) => {
    touch(session, { followUp: { ...(session.meta.followUp || f), push: false } });
    note(session, 'Follow-up did not push the branch, and "Push the branch after each follow-up" is now off: ' + reason + ' Read the diff, then publish by hand with Publish branch.');
  };

  // What an unattended push would carry, read with Git plumbing: the paths, sizes and contents of everything between the
  // last published commit and HEAD. Returns the reason not to push, or '' when nothing in it needs a person.
  async function inspect(tree, from) {
    const raw = await git(tree.path, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', from, 'HEAD', '--']);
    if (raw.code !== 0) return 'the changes since the last publish could not be read.';
    const parts = raw.stdout.split('\0');
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const fields = parts[i].replace(/^:/, '').split(' ');
      files.push({ path: parts[i + 1], mode: fields[1], sha: fields[3], status: fields[4] });
    }
    if (files.length > PUSH_FILES) return files.length + ' files changed, more than the ' + PUSH_FILES + ' follow-up will push on its own.';
    for (const file of files) {
      const segments = file.path.toLowerCase().split('/');
      const name = segments[segments.length - 1];
      if (segments.slice(0, -1).some(part => CI_DIRECTORIES.includes(part)) || CI_FILES.includes(name)) return 'it changes ' + plain(file.path, 80) + ', which can run code with the repository\'s secrets or on other machines.';
      if (keyIn(file.path)) return 'a file name contains a saved key or credential.';
    }
    let scanned = 0;
    for (const file of files) {
      if (file.mode === '160000' || file.status === 'D') continue;   // a submodule pointer holds no content; a deletion adds none
      if (!/^[0-9a-f]{40,64}$/.test(file.sha || '') || /^0+$/.test(file.sha)) return 'a changed file could not be identified.';
      const size = Number((await git(tree.path, ['cat-file', '-s', file.sha])).stdout.trim());
      if (!Number.isFinite(size)) return 'a file could not be read.';
      if (size > PUSH_BYTES) return plain(file.path, 80) + ' is larger than 5 MB.';
      scanned += size;
      if (scanned > PUSH_SCAN_BYTES) return 'the changed files are too large to check.';
      const blob = await git(tree.path, ['cat-file', 'blob', file.sha]);
      if (blob.code !== 0) return 'a file could not be read.';
      if (keyIn(blob.stdout)) return 'a changed file contains a saved key or credential.';
    }
    return '';
  }

  // Publishes the commits a follow-up round made, to the remote the person published to and nowhere else, never committing,
  // never forced. A temporary failure is tried again on a later poll, at most PUSH_TRIES times; a refusal is final for this commit.
  async function followPush(session, id, head) {
    const state = session.followPush?.head === head ? session.followPush : (session.followPush = { head, tries: 0, done: false });
    const f = session.meta.followUp, published = session.meta.published, tree = session.meta.worktree;
    const final = text => { state.done = true; if (text) note(session, text); };
    const refuse = reason => { state.done = true; pushOff(session, f, reason); };
    if (!published || !tree || tree.removed || !isDirectory(tree.path)) return final();
    const remote = published.remote, branch = published.branch;
    if (!validRemoteName(remote) || !validBranch(branch) || branch !== tree.branch || (tree.baseBranch && branch === tree.baseBranch)) return refuse('the branch is not the one you published.');
    if (!idle(session)) return;
    session.publishing = true;   // the agent cannot be messaged while Git works
    try {
      const here = (await git(tree.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      if (stopped) return;
      if (here !== branch) return refuse('the worktree is on ' + (here || 'no branch') + ', not on ' + branch + '.');
      const status = await git(tree.path, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all']);
      if (stopped) return;
      if (status.code !== 0) return refuse('the worktree could not be read.');
      if (status.stdout.split('\n').some(Boolean)) return final('Follow-up did not push the branch: the agent left changes that are not committed. They are waiting for you to review and publish them with Publish branch.');
      const reason = await inspect(tree, published.head || '');
      if (stopped) return;
      if (reason) return refuse(reason);
      let env;
      try { env = await pushEnv(tree.path); } catch (error) { return refuse(error.message.replace(/^This/, 'this').replace(/\.$/, '') + '.'); }
      if (stopped) return;
      const result = await git(tree.path, ['push', '--no-follow-tags', '--recurse-submodules=no', '--', remote, 'refs/heads/' + branch + ':refs/heads/' + branch],
        { timeout: PUSH_SECONDS * 1000, group: true, network: true, env });
      if (result.code !== 0) {
        state.tries++;
        const why = plain(clip(hideCredentials(result.timedOut ? 'Git did not finish within ' + PUSH_SECONDS + ' seconds' : (result.stderr || result.stdout || '').trim().split('\n').slice(-2).join(' ')), 300)) || 'no reason given';
        if (state.tries >= PUSH_TRIES) return final('Follow-up could not push the branch after ' + state.tries + ' tries and will not try again for this commit: ' + why + '. Publish it by hand.');
        return note(session, 'Follow-up could not push the branch (try ' + state.tries + ' of ' + PUSH_TRIES + '), and will try again: ' + why);
      }
      touch(session, { published: { ...published, head: (await git(tree.path, ['rev-parse', 'HEAD'])).stdout.trim(), at: now() } });
      final('Follow-up pushed the branch to ' + remote + '.');
    } finally { session.publishing = false; }
  }

  async function follow(session) {
    const id = session.meta.id;
    let f = session.meta.followUp;
    if (!f?.on || !idle(session)) return;
    if (session.meta.mode === 'full' && !f.fullAccessOk) return stopWith(session, id, 'the permission mode is now Full access, which you did not confirm for follow-up.');
    const read = await pull(id);
    if (stopped || !read.available) return;
    const p = read.pull;
    if (p.state !== 'open') return;
    f = session.meta.followUp;
    if (!f?.on || !idle(session)) return;
    // The mode can change while GitHub is being read, so it is checked again before anything is sent.
    if (session.meta.mode === 'full' && !f.fullAccessOk) return stopWith(session, id, 'the permission mode is now Full access, which you did not confirm for follow-up.');
    // The round count belongs to the session, not to a pull request: closing and reopening cannot start it again.
    if (!f.pull) { f = { ...f, pull: p.number }; touch(session, { followUp: f }); }
    else if (f.pull !== p.number) return stopWith(session, id, 'the pull request for this branch changed from #' + f.pull + ' to #' + p.number + '. Turn follow-up on again if you want it for the new one.');
    const sent = readSent(id);
    const published = session.meta.published;
    if (f.push && f.rounds > 0 && published && p.stale?.relation === 'older' && p.stale.branchHead !== published.head && !(session.followPush?.head === p.stale.branchHead && session.followPush.done)) {
      await followPush(session, id, p.stale.branchHead);
      return;
    }
    if (f.rounds >= f.max) return;
    const seen = new Set(sent);
    // Check names come from whoever installed a check, so only a short name and a validated link go out, never output or summaries.
    const failed = p.checks.filter(check => check.status === 'failed' && !seen.has('check:' + check.name + '@' + p.headSha))
      .map(check => ({ ...check, name: plain(check.name, CHECK_NAME), full: check.name }));
    const trusted = item => TRUSTED.has(item.association) && !seen.has(item.key);
    const reviews = p.reviews.filter(trusted), comments = p.comments.filter(trusted), inline = p.inline.filter(trusted);
    const batch = feedbackBatch({ ...p, checks: failed, reviews, comments, inline }, null, FOLLOW_LIMIT);
    if (!batch || !idle(session) || !session.meta.followUp?.on) return;
    send(id, batch.text);
    const keyOf = item => item.full !== undefined ? 'check:' + item.full + '@' + p.headSha : item.key;
    const going = batch.included;
    writeSent(id, [...sent, ...going.map(keyOf)]);
    const rounds = f.rounds + 1;
    touch(session, { followUp: { ...f, rounds } });
    const checks = going.filter(item => item.full !== undefined).length, talk = going.length - checks;
    const why = [checks && checks + (checks === 1 ? ' failing check' : ' failing checks'), talk && talk + ' from the repository\'s owners, members or collaborators'].filter(Boolean).join(' and ');
    note(session, 'Follow-up round ' + rounds + ' of ' + f.max + ': sent ' + why + ' on pull request #' + p.number + ' to the agent.' + (batch.left ? ' ' + batch.left + (batch.left === 1 ? ' more item was' : ' more items were') + ' left for the next round.' : ''));
  }

  let timer = null;
  const running = new Map();   // session -> the round that is running for it
  function start(sessions) {
    if (timer) return;
    stopped = false;
    timer = setInterval(() => {
      for (const session of sessions()) {
        if (stopped) return;
        if (!session.meta.followUp?.on || running.has(session)) continue;
        const round = follow(session).catch(() => { /* the next round tries again */ }).finally(() => running.delete(session));
        running.set(session, round);
      }
    }, Math.max(followMs, 1)).unref();
  }
  // Settles when the rounds that were running have stopped. A round checks `stopped` before each step, so what is left to wait for is
  // the one Git or gh program that is running: until it ends, Windows will not let the session's folder be removed.
  function stop() {
    clearInterval(timer); timer = null; stopped = true;
    return Promise.race([Promise.allSettled([...running.values()]), new Promise(done => setTimeout(done, STOP_WAIT_MS).unref())]);
  }

  return { pullDraft: draft, pullCreate: create, pullMerge: merge, followSet: setFollow, followStart: start, followStop: stop };
}
