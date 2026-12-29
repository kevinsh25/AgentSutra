import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt } from '/store.mjs';
import { Button, Icon, Modal } from '/ui.mjs';
import { hasClosing, withClosing } from '/draft-logic.mjs';
import { DraftButton, IssueLink } from '/views/draft.mjs';

// Writing to GitHub from the pull request panel: create, merge, and the optional follow-up.
// Each of these happens only when the person clicks; none is offered to a paired device (the panel is not shown there).

const stripClosing = (body, session) => session.issue ? withClosing(body, session.issue.ref, false) : body;

export function CreatePullForm({ session, onDone }) {
  const [form, setForm] = useState(null);
  const [first, setFirst] = useState(null);   // what the form started with, to tell the person's own text from the defaults
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('GET', 'sessions/' + session.id + '/pull/draft').then(loaded => { setForm(loaded); setFirst({ title: loaded.title, body: loaded.body }); }, problem => setError(problem.message));
  }, [session.id]);
  const set = patch => setForm(old => ({ ...old, ...patch }));
  const submit = async event => {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await api('POST', 'sessions/' + session.id + '/pull', { title: form.title, body: form.body, base: form.base, draft: !!form.draft });
      onDone();
    } catch (problem) { setError(problem.message); }
    setBusy(false);
  };
  if (!form) return html`<p class="muted small">${error || 'Preparing the pull request…'}</p>`;
  return html`<form class="pr-form" onSubmit=${submit} aria-label="Create pull request">
    ${form.previous && html`<p class="small">Pull request #${form.previous.number} for this branch is ${form.previous.state}. This creates a new one.</p>`}
    <p class="small muted">This creates a pull request in <strong>${form.repo}</strong> on GitHub (the remote <code>${form.remote}</code>) from <code>${form.branch}</code>. Nothing is merged.</p>
    ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /><span>${error}</span></div>`}
    <${DraftButton} session=${session} kind="pull" touched=${!!first && (form.title.trim() !== first.title.trim() || stripClosing(form.body, session).trim() !== first.body.trim())}
      onDraft=${result => setForm(old => ({ ...old, title: result.title, body: session.issue && hasClosing(old.body, session.issue.ref) ? withClosing(result.body, session.issue.ref, true) : result.body }))} />
    <label>Title<input class="input" value=${form.title} maxlength="256" onInput=${event => set({ title: event.target.value })} /></label>
    <label>Description<textarea class="input" rows="5" maxlength="60000" value=${form.body} onInput=${event => set({ body: event.target.value })}></textarea></label>
    <${IssueLink} session=${session} form=${form} set=${set} />
    <label>Base branch<input class="input" value=${form.base} onInput=${event => set({ base: event.target.value })} /></label>
    <label class="check"><input type="checkbox" checked=${!!form.draft} onChange=${event => set({ draft: event.target.checked })} /><span>Create as a draft</span></label>
    <div class="row wrap"><${Button} type="submit" size="sm" kind="primary" busy=${busy} disabled=${!form.title.trim() || !form.base.trim()}>Create pull request<//></div>
  </form>`;
}

