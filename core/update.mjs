// Bringing a session's branch up to date with the project's base branch, handing conflicts to the agent, and undoing a merge
// the app made. All Git goes through core/git.mjs. See docs/review.md.
//
// An update is a merge of the base branch into the session's branch, never a rebase: the branch may be published already and the
// app never rewrites history. While a merge has stopped on conflicts the session's `update` record says so (it is saved with the
// session, so it survives a restart) and the commit, merge, publish, pull request and hand-off buttons are refused.
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { plain } from './forge.mjs';
import * as git from './git.mjs';
import { HttpError, isDirectory, now, writeAtomic } from './util.mjs';

const MAX_NAMES = 500;        // conflicted files kept in the record
const MAX_SHOWN = 100;        // and shown
const MAX_ASKED = 40;         // names put in the message to the agent
const MAX_SCAN_BYTES = 5 * 1024 * 1024;
// A conflict has both a start and an end marker. `conflict-marker-size` (a .gitattributes setting, which an agent can write) makes
// them longer than 7 characters, so any length of 7 or more counts.
const MARKERS = [/^<{7,}(?: |$)/m, /^>{7,}(?: |$)/m];
const clean = (name, max = 200) => plain(String(name), max).replace(/\s+/g, ' ').trim();

export const UNFINISHED = 'An update from the base branch has stopped on conflicts. Finish it or abort it in the Review panel first.';

