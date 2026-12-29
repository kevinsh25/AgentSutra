import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, go, toast } from '/store.mjs';
import { Button, Modal, ModeSelect, ago } from '/ui.mjs';

// Bring a conversation from Claude Code or Codex into AgentSutra. The list is read from the agent's own folder on this
// computer (core/import.mjs); nothing is sent anywhere. Open from the New session page.
const AGENTS = [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }];
const tail = path => path.split(/[\\/]/).filter(Boolean).slice(-2).join('/');

// What will happen to the chosen conversation, in words.
function Outcome({ entry, label, project, available }) {
  if (!entry) return html`<p class="hint">Choose a conversation to see what importing it does.</p>`;
  if (entry.resumes) {
    return html`<p class="hint import-outcome">New messages continue the real ${label} conversation, so the agent still has all of it. It works in <strong>${project.name}</strong> itself, not in a new worktree, because ${label} keeps its conversations per folder. Its changes go straight into your files.</p>`;
  }
  const why = !available ? label + ' is not installed or not set up on this machine.'
    : !entry.encodedOk && entry.project ? label + ' stores this conversation under a name that does not match its folder.'
    : 'It was made in a folder that is not inside ' + project.name + '.';
  return html`<p class="hint import-outcome warn">History only — a new message starts a new conversation with this history not sent. ${why}</p>`;
}

export function ImportDialog({ project, onClose }) {
  const [agent, setAgent] = useState('claude');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState('');
  const [mode, setMode] = useState('ask');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setData(null); setError(''); setPicked('');
    api('GET', 'import/sessions?agent=' + agent + '&project=' + encodeURIComponent(project.id)).then(next => { if (live) setData(next); }, failure => { if (live) setError(failure.message); });
    return () => { live = false; };
  }, [agent, project.id]);
  const label = AGENTS.find(entry => entry.id === agent).label;
  const entry = data?.sessions.find(item => item.key === picked);
  const here = data?.sessions.filter(item => item.forProject) || [];
  const others = data?.sessions.filter(item => !item.forProject) || [];

  const start = async () => {
    setBusy(true);
    const result = await attempt(() => api('POST', 'import', { agent, key: picked, projectId: project.id, mode }));
    setBusy(false);
    if (!result) return;
    if (result.notShown) toast(result.notShown + (result.notShown === 1 ? ' record was' : ' records were') + ' not shown. The first note in the session says which.', 'info');
    onClose();
    go('s/' + result.session.id);
  };

  const row = item => html`<label class=${'import-row' + (picked === item.key ? ' on' : '')} key=${item.key}>
    <input type="radio" name="import-session" value=${item.key} checked=${picked === item.key} onChange=${() => setPicked(item.key)} />
    <span class="import-main">
      <span class="import-prompt">${item.title || item.prompt}</span>
      <span class="muted small">${item.title ? item.prompt + ' · ' : ''}${ago(item.time)} · ${item.messages}${item.more ? '+' : ''} ${item.messages === 1 ? 'message' : 'messages'} · <span class="mono" title=${item.folder}>${tail(item.folder) || 'unknown folder'}</span></span>
    </span>
    <span class=${'chip ' + (item.resumes ? 'chip-ok' : 'muted')}>${item.resumes ? 'continues' : 'history only'}</span>
  </label>`;

  return html`<${Modal} title="Import a session" onClose=${onClose} wide>
    <div class="modal-body">
      <p class="muted small">Bring a conversation you already have in Claude Code or Codex into <strong>${project.name}</strong>. It is read from that program's own saved files on this computer; nothing is uploaded.</p>
      <div class="segmented" role="group" aria-label="Import from">
        ${AGENTS.map(item => html`<button class=${agent === item.id ? 'on' : ''} aria-pressed=${agent === item.id} onClick=${() => setAgent(item.id)}>${item.label}</button>`)}
      </div>
      <div class="import-list" aria-label=${label + ' conversations'}>
        ${error ? html`<p class="notice notice-error" role="alert">${error}</p>`
          : !data ? html`<p class="muted pad">Looking…</p>`
          : !data.sessions.length ? html`<p class="muted pad">${data.note || 'No ' + label + ' conversations were found.'}</p>`
          : html`${here.length > 0 && html`<h3 class="import-head">In ${project.name}</h3>${here.map(row)}`}
            ${others.length > 0 && html`<h3 class="import-head">${here.length ? 'Other folders' : 'Conversations in other folders'}</h3>${others.map(row)}`}`}
      </div>
      ${data?.note && data.sessions.length > 0 && html`<p class="muted small">${data.note}</p>`}
      <${Outcome} entry=${entry} label=${label} project=${project} available=${data?.available} />
      <div class="field-row import-mode">
        <span class="muted small">Ask before edits and commands?</span>
        <${ModeSelect} value=${mode} onChange=${setMode} />
      </div>
      <p class="hint">The permission mode is the one you choose here. A conversation recorded with another mode, such as bypass permissions, imports as “Ask first” unless you change it.</p>
    </div>
    <footer><${Button} onClick=${onClose}>Cancel<//>
      <${Button} kind="primary" busy=${busy} disabled=${!picked} onClick=${start}>Import<//></footer>
  <//>`;
}