export function MergeDialog({ session, pull, onClose, onDone }) {
  const [method, setMethod] = useState('merge');
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [second, setSecond] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { summary } = pull;
  const noChecks = summary.total === 0;
  const notGreen = summary.running + summary.unknown > 0 || noChecks;
  const [queued, setQueued] = useState('');
  const blocked = summary.failed > 0 || pull.state !== 'open' || pull.isDraft || !pull.headSha;
  const submit = async () => {
    setBusy(true); setError('');
    try {
      const result = await api('POST', 'sessions/' + session.id + '/pull/merge', { method, expectedHead: pull.headSha, deleteBranch, ...(notGreen && second ? { evenIfChecksNotGreen: true } : {}) });
      if (result.merged) return onDone(result);
      setQueued(result.message);   // GitHub took the request but has not merged: say so, and keep the dialog until it is read
      onDone(result, true);
    } catch (problem) { setError(problem.message); }
    setBusy(false);
  };
  return html`<${Modal} title="Merge pull request" onClose=${onClose} wide>
    <div class="modal-body form">
      <p>Merge <strong>#${pull.number}</strong> in <strong>${pull.repo}</strong> on GitHub. This cannot be undone from here.</p>
      <ul class="small" aria-label="State of the pull request">
        <li>Commit: <code>${pull.headSha.slice(0, 7)}</code></li>
        <li>Checks: ${summary.passed} passed, ${summary.failed} failed, ${summary.running} running, ${summary.unknown} unknown, ${summary.skipped} skipped</li>
        <li>Review decision on GitHub: <strong>${pull.reviewDecision || 'none reported'}</strong></li>
      </ul>
      ${summary.failed > 0 && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /><span>${summary.failed} ${summary.failed === 1 ? 'check has' : 'checks have'} failed. The pull request will not be merged.</span></div>`}
      ${notGreen && summary.failed === 0 && html`<div class="notice notice-warn" role="alert"><${Icon} name="alert" size=${15} /><span>
        ${noChecks ? 'No checks have reported yet' : (summary.running ? summary.running + ' still running' : '') + (summary.running && summary.unknown ? ' and ' : '') + (summary.unknown ? summary.unknown + ' with an unknown result' : '')}. Merging now skips what they would have told you.</span></div>
        <label class="check"><input type="checkbox" checked=${second} onChange=${event => setSecond(event.target.checked)} /><span>${noChecks ? 'I understand that no check has reported, and I want to merge anyway' : 'I understand that not every check has passed, and I want to merge anyway'}</span></label>`}
      <label>Method<select class="input" value=${method} onChange=${event => setMethod(event.target.value)}>
        <option value="merge">Merge commit</option><option value="squash">Squash and merge</option><option value="rebase">Rebase and merge</option></select></label>
      <label class="check"><input type="checkbox" checked=${deleteBranch} onChange=${event => setDeleteBranch(event.target.checked)} /><span>Delete the branch on GitHub after merging</span></label>
      <p class="small muted">The session and its worktree are kept.</p>
      ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /><span>${error}</span></div>`}
      ${queued && html`<div class="notice notice-warn" role="status"><${Icon} name="alert" size=${15} /><span>${queued}</span></div>`}
    </div>
    <footer><${Button} onClick=${onClose}>${queued ? 'Close' : 'Cancel'}<//>
      ${!queued && html`<${Button} kind="primary" busy=${busy} disabled=${blocked || (notGreen && !second)} onClick=${submit}>Merge pull request<//>`}</footer>
  <//>`;
}

export function FollowUp({ session, pull }) {
  const f = session.followUp || { on: false, max: 3, rounds: 0, push: false };
  const [busy, setBusy] = useState(false);
  const change = async (patch, success) => { setBusy(true); await attempt(() => api('POST', 'sessions/' + session.id + '/follow-up', patch), success); setBusy(false); };
  const turnOn = () => {
    if (session.mode === 'full' && !window.confirm('This session has Full access: the agent will run without asking while it follows up on feedback from GitHub. Turn follow-up on anyway?')) return;
    return change({ on: true, confirmFullAccess: session.mode === 'full' });
  };
  const waiting = f.on && f.push === false && pull?.stale?.relation === 'older' && f.rounds > 0;
  return html`<div class="pr-follow">
    <label class="check"><input type="checkbox" checked=${!!f.on} disabled=${busy || (!f.on && pull?.state !== 'open')} onChange=${event => event.target.checked ? turnOn() : change({ on: false })} />
      <span>When checks fail or a reviewer comments, send it to the agent</span></label>
    <p class="small muted">Off unless you turn it on. Only the repository's owners, members and collaborators are sent automatically, and only while the agent is idle. Everyone else's comments stay here with a button.</p>
    ${f.on && html`<div class="row wrap small">
      <span>Round <strong>${f.rounds}</strong> of ${f.max}</span>
      <${Button} size="sm" disabled=${busy} onClick=${() => change({ on: false }, 'Stopped following up.')}>Stop following up<//></div>`}
    ${f.stopped && !f.on && html`<p class="small muted">Follow-up stopped: ${f.stopped}</p>`}
    <label class="small">Rounds at most <select class="input" value=${f.max} disabled=${busy} onChange=${event => change({ maxRounds: Number(event.target.value) })}>
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => html`<option value=${n}>${n}</option>`)}</select></label>
    <label class="check"><input type="checkbox" checked=${!!f.push} disabled=${busy} onChange=${event => change({ push: event.target.checked })} /><span>Push the branch after each follow-up</span></label>
    ${waiting && html`<p class="small">The agent's commits are waiting to be published. Publish the branch, or turn on pushing after each follow-up.</p>`}
  </div>`;
}