export function createUpdate({ store, get, leaving, touch, rest, checkpoints, send, note }) {
  const locked = new Set();   // project folders whose base branch is being changed right now (a merge into it, or a revert)
  const snapshotFile = id => join(store.sessionDir(id), 'update-staged.json');
  const readSnapshot = id => { try { return JSON.parse(readFileSync(snapshotFile(id), 'utf8')); } catch { return null; } };
  const dropSnapshot = id => rmSync(snapshotFile(id), { force: true });

  // Only one change to a project's checked-out branch at a time: a merge of a session, or a revert. Returns the release function.
  function lockRepo(repo) {
    if (locked.has(repo)) throw new HttpError(409, 'The project\'s branch is being changed by another session right now. Try again in a moment.');
    locked.add(repo);
    return () => locked.delete(repo);
  }
  // While a flag is set the hub refuses everything else that writes to the session (see `leaving` in core/hub.mjs).
  async function exclusive(session, flag, work) {
    if (session.updating || session.reverting) throw new HttpError(409, 'An update or a revert is already running for this session.');
    session[flag] = true;
    try { return await work(); } finally { session[flag] = false; }
  }

  // The worktree of a session that can be updated, or a refusal that says why not.
  function treeOf(session) {
    const { meta } = session;
    leaving(session);
    const tree = meta.worktree;
    if (!tree || tree.removed || meta.closed || !isDirectory(tree.path)) throw new HttpError(409, 'This session has no worktree on disk, so there is nothing to update.');
    if (!tree.baseBranch) throw new HttpError(409, 'This session was not made from a named branch, so there is no base branch to update from.');
    return tree;
  }

  // Unfinished work refuses these paths. Reads the saved record only, so it is cheap and never changes anything.
  function unfinished(session) {
    if (session.meta.update) throw new HttpError(409, UNFINISHED);
  }

  const tipOf = tree => git.branchTip(tree.repo, tree.baseBranch);
  // After the base is merged in: the diff is made against the new base, and for a merged session "work since the merge" starts here.
  const moved = (tree, base, head) => ({ ...tree, base, ...(tree.merged && head ? { mergedAt: head } : {}) });

  // Cheap facts for the Changes panel and for a paired device: how far behind, and whether an update is waiting. Never throws.
  async function summary(session) {
    const { meta } = session;
    const tree = meta.worktree;
    if (!tree || tree.removed || meta.closed || !tree.baseBranch || !isDirectory(tree.path)) return null;
    try {
      const state = meta.update ? 'conflicted' : null;
      const tip = await tipOf(tree);
      let behind = tip && !state ? await git.behindCount(tree.path, tip) : 0;
      if (behind && tree.merged && tree.mergedAt && await git.headOf(tree.path) === tree.mergedAt) behind = 0;   // nothing has happened since the merge
      return { baseBranch: plain(tree.baseBranch, 200), behind, state };
    } catch { return null; }
  }

  // A merge that finished or was aborted outside the app (the agent ran Git itself) is noticed here.
  async function reconcile(session) {
    const { meta } = session;
    const record = meta.update;
    if (!record || session.updating) return;
    const tree = meta.worktree;
    if (!tree || tree.removed || !isDirectory(tree.path)) { touch(session, { update: undefined }); dropSnapshot(meta.id); return; }
    const state = await git.mergeState(tree.path);
    if (state.merging) return;
    const head = await git.headOf(tree.path);
    if (head && await git.isAncestor(tree.path, record.to, head)) {
      touch(session, { update: undefined, worktree: moved(tree, record.to, head) });
      note(session, 'The update from ' + clean(record.baseBranch) + ' was finished outside AgentSutra.');
    } else {
      touch(session, { update: undefined });
      note(session, 'The update from ' + clean(record.baseBranch) + ' is no longer under way.');
    }
    dropSnapshot(meta.id);
  }

  // Files whose conflict markers are still there. Only the named files are read, as plain files, up to a size.
  function withMarkers(tree, names) {
    const found = [];
    for (const name of names) {
      try {
        const stat = lstatSync(join(tree.path, name));
        if (!stat.isFile() || stat.size > MAX_SCAN_BYTES) continue;
        const text = readFileSync(join(tree.path, name), 'utf8');
        if (MARKERS.every(marker => marker.test(text))) found.push(name);
      } catch { /* deleted: nothing left to mark */ }
    }
    return found;
  }
  const exists = (tree, name) => { try { lstatSync(join(tree.path, name)); return true; } catch { return false; } };

  // Where an open update stands, file by file.
  //  - a file that had conflict markers is resolved when its markers are gone; the app stages it when the update is finished
  //  - a conflict without markers (deleted on one side, a binary added on both) is resolved when the person marks it so
  async function inspect(session) {
    const { meta } = session;
    const tree = meta.worktree, record = meta.update;
    const state = await git.mergeState(tree.path);
    const known = new Set(record.files);
    const names = [...record.files, ...state.unmerged.filter(name => !known.has(name))];   // a conflict beyond the recorded list is handled by hand
    const manual = new Set([...(record.manual || []), ...state.unmerged.filter(name => !known.has(name))]);
    const marked = new Set(record.resolved || []);
    const markers = new Set(withMarkers(tree, names));
    const unresolved = [], stage = [];
    for (const name of names) {
      if (markers.has(name)) unresolved.push({ name, kind: 'markers' });
      else if (manual.has(name) && !marked.has(name) && state.unmerged.includes(name)) unresolved.push({ name, kind: 'manual', will: exists(tree, name) ? 'file' : 'deletion' });
      else stage.push(name);
    }
    const others = await git.changedOutside(tree.path, readSnapshot(meta.id), new Set(names));
    return { state, unresolved, stage, others, markers: [...markers] };
  }

  // A merge commit the app made is revertible only when it is the merge of this session's branch tip into the base branch.
  async function mergeCommitOf(repo, before, after, tip) {
    if (!after || after === before || !tip) return undefined;   // "Already up to date": the head is someone else's merge
    const parents = await git.parentsOf(repo, after);
    return parents?.length === 2 && parents[1] === tip ? after : undefined;
  }

  async function revertInfo(session) {
    const tree = session.meta.worktree;
    if (!tree?.merged || !tree.mergeCommit) return { available: false };
    if (tree.reverted) return { available: false, reverted: tree.reverted.commit.slice(0, 12) };
    try {
      const parents = await git.parentsOf(tree.repo, tree.mergeCommit);
      if (!parents || parents.length !== 2 || !tree.mergedTip || parents[1] !== tree.mergedTip) return { available: false };   // not a merge of this session's branch
      const tip = await git.branchTip(tree.repo, tree.baseBranch);
      if (!tip || !await git.isAncestor(tree.repo, tree.mergeCommit, tip)) return { available: false };
      return { available: true, commit: tree.mergeCommit.slice(0, 12), baseBranch: plain(tree.baseBranch || '', 200) };
    } catch { return { available: false }; }
  }

  async function status(id) {
    const session = get(id);
    const { meta } = session;
    await reconcile(session);
    const tree = meta.worktree;
    const out = { available: false, behind: 0, baseBranch: tree?.baseBranch ? plain(tree.baseBranch, 200) : null, state: null, files: [], moreFiles: 0, manual: [], others: [], asked: false, ready: false, markers: [], revert: await revertInfo(session) };
    if (!tree || tree.removed || meta.closed || !tree.baseBranch || !isDirectory(tree.path)) return out;
    out.available = true;
    if (meta.update) {
      const found = await inspect(session);
      out.state = 'conflicted';
      out.files = found.unresolved.slice(0, MAX_SHOWN).map(entry => clean(entry.name));
      out.moreFiles = Math.max(0, found.unresolved.length - out.files.length);
      out.manual = found.unresolved.filter(entry => entry.kind === 'manual').slice(0, MAX_SHOWN).map(entry => ({ name: clean(entry.name), file: entry.name, will: entry.will }));
      out.markers = found.markers.slice(0, MAX_SHOWN).map(name => clean(name));
      out.others = found.others.slice(0, MAX_SHOWN).map(name => clean(name));
      out.othersCount = found.others.length;
      out.asked = !!meta.update.asked;
      out.ready = !found.unresolved.length && !session.busy;
      return out;
    }
    const tip = await tipOf(tree);
    out.behind = tip ? await git.behindCount(tree.path, tip) : 0;
    if (out.behind && tree.merged && tree.mergedAt && await git.headOf(tree.path) === tree.mergedAt) out.behind = 0;
    return out;
  }

  async function start(id) {
    const session = get(id);
    const tree = treeOf(session);
    if (session.meta.teamId) throw new HttpError(409, 'This session belongs to a team. A worker\'s changes are applied to the next worker against the team\'s own base, so moving this branch\'s base would break them. Update is not available for a team\'s lead or workers.');
    rest(session);
    if (session.meta.update) throw new HttpError(409, UNFINISHED);
    await exclusive(session, 'updating', async () => {
      const tip = await tipOf(tree);
      if (!tip) throw new HttpError(409, 'The branch ' + clean(tree.baseBranch) + ' no longer exists in the project, so there is nothing to update from.');
      if (!await git.behindCount(tree.path, tip)) throw new HttpError(409, 'This session already has everything on ' + clean(tree.baseBranch) + '.');
      if (await git.operationInProgress(tree.path)) throw new HttpError(409, 'A merge or another operation is already under way in this session\'s folder. Finish or abort it first.');
      if (await git.hasChanges(tree.path)) throw new HttpError(409, 'This session has uncommitted changes. Commit them first, then update.');
      // The checkpoint is taken before Git touches anything, so the person can go back. A folder it cannot save does not stop the update.
      const saved = await checkpoints.take(session.meta, { kind: 'update' });
      if (typeof checkpoints.limits?.pauseUpdate === 'function') await checkpoints.limits.pauseUpdate(id);   // tests hold an update here to see what is refused meanwhile
      const message = 'Merge ' + tree.baseBranch + ' into ' + tree.branch;
      let result;
      try { result = await git.startUpdate(tree.path, tip, message); }
      catch (error) { throw new HttpError(409, error.message); }
      const noCheckpoint = saved.record ? '' : ' No checkpoint was taken' + (saved.note ? ' (' + saved.note.replace(/^No checkpoint for this message:\s*/, '') + ')' : '') + '.';
      if (result.state === 'clean') {
        touch(session, { worktree: moved(tree, tip, result.head) });
        note(session, 'Updated ' + tree.branch + ' from ' + clean(tree.baseBranch) + '.' + noCheckpoint);
      } else {
        const files = result.files.slice(0, MAX_NAMES);
        const marked = new Set(withMarkers(tree, files));
        const staged = await git.stagedSnapshot(tree.path);
        try { if (staged) writeAtomic(snapshotFile(id), JSON.stringify(staged), 0o600); } catch { /* the check for other changed files is then skipped */ }
        touch(session, { update: { status: 'conflicted', to: tip, baseBranch: tree.baseBranch, files, manual: files.filter(name => !marked.has(name)), resolved: [], startedAt: now(), checkpoint: saved.record?.id } });
        note(session, 'Updating from ' + clean(tree.baseBranch) + ' stopped on conflicts in ' + result.files.length + (result.files.length === 1 ? ' file' : ' files') + '. Abort the update, or ask the agent to resolve them.' + noCheckpoint);
      }
    });
    return status(id);
  }

  async function abort(id) {
    const session = get(id);
    const tree = treeOf(session);
    rest(session);
    await reconcile(session);
    if (!session.meta.update) throw new HttpError(409, 'No update is waiting in this session.');
    await exclusive(session, 'updating', async () => {
      try { await git.abortMerge(tree.path); } catch (error) { throw new HttpError(409, error.message); }
      touch(session, { update: undefined });
      dropSnapshot(id);
      note(session, 'Update from ' + clean(tree.baseBranch) + ' aborted. The branch is as it was before.');
    });
    return status(id);
  }

  // The message the agent is sent: fixed wording and the names of the files that still have conflict markers, cleaned as text.
  const askText = (base, names, more) => 'AgentSutra merged the latest ' + base + ' into this branch and the merge stopped on conflicts. '
    + 'Resolve the conflicts in the files listed below: edit each file to the version you want and remove every conflict marker (<<<<<<<, =======, >>>>>>>). '
    + 'Do not commit, do not abort the merge and do not change other files; AgentSutra finishes the merge itself once no marker is left.\n\n'
    + 'Files with conflict markers:\n' + names.map(name => '- ' + name).join('\n') + (more ? '\n- and ' + more + ' more' : '');

  async function ask(id) {
    const session = get(id);
    treeOf(session);
    rest(session);
    await reconcile(session);
    const record = session.meta.update;
    if (!record) throw new HttpError(409, 'No update is waiting in this session.');
    const names = (await inspect(session)).unresolved.filter(entry => entry.kind === 'markers').map(entry => entry.name);
    if (!names.length) throw new HttpError(409, 'No file has conflict markers left for the agent to resolve. Mark the remaining files resolved, or finish the update.');
    const shown = names.slice(0, MAX_ASKED).map(name => clean(name));
    // Sent as the app's own message: it is not marked as typed by the person.
    send(id, askText(clean(record.baseBranch), shown, names.length - shown.length));
    touch(session, { update: { ...record, asked: true } });
    return status(id);
  }

  // The person says a conflict that has no markers is settled: the file as it is now, or its deletion, goes into the merge commit.
  async function resolve(id, file) {
    const session = get(id);
    treeOf(session);
    rest(session);
    await reconcile(session);
    const record = session.meta.update;
    if (!record) throw new HttpError(409, 'No update is waiting in this session.');
    if (typeof file !== 'string' || !(record.manual || []).includes(file)) throw new HttpError(400, 'That file is not one of the conflicts that can be marked resolved.');
    if (!(record.resolved || []).includes(file)) touch(session, { update: { ...record, resolved: [...(record.resolved || []), file] } });
    return status(id);
  }

  async function finish(id, { includeOthers = false } = {}) {
    const session = get(id);
    const tree = treeOf(session);
    rest(session);
    await reconcile(session);
    const record = session.meta.update;
    if (!record) throw new HttpError(409, 'No update is waiting in this session.');
    const list = (names, n = 3) => names.slice(0, n).map(name => clean(name)).join(', ') + (names.length > n ? ' and ' + (names.length - n) + ' more' : '');
    await exclusive(session, 'updating', async () => {
      const found = await inspect(session);
      const markers = found.unresolved.filter(entry => entry.kind === 'markers').map(entry => entry.name);
      const manual = found.unresolved.filter(entry => entry.kind === 'manual').map(entry => entry.name);
      if (markers.length) throw new HttpError(409, 'Conflict markers are still in ' + list(markers) + '. Remove them first.');
      if (manual.length) throw new HttpError(409, 'These conflicts have no markers, so you decide: ' + list(manual) + '. Use Mark resolved on each, or abort the update.');
      if (found.others.length && includeOthers !== true) throw new HttpError(409, found.others.length + ' other tracked ' + (found.others.length === 1 ? 'file was' : 'files were') + ' changed while the update was open: ' + list(found.others) + '. Look at them, then include them in the merge commit or put them back.');
      try { await git.finishMerge(tree.path, 'Merge ' + record.baseBranch + ' into ' + tree.branch, [...found.stage, ...(includeOthers === true ? found.others : [])]); }
      catch (error) { throw new HttpError(409, error.message); }
      touch(session, { update: undefined, worktree: moved(tree, record.to, await git.headOf(tree.path)) });
      dropSnapshot(id);
      note(session, 'Finished the update of ' + tree.branch + ' from ' + clean(record.baseBranch) + '.');
    });
    return status(id);
  }

  // Makes a revert commit on the base branch for the merge the app made. Not covered: a merge that was a fast-forward.
  async function revert(id) {
    const session = get(id);
    const { meta } = session;
    leaving(session);
    const tree = meta.worktree;
    if (!tree || tree.removed) throw new HttpError(409, 'This session has no worktree.');
    const release = lockRepo(tree.repo);
    try {
      await exclusive(session, 'reverting', async () => {
        const info = await revertInfo(session);   // read again now, inside the lock
        if (!info.available) throw new HttpError(409, info.reverted ? 'This merge was already reverted (' + info.reverted + ').' : 'There is no merge to revert: this session was not merged into ' + clean(tree.baseBranch || 'the base branch') + ' by AgentSutra, the merge was a fast-forward or had nothing new in it, or its commit is no longer on that branch.');
        const current = (await git.repoInfo(tree.repo)).branch;
        if (tree.baseBranch && current && current !== tree.baseBranch) throw new HttpError(409, 'The project is on ' + clean(current) + ' now. Switch it back to ' + clean(tree.baseBranch) + ' to revert this merge.');
        let commit;
        try { commit = await git.revertMerge(tree.repo, tree.mergeCommit); }
        catch (error) { throw new HttpError(409, error.message); }
        touch(session, { worktree: { ...tree, reverted: { commit, at: now() } } });
        note(session, 'Reverted the merge of ' + tree.branch + ' on ' + clean(tree.baseBranch) + '.');
      });
    } finally { release(); }
    return status(id);
  }

  return { summary, status, start, abort, ask, resolve, finish, revert, unfinished, lockRepo, mergeCommitOf };
}
