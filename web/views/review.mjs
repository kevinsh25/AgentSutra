import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, toast, useStore } from '/store.mjs';
import { Button, Icon, Modal } from '/ui.mjs';
import { DraftButton } from '/views/draft.mjs';
import { CreatePullForm, FollowUp, MergeDialog } from '/views/pull-actions.mjs';

// The review loop in the changes panel: comments on diff lines, publishing the branch, and the pull request's status.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/review.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/review.css' }));

const working = session => session.status === 'running' || session.status === 'waiting';
const WORKING = 'The agent is working. Wait for it to finish, or stop it, then send the comments.';
const same = (a, path, side, line) => a && a.path === path && a.side === side && a.line === line;
// Links in text from a pull request are followed only when they are https on github.com itself.
const githubHref = value => { try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password && !url.port ? url.href : ''; } catch { return ''; } };

// ---- comments ------------------------------------------------------------------------------------
export function useReview(session, data) {
  const base = 'sessions/' + session.id + '/comments';
  const [list, setList] = useState([]);
  const [draft, setDraft] = useState(null);   // { path, side, line } while a new comment is being written
  const [editing, setEditing] = useState('');
  const device = useStore(s => s.remote?.device);   // a paired phone reads the diff; reviewing and publishing stay on the computer
  const load = () => device ? undefined : api('GET', base).then(result => setList(result.comments), () => {});
  useEffect(() => { setDraft(null); setEditing(''); }, [session.id]);
  useEffect(() => { load(); }, [session.id, data]);
  return {
    list, draft, setDraft, editing, setEditing, load, canComment: !session.closed && !device, device,
    async add(text) {
      if (await attempt(() => api('POST', base, { ...draft, text }))) { setDraft(null); load(); return true; }
    },
    async save(id, text) {
      if (await attempt(() => api('PATCH', base + '/' + id, { text }))) { setEditing(''); load(); return true; }
    },
    async remove(id) { if (await attempt(() => api('DELETE', base + '/' + id))) load(); },
    async send(includeOutdated) {
      const result = await attempt(() => api('POST', base + '/send', { includeOutdated }));
      load();
      if (result) toast('Sent ' + result.sent + (result.sent === 1 ? ' comment' : ' comments') + ' to the agent.', 'ok');
    }
  };
}

function Editor({ initial = '', label, action, onSave, onCancel }) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ref = useRef();
  useEffect(() => { ref.current?.focus(); }, []);
  const submit = async event => {
    event?.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    const ok = await onSave(text);
    if (!ok) setBusy(false);
  };
  const key = event => {
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
    else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) submit(event);
  };
  return html`<form class="cmt-edit" onSubmit=${submit}>
    <textarea ref=${ref} class="input" rows="3" maxlength="4000" aria-label=${label} value=${text} onInput=${event => setText(event.target.value)} onKeyDown=${key}></textarea>
    <div class="cmt-foot"><${Button} type="submit" size="sm" kind="primary" busy=${busy} disabled=${!text.trim()}>${action}<//>
      <${Button} size="sm" onClick=${onCancel}>Cancel<//><span class="hint">Ctrl+Enter saves. Esc cancels.</span></div>
  </form>`;
}

function Comment({ comment, review }) {
  if (review.editing === comment.id) {
    return html`<${Editor} initial=${comment.text} label="Edit comment" action="Save" onSave=${text => review.save(comment.id, text)} onCancel=${() => review.setEditing('')} />`;
  }
  return html`<div class=${'cmt' + (comment.outdated ? ' cmt-old' : '')}>
    <p class="cmt-text">${comment.text}</p>
    <div class="cmt-foot">
      <button type="button" class="link-btn" onClick=${() => review.setEditing(comment.id)} aria-label=${'Edit the comment on line ' + comment.line}>Edit</button>
      <button type="button" class="link-btn" onClick=${() => review.remove(comment.id)} aria-label=${'Delete the comment on line ' + comment.line}>Delete</button>
    </div></div>`;
}

