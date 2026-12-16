import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';

const SOURCES = [['github', 'GitHub'], ['linear', 'Linear'], ['jira', 'Jira']];

// What goes into the prompt box when an issue is picked. The person reads and edits it before anything starts.
const promptFor = issue => 'Work on this issue.\n\n' + issue.ref + ': ' + issue.title + (issue.url ? '\n' + issue.url : '') + (issue.body ? '\n\n' + issue.body : '');

// "From an issue" in the new-session view. Nothing here starts a session: picking an issue only fills the prompt box.
export function IssuePicker({ project, onPick }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState('github');
  const [state, setState] = useState({ loading: false });
  useEffect(() => setState({ loading: false }), [source, project.id]);
  const load = async () => {
    setState({ loading: true });
    try { setState({ loading: false, ...(await api('GET', 'issues/' + source + (source === 'github' ? '?project=' + encodeURIComponent(project.id) : ''))) }); }
    catch (error) { setState({ loading: false, issues: [], error: error.message }); }
  };
  return html`<details class="issue-picker" open=${open} onToggle=${event => setOpen(event.target.open)}>
    <summary><${Icon} name="branch" size=${14} /> From an issue</summary>
    <div class="issue-body">
      <div class="row wrap">
        <div class="segmented" role="radiogroup" aria-label="Where the issue is">${SOURCES.map(([id, label]) =>
          html`<button type="button" role="radio" aria-checked=${source === id} class=${source === id ? 'on' : ''} onClick=${() => setSource(id)}>${label}</button>`)}</div>
        <${Button} size="sm" busy=${state.loading} onClick=${load}>${state.issues ? 'Refresh' : source === 'github' ? 'List open issues of ' + project.name : source === 'linear' ? 'List my open issues' : 'List my open issues'}<//>
      </div>
      ${state.error && html`<p class="hint warn"><${Icon} name="alert" size=${13} /> <span>${state.error}${/Settings/.test(state.error) ? html` <a href="#/settings">Open Settings</a>` : ''}</span></p>`}
      ${state.issues && !state.issues.length && !state.error && html`<p class="muted small">No open issues found.</p>`}
      ${state.issues?.length > 0 && html`<ul class="issue-list" aria-label="Issues">${state.issues.map(issue => html`<li key=${issue.ref + issue.title}>
        <button type="button" class="issue-row" onClick=${() => { onPick(promptFor(issue)); setOpen(false); }} title="Put this issue in the prompt box">
          <span class="issue-ref mono">${issue.ref}</span>
          <span class="issue-title">${issue.title}</span>
          <span class="issue-meta muted small">${[issue.author && 'by ' + issue.author, issue.status].filter(Boolean).join(' · ')}</span>
          ${issue.labels.map(label => html`<span class="chip" key=${label}>${label}</span>`)}
        </button></li>`)}</ul>
        <p class="hint">Text in issues was written by other people. Picking one only fills the prompt box below: read and edit it before you start.</p>`}
    </div>
  </details>`;
}

// Settings: one connection each for Linear and Jira. A saved key is never shown again, and is sent only to the address it was saved for.
export function IssueConnections() {
  const [info, setInfo] = useState(null);
  const [linear, setLinear] = useState('');
  const [jira, setJira] = useState({ site: '', email: '', key: '', confirmLocal: false });
  const [busy, setBusy] = useState('');
  useEffect(() => { api('GET', 'integrations').then(result => { setInfo(result); setJira(j => ({ ...j, site: result.jira.site, email: result.jira.email })); }, () => {}); }, []);
  const run = (name, action, done) => async event => {
    event?.preventDefault();
    setBusy(name);
    const result = await attempt(action, done);
    setBusy('');
    if (result) { setInfo(result); if (name === 'linear') setLinear(''); else setJira(j => ({ ...j, key: '', site: result.jira.site, email: result.jira.email })); }
    return result;
  };
  if (!info) return null;
  return html`<section class="block form" id="issue-connections">
    <h2>Issue trackers</h2>
    <p class="muted small">Connect Linear or Jira to start a session from one of your issues (New session, From an issue). A key is saved on this computer only, is never shown again, and is sent only to the address it was saved for. GitHub needs no connection here: it uses your own <code>gh</code> sign-in.</p>
    <form onSubmit=${run('linear', () => api('PUT', 'integrations/linear', { key: linear }), 'Saved the Linear key.')} class="form">
      <h3>Linear</h3>
      <div class="grid-2">
        <label>API key<input class="input mono" type="password" autocomplete="off" spellcheck="false" value=${linear} placeholder=${info.linear.connected ? 'Saved. Paste a new key to replace it' : 'lin_api_…'} onInput=${event => setLinear(event.target.value)} /></label>
      </div>
      <div class="row"><${Button} type="submit" kind="primary" size="sm" busy=${busy === 'linear'} disabled=${!linear.trim()}>Save key<//>
        ${info.linear.connected && html`<${Button} size="sm" onClick=${() => run('linear', () => api('DELETE', 'integrations/linear'), 'Removed the Linear key.')()}>Remove<//>`}
        <span class="muted small">Sent only to api.linear.app. Lists issues assigned to you that are not completed.</span></div>
    </form>
    <form onSubmit=${run('jira', () => api('PUT', 'integrations/jira', { site: jira.site, email: jira.email, key: jira.key || undefined, confirmLocal: jira.confirmLocal }), 'Saved the Jira connection.')} class="form">
      <h3>Jira</h3>
      <div class="grid-2">
        <label>Site address<input class="input" value=${jira.site} placeholder="your-team.atlassian.net" spellcheck="false" onInput=${event => setJira({ ...jira, site: event.target.value })} /></label>
        <label>Email<input class="input" type="email" value=${jira.email} placeholder="you@example.com" onInput=${event => setJira({ ...jira, email: event.target.value })} /></label>
        <label>API token<input class="input mono" type="password" autocomplete="off" spellcheck="false" value=${jira.key} placeholder=${info.jira.connected ? 'Saved. Paste a new token to replace it' : 'Atlassian API token'} onInput=${event => setJira({ ...jira, key: event.target.value })} /></label>
      </div>
      <label class="check"><input type="checkbox" checked=${jira.confirmLocal} onChange=${event => setJira({ ...jira, confirmLocal: event.target.checked })} />
        <span>This address is on this computer or my own network. I understand the token will be sent there.</span></label>
      <div class="row"><${Button} type="submit" kind="primary" size="sm" busy=${busy === 'jira'} disabled=${!jira.site.trim() || !jira.email.trim()}>Save connection<//>
        ${info.jira.site && html`<${Button} size="sm" onClick=${() => run('jira', () => api('DELETE', 'integrations/jira'), 'Removed the Jira connection.')()}>Remove<//>`}
        <span class="muted small">${info.jira.connected ? 'Connected to ' + info.jira.site + '. ' : ''}The token is sent only to this site. If you change the site, the token is removed. Lists issues assigned to you that are not done.</span></div>
    </form>
  </section>`;
}
