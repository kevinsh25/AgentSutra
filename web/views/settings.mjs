import { html, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Confirm, Icon, MODES } from '/ui.mjs';

export function SettingsView() {
  const settings = useStore(s => s.settings);
  const projects = useStore(s => s.projects);
  const sessions = useStore(s => s.sessions);
  const version = useStore(s => s.version);
  const dataDir = useStore(s => s.dataDir);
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
      <section class="block form">
        <h2>New sessions</h2>
        <label>Default permission mode<select class="input" value=${settings.defaultMode || 'ask'} onChange=${event => save({ defaultMode: event.target.value })}>
          ${MODES.map(mode => html`<option value=${mode.id}>${mode.label} — ${mode.hint}</option>`)}</select></label>
        <label class="check"><input type="checkbox" checked=${settings.isolateByDefault !== false} onChange=${event => save({ isolateByDefault: event.target.checked })} />
          <span>Start each session in its own Git worktree when the project allows it</span></label>
      </section>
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
