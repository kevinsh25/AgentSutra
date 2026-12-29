import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, useStore } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';
import { closingLine, hasClosing, sameRepo, withClosing } from '/draft-logic.mjs';

// "Draft": ask one of your model connections to write a commit message or a pull request text from this session's diff.
// Nothing here commits or creates anything: the answer goes into the fields you can edit, and you press Commit or Create yourself.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/draft.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/draft.css' }));

const dollars = value => '$' + value.toFixed(value < 1 ? 4 : 2);
const label = entry => entry.label + (entry.model ? ' · ' + entry.model : '');

export function DraftButton({ session, kind, disabled, touched, onDraft }) {
  const device = useStore(s => s.remote?.device);
  const [info, setInfo] = useState(null);
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);   // { text, bad } shown under the button
  const latest = useRef(touched);   // read when the answer arrives, not when the button was pressed
  latest.current = touched;
  const [held, setHeld] = useState(null);     // an answer waiting while the fields hold text the person wrote
  useEffect(() => {
    if (device) return;
    let current = true;
    setInfo(null); setNote(null);
    api('GET', 'sessions/' + session.id + '/draft').then(result => { if (current) { setInfo(result); setPicked(result.chosen); } }, problem => { if (current) setNote({ text: problem.message, bad: true }); });
    return () => { current = false; };
  }, [session.id, device]);
  if (device) return html`<p class="small muted draft-note">Drafting with a model is not available from a paired device. Use the computer.</p>`;
  const ready = (info?.connections || []).filter(entry => entry.available);
  const use = ready.find(entry => entry.id === picked) || (ready.length === 1 ? ready[0] : null);
  const run = async () => {
    if (!info) return;
    if (!ready.length) {
      setNote({ bad: true, none: true, text: info.connections.length ? 'No model connection is ready. ' : 'No model connection is set up. ' });
      return;
    }
    if (!use) { setNote({ bad: true, text: 'Choose which connection to draft with first.' }); return; }
    setBusy(true); setNote(null);
    try {
      const result = await api('POST', 'sessions/' + session.id + '/draft', { kind, connection: use.id });
      setInfo(old => ({ ...old, chosen: use.id }));
      const keep = latest.current;
      if (keep) setHeld(result); else onDraft(result);
      const cost = result.usage.costUsd ? ', ' + dollars(result.usage.costUsd) : '';
      setNote({ removed: result.removed, mentions: result.mentions, text: 'Drafted with ' + label(result.connection) + ' (' + (result.usage.inputTokens + result.usage.outputTokens) + ' tokens' + cost + '). Read it and edit it before you ' + (kind === 'commit' ? 'commit' : 'create the pull request') + '.'
        + (keep ? ' Your text is kept until you choose.' : '') + (result.diffCut ? ' The diff was too long to send in full, so the draft may miss some changes.' : '') + (result.cut ? ' The answer was cut to fit.' : '') });
    } catch (problem) { setNote({ text: problem.message, bad: true }); }
    setBusy(false);
  };
  const tip = use ? 'Sends this session\'s diff (cut if long) and your messages to ' + label(use) + ' and may cost money. Nothing is committed or created.'
    : ready.length > 1 ? 'Choose a connection, then press Draft.' : 'Writes it with one of your model connections.';
  return html`<div class="draft">
    <div class="row wrap">
      <${Button} size="sm" icon="sparkle" busy=${busy} disabled=${disabled || !info} title=${tip} onClick=${run}>Draft<//>
      ${ready.length > 1 && html`<select class="input input-sm" aria-label="Model connection for drafting" value=${picked} onChange=${event => { setPicked(event.target.value); setNote(null); }}>
        <option value="">Choose a connection…</option>${ready.map(entry => html`<option value=${entry.id}>${label(entry)}</option>`)}</select>`}
      ${use && html`<span class="small muted">Uses ${label(use)}</span>`}
    </div>
    ${held && html`<div class="draft-held" role="group" aria-label="Draft waiting to be used"><p class="small"><strong>Draft</strong></p>
      <p class="small mono draft-text">${held.title}</p>${held.body && html`<pre class="small mono draft-text">${held.body}</pre>`}
      <div class="row wrap"><${Button} size="sm" kind="primary" onClick=${() => { onDraft(held); setHeld(null); }}>Replace what is in the fields<//><${Button} size="sm" onClick=${() => setHeld(null)}>Keep my text<//></div></div>`}
    ${(note?.removed?.length > 0 || note?.mentions > 0) && html`<p class="small muted draft-note" role="status">${note.removed?.length ? 'Left out of the draft, because only the checkbox below may close an issue: ' + note.removed.map(line => '"' + line + '"').join(', ') + '. ' : ''}${note.mentions ? 'Names that start with @ were put in backticks so nobody is notified.' : ''}</p>`}
    ${note && html`<p class=${'small draft-note' + (note.bad ? ' warn' : ' muted')} role=${note.bad ? 'alert' : 'status'}>${note.bad && html`<${Icon} name="alert" size=${13} /> `}${note.text}${note.none && html`<a href="#/models">Open the Models page</a> to add one.`}</p>`}
  </div>`;
}

// ---- the issue a session came from -----------------------------------------------------------------------------
// The address was checked when the session was made; it is checked again here, and a link that is not https is shown as text.
const hrefOf = issue => {
  try {
    const url = new URL(issue.url);
    const hosts = { github: 'github.com', linear: 'linear.app' };
    return url.protocol === 'https:' && !url.username && !url.password && (issue.source === 'jira' || url.hostname === hosts[issue.source]) ? url.href : '';
  } catch { return ''; }
};
const SOURCE = { github: 'GitHub', linear: 'Linear', jira: 'Jira' };

// In the session's header.
export function IssueChip({ session }) {
  const issue = session.issue;
  if (!issue) return null;
  const link = hrefOf(issue);
  const text = html`<${Icon} name="branch" size=${13} /> ${issue.ref}`;
  const title = SOURCE[issue.source] + ' issue ' + issue.ref + (issue.title ? ': ' + issue.title : '');
  return link ? html`<a class="chip link mono" href=${link} target="_blank" rel="noopener noreferrer" title=${title}>${text}</a>` : html`<span class="chip mono" title=${title}>${text}</span>`;
}

// In the Create pull request form. `form` holds title and body; `set` changes them.
export function IssueLink({ session, form, set }) {
  const issue = session.issue;
  if (!issue) return null;
  const same = issue.source === 'github' && sameRepo(issue.repo, form.repo);
  if (same) {
    const closes = closingLine(issue.ref);
    return html`<div class="issue-link"><label class="check"><input type="checkbox" checked=${hasClosing(form.body, issue.ref)} onChange=${event => set({ body: withClosing(form.body, issue.ref, event.target.checked) })} /><span>Close issue ${issue.ref} when this merges</span></label>
      <p class="small muted">Adds the line <code>${closes}</code> to the description below. GitHub closes the issue when the pull request is merged into the default branch. Off unless you tick it.</p></div>`;
  }
  if (issue.source === 'github') return html`<p class="small muted">${issue.repo ? 'This session came from GitHub issue ' + issue.ref + ' in ' + issue.repo + ', not in ' + form.repo + '. A closing line is not offered for another repository.'
    : 'This session came from GitHub issue ' + issue.ref + ', but which repository it is in was not recorded, so a closing line is not offered.'}</p>`;
  const link = hrefOf(issue);
  const inTitle = (form.title || '').toUpperCase().includes(issue.ref);
  return html`<div class="issue-link">
    <p class="small">${SOURCE[issue.source]} issue ${link ? html`<a href=${link} target="_blank" rel="noopener noreferrer">${issue.ref}</a>` : html`<strong>${issue.ref}</strong>`}${issue.title ? ' ' + issue.title : ''}</p>
    ${inTitle ? html`<p class="small muted">The title has the key ${issue.ref}.</p>`
      : html`<div class="row wrap"><${Button} size="sm" onClick=${() => set({ title: (issue.ref + ' ' + (form.title || '')).trim().slice(0, 256) })}>Add ${issue.ref} to the title<//></div>`}
    <p class="small muted">${SOURCE[issue.source]}'s GitHub integration, if you set it up, links the pull request to the issue by this key. AgentSutra writes nothing to ${SOURCE[issue.source]}.</p>
  </div>`;
}
