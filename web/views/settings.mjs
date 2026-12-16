import { html, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { sendTestNotification, setNotificationsEnabled, useNotificationState } from '/notify.mjs';
import { Button, Confirm, Icon, MODES } from '/ui.mjs';
import { SpendingLimits } from '/views/automations.mjs';
import { DevicesPanel } from '/views/devices.mjs';
import { DictationSetting, KeyStorage } from '/views/key-storage.mjs';
import { IssueConnections } from '/views/issues.mjs';

const NOTE = {
  on: 'On. You will be notified when a session needs your approval, and when one finishes or fails while this window is in the background.',
  off: 'Off. Your browser is only asked for permission when you turn this on.',
  blocked: 'Blocked by the browser. Allow notifications for this site in the browser\'s site settings, then turn this on again.',
  unsupported: 'This browser does not support notifications.'
};

function Notifications() {
  const state = useNotificationState();
  return html`<section class="block form">
    <h2>Notifications</h2>
    <label class="check"><input type="checkbox" checked=${state === 'on'} disabled=${state === 'blocked' || state === 'unsupported'} aria-describedby="notify-note"
      onChange=${async event => {
        const box = event.target;
        // The state may not change (prompt dismissed), so no re-render would undo the click.
        box.checked = (await setNotificationsEnabled(box.checked)) === 'on';
      }} />
      <span>Show a system notification when a session needs you</span></label>
    <p class="muted small" id="notify-note">${NOTE[state]}</p>
    ${state === 'on' && html`<div><${Button} size="sm" onClick=${sendTestNotification}>Send a test notification<//></div>`}
  </section>`;
}

export function SettingsView() {
  const settings = useStore(s => s.settings);
  const projects = useStore(s => s.projects);
  const sessions = useStore(s => s.sessions);
  const version = useStore(s => s.version);
  const dataDir = useStore(s => s.dataDir);
  const remote = useStore(s => s.remote);
  const [removing, setRemoving] = useState(null);
  const save = patch => attempt(() => api('PUT', 'settings', patch));
  return html`<main class="page">
    <div class="page-inner narrow">
      <header class="page-head"><div><h1>Settings</h1></div></header>
      <section class="block form">
        <h2>Appearance</h2>
        <div class="segmented" role="radiogroup" aria-label="Theme">${[['system', 'Match system'], ['light', 'Light'], ['dark', 'Dark']].map(([id, label]) =>
          html`<button role="radio" aria-checked=${(settings.theme || 'system') === id} class=${(settings.theme || 'system') === id ? 'on' : ''} onClick=${() => save({ theme: id })}>${label}</button>`)}</div>
      </section>
      <${Notifications} />
      ${remote?.enabled && !remote.device && html`<${DevicesPanel} />`}
      <section class="block form">
        <h2>New sessions</h2>
        <label>Default permission mode<select class="input" value=${settings.defaultMode || 'ask'} onChange=${event => save({ defaultMode: event.target.value })}>
          ${MODES.map(mode => html`<option value=${mode.id}>${mode.label} — ${mode.hint}</option>`)}</select></label>
        <label class="check"><input type="checkbox" checked=${settings.isolateByDefault !== false} onChange=${event => save({ isolateByDefault: event.target.checked })} />
          <span>Start each session in its own Git worktree when the project allows it</span></label>
      </section>
      <${DictationSetting} settings=${settings} save=${save} />
      <${KeyStorage} />
      <${SpendingLimits} />
      <${IssueConnections} />
      <section class="block">
        <h2>Projects</h2>
        ${!projects.length ? html`<p class="muted">No projects yet. Add one from <a href="#/new">New session</a>.</p>`
          : html`<ul class="plain">${projects.map(project => {
              const count = sessions.filter(session => session.projectId === project.id).length;
              return html`<li class="row"><${Icon} name="folder" size=${15} /><div class="grow"><strong>${project.name}</strong><div class="muted mono small">${project.path}</div></div>
                <span class="muted small">${count} ${count === 1 ? 'session' : 'sessions'}</span>
                <button class="icon-btn" disabled=${count > 0} title=${count ? 'Delete its sessions first' : 'Remove from AgentSutra'} onClick=${() => setRemoving(project)} aria-label=${'Remove ' + project.name}><${Icon} name="trash" /></button></li>`; })}</ul>`}
      </section>
      <section class="block">
        <h2>About</h2>
        <p class="muted">AgentSutra ${version} · MIT licence · <a href="https://github.com/kevinsh25/AgentSutra" target="_blank" rel="noopener noreferrer">Source on GitHub</a></p>
        <p class="muted">Sessions, settings and worktrees are stored as plain files in <code>${dataDir}</code>. Nothing is sent anywhere by AgentSutra itself; each agent talks to its own provider.</p>
      </section>
    </div>
    ${removing && html`<${Confirm} title=${'Remove ' + removing.name + '?'} action="Remove" body="The project is removed from AgentSutra. The folder and its files are not touched."
      onConfirm=${() => attempt(() => api('DELETE', 'projects/' + removing.id))} onClose=${() => setRemoving(null)} />`}
  </main>`;
}
