import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { savedKeys } from './export.mjs';
import { describeRemote, githubLink, hideCredentials, plain, validBranch } from './forge.mjs';
import { feedbackText } from './pull.mjs';
import { killTree, spawnProgram } from './proc.mjs';
import { git } from './publish.mjs';
import { HttpError, clip, isDirectory, which } from './util.mjs';

// Writing to GitHub, only when the person asks: creating the pull request, merging it, and the optional
// follow-up that sends failing checks and comments from the repository's own people to the agent.
// `gh` is found and run as in core/pull.mjs: no shell, a time limit, the same environment.

const GH_SECONDS = 60, MIN_KEY = 4, MAX_SENT = 300;
const MAX_TITLE = 256, MAX_BODY = 60000, MAX_SUBJECTS = 50;
const METHODS = { merge: '--merge', squash: '--squash', rebase: '--rebase' };
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const FOLLOW_MIN_MS = 60000, DEFAULT_ROUNDS = 3, MAX_ROUNDS = 10;
const bad = (message, status = 409) => new HttpError(status, message);

// Runs gh with text on its standard input. Returns { code, stdout, stderr }, or { missing } / { timedOut } / { error }.
function ghWrite(args, cwd, input) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1', GH_PAGER: '' };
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

const whyFailed = (result, what) => {
  if (result.missing) return 'The GitHub command-line tool (gh) is not installed. Install it from https://cli.github.com and run "gh auth login".';
  if (result.timedOut) return 'gh did not finish within ' + GH_SECONDS + ' seconds, so ' + what + ' may or may not have happened. Refresh the pull request to see.';
  if (result.error) return 'gh could not be started: ' + plain(clip(hideCredentials(result.error), 300)) + '.';
  const text = result.stderr || result.stdout || '';
  if (/gh auth login|not logged in|authentication|GH_TOKEN|HTTP 401|bad credentials/i.test(text)) return 'gh is not signed in to GitHub. Run "gh auth login" in a terminal, then try again.';
  return 'gh could not ' + what + ': ' + (plain(clip(hideCredentials(text), 400).trim().split('\n').filter(Boolean).slice(-2).join(' ')) || 'no reason given') + '.';
};

export function createPullWrite({ store, get, leaving, touch, note, pull, publish, send, followMs = FOLLOW_MIN_MS }) {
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
    const { tree, branch } = await target(session);
    const log = await git(tree.path, ['log', '--format=%s', '-n', String(MAX_SUBJECTS), tree.base + '..HEAD', '--']);
    const subjects = log.code === 0 ? log.stdout.split('\n').map(line => plain(line, 200).trim()).filter(Boolean) : [];
    return { title: session.meta.title || '', body: subjects.map(line => '- ' + line).join('\n'), base: validBranch(tree.baseBranch) ? tree.baseBranch : 'main', branch, draft: false };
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
    if (existing.available) throw bad('Pull request #' + existing.pull.number + ' already exists for ' + branch + '.');
    if (existing.reason !== 'no-pull-request') throw bad(existing.message);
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
      if ((running || unknown) && body.evenIfChecksNotGreen !== true) throw bad((running ? running + ' still running' : '') + (running && unknown ? ' and ' : '') + (unknown ? unknown + ' with an unknown result' : '') + '. Wait for the checks, or confirm that you want to merge anyway.');
      const args = ['pr', 'merge', String(p.number), '--repo', repo, METHODS[method], '--match-head-commit', p.headSha];
      if (body.deleteBranch === true) args.push('--delete-branch');
      const result = await ghWrite(args, tree.path, '');
      if (result.code !== 0) throw bad(whyFailed(result, 'merge the pull request'));
      note(session, 'Merged pull request #' + p.number + ' (' + method + '). The worktree was kept.');
      return { merged: true, number: p.number, ...(await pull(id)) };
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

  async function follow(session) {
    const id = session.meta.id;
    let f = session.meta.followUp;
    if (!f?.on || !idle(session)) return;
    if (session.meta.mode === 'full' && !f.fullAccessOk) return stopWith(session, id, 'the permission mode is now Full access, which you did not confirm for follow-up.');
    const read = await pull(id);
    if (!read.available) return;
    const p = read.pull;
    if (p.state !== 'open') return;
    f = session.meta.followUp;
    if (!f?.on || !idle(session)) return;
    let sent = readSent(id);
    if (f.pull !== p.number) {   // a different pull request starts again
      f = { ...f, pull: p.number, rounds: 0 };
      sent = [];
      writeSent(id, sent);
      touch(session, { followUp: f });
    }
    // The commits the last round made are published only when the person turned that on, and never forced.
    if (f.push && f.rounds > 0 && p.stale?.relation === 'older' && p.stale.branchHead !== session.meta.published?.head && session.followPushTried !== p.stale.branchHead) {
      session.followPushTried = p.stale.branchHead;
      try { await publish(id, {}); note(session, 'Follow-up pushed the branch.'); } catch (error) { note(session, 'Follow-up could not push the branch: ' + clip(String(error.message), 300)); }
      return;
    }
    if (f.rounds >= f.max) return;
    const seen = new Set(sent);
    const failed = p.checks.filter(check => check.status === 'failed' && !seen.has('check:' + check.name + '@' + p.headSha));
    const trusted = item => TRUSTED.has(item.association) && !seen.has(item.key);
    const reviews = p.reviews.filter(trusted), comments = p.comments.filter(trusted), inline = p.inline.filter(trusted);
    if (!failed.length && !reviews.length && !comments.length && !inline.length) return;
    const text = feedbackText({ ...p, checks: failed, reviews, comments, inline }, null);
    if (!text || !idle(session) || !session.meta.followUp?.on) return;
    send(id, text);
    const keys = [...failed.map(check => 'check:' + check.name + '@' + p.headSha), ...reviews.map(item => item.key), ...comments.map(item => item.key), ...inline.map(item => item.key)];
    writeSent(id, [...sent, ...keys]);
    const rounds = f.rounds + 1;
    touch(session, { followUp: { ...f, rounds } });
    const why = [failed.length && failed.length + (failed.length === 1 ? ' failing check' : ' failing checks'), (reviews.length + comments.length + inline.length) && (reviews.length + comments.length + inline.length) + ' from the repository\'s owners, members or collaborators'].filter(Boolean).join(' and ');
    note(session, 'Follow-up round ' + rounds + ' of ' + f.max + ': sent ' + why + ' on pull request #' + p.number + ' to the agent.');
  }

  let timer = null;
  const running = new Set();
  function start(sessions) {
    if (timer) return;
    timer = setInterval(async () => {
      for (const session of sessions()) {
        if (!session.meta.followUp?.on || running.has(session)) continue;
        running.add(session);
        try { await follow(session); } catch { /* the next round tries again */ } finally { running.delete(session); }
      }
    }, Math.max(followMs, 1)).unref();
  }
  const stop = () => { clearInterval(timer); timer = null; };

  return { pullDraft: draft, pullCreate: create, pullMerge: merge, followSet: setFollow, followStart: start, followStop: stop };
}