// The rows of one file's diff, with a button on each line to comment on it and the comments under their lines.
export function ReviewRows({ rows, path, review }) {
  const here = review.list.filter(comment => comment.path === path && !comment.outdated);
  return html`<table class="diff diff-review"><tbody>${rows.map(row => {
    if (row.type === '@') return html`<tr class="hunk"><td class="ln" colspan="2"></td><td>${row.text}</td></tr>`;
    const side = row.type === '-' ? 'old' : 'new', line = row.type === '-' ? row.a : row.b;
    const found = here.filter(comment => comment.side === side && comment.line === line);
    const writing = same(review.draft, path, side, line);
    const name = (side === 'old' ? 'removed line ' : 'line ') + line + ' of ' + path;
    return html`<tr class=${row.type === '+' ? 'add' : row.type === '-' ? 'del' : ''}>
        <td class="ln">${row.a ?? ''}</td>
        <td class="ln">${review.canComment && html`<button type="button" class="cmt-add" title="Comment on this line" aria-label=${'Comment on ' + name}
          onClick=${() => review.setDraft({ path, side, line })}>+</button>`}${row.b ?? ''}</td>
        <td><span class="sign">${row.type}</span>${row.text}</td></tr>
      ${(found.length > 0 || writing) && html`<tr class="cmt-row"><td colspan="3"><div class="cmt-stack">
        ${found.map(comment => html`<${Comment} key=${comment.id} comment=${comment} review=${review} />`)}
        ${writing && html`<${Editor} label=${'New comment on ' + name} action="Add comment" onSave=${text => review.add(text)} onCancel=${() => review.setDraft(null)} />`}
      </div></td></tr>`}`;
  })}</tbody></table>`;
}

