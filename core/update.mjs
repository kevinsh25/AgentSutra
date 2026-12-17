// Bringing a session's branch up to date with the project's base branch, handing conflicts to the agent, and undoing a merge
// the app made. All Git goes through core/git.mjs. See docs/review.md.
//
// An update is a merge of the base branch into the session's branch, never a rebase: the branch may be published already and the
// app never rewrites history. While a merge has stopped on conflicts the session's `update` record says so (it is saved with the
// session, so it survives a restart) and the commit, merge, publish, pull request and hand-off buttons are refused.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { plain } from './forge.mjs';
import * as git from './git.mjs';
import { HttpError, isDirectory, now } from './util.mjs';

const MAX_NAMES = 500;        // conflicted files kept in the record
const MAX_SHOWN = 100;        // and shown
const MAX_ASKED = 40;         // names put in the message to the agent
const MAX_SCAN_BYTES = 5 * 1024 * 1024;
const MARKERS = [/^<{7}(?: |$)/m, /^>{7}(?: |$)/m];   // a conflict has both
const clean = (name, max = 200) => plain(String(name), max).replace(/\s+/g, ' ').trim();

export const UNFINISHED = 'An update from the base branch has stopped on conflicts. Finish it or abort it in the Review panel first.';

export function createUpdate({ get, leaving, touch, rest, checkpoints, send, note }) {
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

  async function tipOf(tree) { return git.branchTip(tree.repo, tree.baseBranch); }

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
    if (!record) return;
    const tree = meta.worktree;
    if (!tree || tree.removed || !isDirectory(tree.path)) { touch(session, { update: undefined }); return; }
    const state = await git.mergeState(tree.path);
    if (state.merging) return;
    const head = await git.headOf(tree.path);
    if (head && await git.isAncestor(tree.path, record.to, head)) {
      touch(session, { update: undefined, worktree: { ...tree, base: record.to } });
      note(session, 'The update from ' + clean(record.baseBranch) + ' was finished outside AgentSutra.');
    } else {
      touch(session, { update: undefined });
      note(session, 'The update from ' + clean(record.baseBranch) + ' is no longer under way.');
    }
  }

  // Files whose conflict markers are still there. Only files that were conflicted are read, as plain files, up to a size.
  function withMarkers(tree, names) {
    const found = [];
    for (const name of names) {
      try {
        const path = join(tree.path, name);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > MAX_SCAN_BYTES) continue;
        const text = readFileSync(path, 'utf8');
        if (MARKERS.every(marker => marker.test(text))) found.push(name);
      } catch { /* deleted: nothing left to mark */ }
    }
    return found;
  }

  async function revertInfo(session) {
    const tree = session.meta.worktree;
    if (!tree?.merged || !tree.mergeCommit) return { available: false };
    if (tree.reverted) return { available: false, reverted: tree.reverted.commit.slice(0, 12) };
    try {
      const parents = await git.parentsOf(tree.repo, tree.mergeCommit);
      if (!parents || parents.length !== 2) return { available: false };   // a fast-forward has no merge commit: not covered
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
    const out = { available: false, behind: 0, baseBranch: tree?.baseBranch ? plain(tree.baseBranch, 200) : null, state: null, files: [], moreFiles: 0, asked: false, ready: false, markers: [], revert: await revertInfo(session) };
    if (!tree || tree.removed || meta.closed || !tree.baseBranch || !isDirectory(tree.path)) return out;
    out.available = true;
    const record = meta.update;
    if (record) {
      const state = await git.mergeState(tree.path);
      const markers = withMarkers(tree, record.files);
      out.state = 'conflicted';
      const listed = new Set([...state.unmerged, ...markers]);
      const names = [...listed];
      out.files = names.slice(0, MAX_SHOWN).map(name => clean(name));
      out.moreFiles = Math.max(0, names.length - out.files.length);
      out.markers = markers.slice(0, MAX_SHOWN).map(name => clean(name));
      out.asked = !!record.asked;
      out.ready = !listed.size && !session.busy;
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
    rest(session);
    if (session.meta.update) throw new HttpError(409, UNFINISHED);
    if (session.updating) throw new HttpError(409, 'An update is already running for this session.');
    session.updating = true;
    try {
      const tip = await tipOf(tree);
      if (!tip) throw new HttpError(409, 'The branch ' + clean(tree.baseBranch) + ' no longer exists in the project, so there is nothing to update from.');
      if (!await git.behindCount(tree.path, tip)) throw new HttpError(409, 'This session already has everything on ' + clean(tree.baseBranch) + '.');
      if ((await git.mergeState(tree.path)).merging) throw new HttpError(409, 'A merge is already under way in this session\'s folder. Finish or abort it first.');
      if (await git.hasChanges(tree.path)) throw new HttpError(409, 'This session has uncommitted changes. Commit them first, then update.');
      // The checkpoint is taken before Git touches anything, so the person can go back. A folder it cannot save does not stop the update.
      const saved = await checkpoints.take(session.meta, { kind: 'update' });
      const message = 'Merge ' + tree.baseBranch + ' into ' + tree.branch;
      let result;
      try { result = await git.startUpdate(tree.path, tip, message); }
      catch (error) { throw new HttpError(409, error.message); }
      const noCheckpoint = saved.record ? '' : ' No checkpoint was taken' + (saved.note ? ' (' + saved.note.replace(/^No checkpoint for this message:\s*/, '') + ')' : '') + '.';
      if (result.state === 'clean') {
        touch(session, { worktree: { ...tree, base: tip } });
        note(session, 'Updated ' + tree.branch + ' from ' + clean(tree.baseBranch) + '.' + noCheckpoint);
      } else {
        touch(session, { update: { status: 'conflicted', to: tip, baseBranch: tree.baseBranch, files: result.files.slice(0, MAX_NAMES), startedAt: now(), checkpoint: saved.record?.id } });
        note(session, 'Updating from ' + clean(tree.baseBranch) + ' stopped on conflicts in ' + result.files.length + (result.files.length === 1 ? ' file' : ' files') + '. Abort the update, or ask the agent to resolve them.' + noCheckpoint);
      }
    } finally { session.updating = false; }
    return status(id);
  }

  async function abort(id) {
    const session = get(id);
    const tree = treeOf(session);
    rest(session);
    await reconcile(session);
    if (!session.meta.update) throw new HttpError(409, 'No update is waiting in this session.');
    try { await git.abortMerge(tree.path); } catch (error) { throw new HttpError(409, error.message); }
    touch(session, { update: undefined });
    note(session, 'Update from ' + clean(tree.baseBranch) + ' aborted. The branch is as it was before.');
    return status(id);
  }

  // The message the agent is sent: fixed wording and the names of the conflicted files, cleaned as text.
  const askText = (base, names, more) => 'AgentSutra merged the latest ' + base + ' into this branch and the merge stopped on conflicts. '
    + 'Resolve the conflicts in the files listed below: edit each file to the version you want and remove every conflict marker (<<<<<<<, =======, >>>>>>>). '
    + 'When a file is resolved, run git add on it to mark it resolved. Do not commit, do not run git merge --abort and do not change other files; AgentSutra finishes the merge itself once no conflict is left.\n\n'
    + 'Conflicted files:\n' + names.map(name => '- ' + name).join('\n') + (more ? '\n- and ' + more + ' more' : '');

  async function ask(id) {
    const session = get(id);
    const tree = treeOf(session);
    rest(session);
    await reconcile(session);
    const record = session.meta.update;
    if (!record) throw new HttpError(409, 'No update is waiting in this session.');
    const state = await git.mergeState(tree.path);
    const names = [...new Set([...state.unmerged, ...withMarkers(tree, record.files)])];
    if (!names.length) throw new HttpError(409, 'No conflicts are left. Use Finish update.');
    const shown = names.slice(0, MAX_ASKED).map(name => clean(name));
    // Sent as the app's own message: it is not marked as typed by the person.
    send(id, askText(clean(record.baseBranch), shown, names.length - shown.length));
    touch(session, { update: { ...record, asked: true } });
    return status(id);
  }

  async function finish(id) {
    const session = get(id);
    const tree = treeOf(session);
    rest(session);
    await reconcile(session);
    const record = session.meta.update;
    if (!record) throw new HttpError(409, 'No update is waiting in this session.');
    const state = await git.mergeState(tree.path);
    if (state.unmerged.length) throw new HttpError(409, 'Conflicts are left in ' + state.unmerged.slice(0, 3).map(name => clean(name)).join(', ') + (state.unmerged.length > 3 ? ' and ' + (state.unmerged.length - 3) + ' more' : '') + '. Resolve them first.');
    const markers = withMarkers(tree, record.files);
    if (markers.length) throw new HttpError(409, 'Conflict markers are still in ' + markers.slice(0, 3).map(name => clean(name)).join(', ') + (markers.length > 3 ? ' and ' + (markers.length - 3) + ' more' : '') + '. Remove them first.');
    try { await git.finishMerge(tree.path, 'Merge ' + record.baseBranch + ' into ' + tree.branch); }
    catch (error) { throw new HttpError(409, error.message); }
    touch(session, { update: undefined, worktree: { ...tree, base: record.to } });
    note(session, 'Finished the update of ' + tree.branch + ' from ' + clean(record.baseBranch) + '.');
    return status(id);
  }

  // Makes a revert commit on the base branch for the merge the app made. Not covered: a merge that was a fast-forward.
  async function revert(id) {
    const session = get(id);
    const { meta } = session;
    leaving(session);
    const tree = meta.worktree;
    if (!tree || tree.removed) throw new HttpError(409, 'This session has no worktree.');
    const info = await revertInfo(session);
    if (!info.available) throw new HttpError(409, info.reverted ? 'This merge was already reverted (' + info.reverted + ').' : 'There is no merge to revert: this session was not merged into ' + clean(tree.baseBranch || 'the base branch') + ' by AgentSutra, the merge was a fast-forward, or its commit is no longer on that branch.');
    if (session.updating || session.reverting) throw new HttpError(409, 'Another change to the base branch is running for this session.');
    session.reverting = true;
    try {
      const current = (await git.repoInfo(tree.repo)).branch;
      if (tree.baseBranch && current && current !== tree.baseBranch) throw new HttpError(409, 'The project is on ' + clean(current) + ' now. Switch it back to ' + clean(tree.baseBranch) + ' to revert this merge.');
      let commit;
      try { commit = await git.revertMerge(tree.repo, tree.mergeCommit); }
      catch (error) { throw new HttpError(409, error.message); }
      touch(session, { worktree: { ...tree, reverted: { commit, at: now() } } });
      note(session, 'Reverted the merge of ' + tree.branch + ' on ' + clean(tree.baseBranch) + '.');
    } finally { session.reverting = false; }
    return status(id);
  }

  return { summary, status, start, abort, ask, finish, revert, unfinished };
}