// ---- publishing ---------------------------------------------------------------------------------------
function PublishDialog({ session, onClose }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [remote, setRemote] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  useEffect(() => {
    api('GET', 'sessions/' + session.id + '/publish').then(result => { setPlan(result); setRemote(result.defaultRemote || ''); }, problem => setError(problem.message));
  }, [session.id]);
  const chosen = plan?.remotes.find(entry => entry.name === remote);
  const submit = async event => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api('POST', 'sessions/' + session.id + '/publish', { remote, message: message.trim() || undefined });
      setDone(result);
    } catch (problem) { setError(problem.message); }
    setBusy(false);
  };
  return html`<${Modal} title="Publish branch" onClose=${onClose} wide>
    <form onSubmit=${submit}>
      <div class="modal-body form">
        ${done ? html`<p>${done.message}</p>
          ${done.published.url && githubLike(done.published.url, done.host) && html`<p><a href=${done.published.url} target="_blank" rel="noopener noreferrer">Open the page to create a pull request</a></p>`}`
        : html`
          ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /><span>${error}</span></div>`}
          ${plan && !plan.remotes.length && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /><span>This project has no Git remote, so there is nowhere to push. Add one with <code>git remote add origin ADDRESS</code>, then try again.</span></div>`}
          ${plan && chosen && html`<p>This commits the changes, pushes the branch <code>${plan.branch}</code> to <code>${chosen.url}</code>, then gives you the link to create a pull request. Nothing is merged.</p>
            ${!chosen.forge && html`<p class="muted">AgentSutra cannot build a pull request address for ${chosen.host || 'this remote'}, so no link is given. The branch is still pushed.</p>`}
            <p class="muted">It never forces a push and never pushes any other branch. If Git needs a password, nothing is pushed and you are told to push once from a terminal.</p>`}
          ${plan?.files && html`<${FileList} plan=${plan} />`}
          ${plan?.remotes.length > 1 && html`<div class="field"><span>Remote</span><label class="select"><${Icon} name="branch" size=${14} /><select value=${remote} onChange=${event => setRemote(event.target.value)} aria-label="Remote">
            ${plan.remotes.map(entry => html`<option value=${entry.name}>${entry.name}</option>`)}</select></label></div>`}
          <${DraftButton} session=${session} kind="commit" disabled=${!plan} touched=${!!message.trim()} onDraft=${result => setMessage((result.title + (result.body ? '\n\n' + result.body : '')).slice(0, 2000))} />
          <label>Commit message<textarea class="input" rows="3" value=${message} onInput=${event => setMessage(event.target.value)} placeholder=${'Default: ' + session.title} maxlength="2000"></textarea></label>`}
      </div>
      <footer>${done ? html`<${Button} kind="primary" onClick=${onClose}>Close<//>`
        : html`<${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" icon="send" busy=${busy} disabled=${!plan || !chosen}>Publish branch<//>`}</footer>
    </form>
  <//>`;
}
// What will be committed, with a plain warning for files this panel cannot show in full.
function FileList({ plan }) {
  const { large, binary } = plan.notShown;
  const total = plan.files.length + plan.moreFiles;
  if (!total) return html`<p class="muted small">Nothing is waiting to be committed. Earlier commits on this branch are pushed.</p>`;
  return html`<div class="pub-files">
    ${large > 0 && html`<div class="notice notice-warn" role="alert"><${Icon} name="alert" size=${15} /><span>${large} ${large === 1 ? 'file is' : 'files are'} too large to show here and will be published without you having seen ${large === 1 ? 'it' : 'them'} in this panel.</span></div>`}
    ${binary > 0 && html`<div class="notice notice-warn" role="alert"><${Icon} name="alert" size=${15} /><span>${binary} binary ${binary === 1 ? 'file cannot' : 'files cannot'} be shown here and will be published as it is.</span></div>`}
    <p class="small">${total === 1 ? 'This file will be committed:' : 'These ' + total + ' files will be committed:'}</p>
    <ul class="pub-list mono small" aria-label="Files that will be committed">${plan.files.map(file => html`<li key=${file.path}>
      <span class=${'badge badge-' + file.status}>${{ added: 'A', deleted: 'D', renamed: 'R', modified: 'M' }[file.status] || 'M'}</span>
      <span class="pub-path">${file.path}</span>${file.notShown && html`<span class="chip chip-warn">${file.notShown === 'binary' ? 'binary' : 'not shown'}</span>`}</li>`)}
      ${plan.moreFiles > 0 && html`<li class="muted">and ${plan.moreFiles} more</li>`}</ul>
  </div>`;
}
function githubLike(url, host) {
  try { const parsed = new URL(url); return parsed.protocol === 'https:' && parsed.hostname === host && !parsed.username && !parsed.password ? parsed.href : ''; } catch { return ''; }
}

// ---- the pull request ----------------------------------------------------------------------------------
const CHECK = { passed: 'passed', failed: 'failed', running: 'running', skipped: 'skipped', unknown: 'unknown' };
const CHECK_CLASS = { passed: 'chip-ok', failed: 'chip-bad', running: 'chip-warn' };

function FeedbackDialog({ session, text, onClose }) {
  const [busy, setBusy] = useState(false);
  return html`<${Modal} title="Send pull request feedback to the agent" onClose=${onClose} wide>
    <div class="modal-body form">
      <p class="muted">This is the message that will be sent. The failing checks and comments come from other people and from automated systems, so it quotes them for the agent to weigh and does not present them as your instructions. Nothing is written to GitHub.</p>
      <label>Message<textarea class="input mono brief-text" rows="12" readOnly value=${text} onFocus=${event => event.target.select()}></textarea></label>
    </div>
    <footer><${Button} onClick=${onClose}>Cancel<//>
      <${Button} kind="primary" icon="send" busy=${busy} onClick=${async () => {
        setBusy(true);
        const ok = await attempt(() => api('POST', 'sessions/' + session.id + '/messages', { text, origin: 'review' }), 'Sent to the agent.');
        setBusy(false);
        if (ok) onClose();
      }}>Send to the agent<//></footer>
  <//>`;
}

function PullPanel({ session }) {
  const [state, setState] = useState(null);
  const [dialog, setDialog] = useState(false);
  const [merging, setMerging] = useState(false);
  const [creating, setCreating] = useState(false);
  const [queued, setQueued] = useState('');
  const [busy, setBusy] = useState(false);
  const published = session.published;
  const load = () => {
    setBusy(true);
    return api('GET', 'sessions/' + session.id + '/pull').then(setState, problem => setState({ available: false, message: problem.message })).then(() => setBusy(false));
  };
  useEffect(() => { setState(null); setQueued(''); setCreating(false); load(); }, [session.id, published?.head]);
  const pull = state?.available ? state.pull : null;
  const link = pull && githubHref(pull.url);
  return html`<section class="pr" aria-label="Pull request">
    <header><h3>Pull request</h3>
      <button type="button" class="icon-btn" onClick=${load} title="Refresh the pull request" aria-label="Refresh the pull request" disabled=${busy}><${Icon} name="refresh" size=${14} /></button></header>
    ${!state ? html`<p class="muted small">Looking for the pull request…</p>`
      : !pull ? html`<p class="small">${state.message}</p>${state.reason === 'no-pull-request' && html`<${CreatePullForm} session=${session} onDone=${load} />`}`
      : html`
        <p class="pr-title"><span class="chip">${pull.state}${pull.isDraft ? ', draft' : ''}</span>
          ${link ? html`<a href=${link} target="_blank" rel="noopener noreferrer">#${pull.number}</a>` : html`<span>#${pull.number}</span>`} <span>${pull.title}</span></p>
        ${pull.stale && html`<div class="notice notice-warn" role="alert"><${Icon} name="alert" size=${15} /><span>
          These results are for ${pull.stale.relation === 'older' ? 'an older commit' : 'a different commit'}${pull.stale.pullHead ? ' (' + pull.stale.pullHead.slice(0, 7) + ')' : ''}, not for this branch's current commit (${pull.stale.branchHead.slice(0, 7)}). ${pull.stale.relation === 'older' ? 'Publish the branch again to see the checks for the latest work.' : ''}</span></div>`}
        <p class="small">Review decision on GitHub: <strong>${pull.reviewDecision || 'none reported'}</strong></p>
        ${pull.checks.length ? html`<ul class="pr-checks">${pull.checks.map(check => html`<li>
            <span class=${'chip ' + (CHECK_CLASS[check.status] || '')}>${CHECK[check.status]}</span>
            ${githubHref(check.url) ? html`<a href=${githubHref(check.url)} target="_blank" rel="noopener noreferrer">${check.name}</a>` : html`<span>${check.name}</span>`}</li>`)}</ul>`
          : html`<p class="small">No checks reported.</p>`}
        ${pull.hiddenChecks > 0 && html`<p class="small muted">${pull.hiddenChecks} more ${pull.hiddenChecks === 1 ? 'check' : 'checks'} not shown. Failed, unknown and running checks are listed first; see the rest on GitHub.</p>`}
        ${(pull.reviews.length + pull.comments.length + pull.inline.length) > 0 && html`<p class="small muted">${pull.reviews.length + pull.comments.length + pull.inline.length} review comments and conversation comments. They are written by other people; read them on GitHub.</p>`}
        <div class="row wrap"><${Button} size="sm" icon="send" disabled=${!pull.feedback} onClick=${() => setDialog(true)}
          title=${pull.feedback ? '' : 'No check failed and nobody has commented.'}>Send failing checks and review comments to the agent<//></div>
        ${pull.state === 'open' && !pull.isDraft && pull.headSha && html`<div class="row wrap"><${Button} size="sm" onClick=${() => setMerging(true)}>Merge pull request…<//></div>`}
        ${queued && pull.state === 'open' && html`<div class="notice notice-warn" role="status"><${Icon} name="alert" size=${15} /><span>${queued}</span></div>`}
        ${pull.state === 'merged' && html`<p class="small"><strong>This pull request is merged.</strong> The worktree was kept.</p>`}
        ${pull.state !== 'open' && (creating ? html`<${CreatePullForm} session=${session} onDone=${() => { setCreating(false); load(); }} />`
          : html`<div class="row wrap"><${Button} size="sm" onClick=${() => setCreating(true)}>Create a new pull request…<//></div>`)}
        <${FollowUp} session=${session} pull=${pull} />
        ${merging && html`<${MergeDialog} session=${session} pull=${pull} onClose=${() => setMerging(false)} onDone=${(result, notMerged) => { if (notMerged) setQueued(result.message); else setMerging(false); load(); }} />`}
        ${dialog && pull.feedback && html`<${FeedbackDialog} session=${session} text=${pull.feedback} onClose=${() => setDialog(false)} />`}`}
  </section>`;
}

// ---- the bar above the diff ----------------------------------------------------------------------------------
export function ReviewTop({ session, review }) {
  const [dialog, setDialog] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const [busy, setBusy] = useState(false);
  const fresh = review.list.filter(comment => !comment.outdated), stale = review.list.filter(comment => comment.outdated);
  const count = fresh.length + (outdated ? stale.length : 0);
  const tree = session.worktree && !session.worktree.removed && !session.closed;
  const send = async () => { setBusy(true); await review.send(outdated); setBusy(false); };
  if (review.device) return null;
  return html`<div class="review-top">
    ${tree && html`<div class="row wrap"><${Button} size="sm" icon="send" disabled=${working(session)} onClick=${() => setDialog(true)}
      title=${working(session) ? 'Wait for the agent to finish, or stop it first.' : 'Commit the changes and push this branch'}>Publish branch…<//>
      ${session.published && html`<span class="muted small">Published to ${session.published.remote}</span>`}</div>`}
    ${review.list.length > 0 && html`<div class="cmt-send">
      <span><strong>${fresh.length}</strong> ${fresh.length === 1 ? 'comment' : 'comments'} on the diff${stale.length ? ', ' + stale.length + ' outdated' : ''}</span>
      ${stale.length > 0 && html`<label class="check"><input type="checkbox" checked=${outdated} onChange=${event => setOutdated(event.target.checked)} /><span>Include outdated comments</span></label>`}
      <${Button} size="sm" kind="primary" icon="send" busy=${busy} disabled=${!count || session.closed || working(session)} onClick=${send}
        title=${working(session) ? WORKING : ''}>Send ${count || ''} ${count === 1 ? 'comment' : 'comments'} to the agent<//>
      ${working(session) && html`<span class="muted small cmt-wait">${WORKING}</span>`}
    </div>`}
    ${stale.length > 0 && html`<details class="cmt-outdated"><summary>Outdated comments (${stale.length})</summary>
      <p class="muted small">The line each one was written on has changed or is gone. They are only sent if you include them.</p>
      ${stale.map(comment => html`<div class="cmt-old-item" key=${comment.id}>
        <p class="mono small cmt-where">${comment.path}, ${comment.side === 'old' ? 'removed line ' : 'line '}${comment.line}</p>
        <pre class="cmt-quote mono">${comment.lineText}</pre>
        <${Comment} comment=${comment} review=${review} /></div>`)}</details>`}
    ${session.published && (tree ? html`<${PullPanel} session=${session} />`
      : html`<p class="muted small">This session's worktree was removed, so its pull request is not shown here.${githubLike(session.published.url, 'github.com') ? html` <a href=${session.published.url} target="_blank" rel="noopener noreferrer">Open the page on GitHub</a>.` : ''}</p>`)}
    ${dialog && html`<${PublishDialog} session=${session} onClose=${() => setDialog(false)} />`}
  </div>`;
}
