import { html, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Confirm, Empty, Icon, MODES, Modal, ProviderMark } from '/ui.mjs';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function describe(schedule) {
  if (schedule.type === 'interval') {
    const m = schedule.minutes;
    return 'Every ' + (m % 1440 === 0 ? m / 1440 + (m === 1440 ? ' day' : ' days') : m % 60 === 0 ? m / 60 + (m === 60 ? ' hour' : ' hours') : m + ' minutes');
  }
  return (schedule.days?.length ? schedule.days.map(day => DAYS[day]).join(', ') : 'Every day') + ' at ' + schedule.time;
}
const when = ts => ts ? new Date(ts).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }) : '—';

function AutomationForm({ automation, onClose }) {
  const projects = useStore(s => s.projects);
  const providers = useStore(s => s.providers).filter(provider => provider.available);
  const defaultProvider = useStore(s => s.settings.defaultProvider);
  const initial = automation || { name: '', prompt: '', projectId: projects[0]?.id, provider: (providers.find(provider => provider.id === defaultProvider) || providers[0])?.id, mode: 'auto-edit', isolate: true, schedule: { type: 'daily', time: '09:00' } };
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const patch = change => setDraft({ ...draft, ...change });
  const schedule = draft.schedule;
  const save = async event => {
    event.preventDefault();
    setBusy(true);
    const body = { name: draft.name, prompt: draft.prompt, projectId: draft.projectId, provider: draft.provider, mode: draft.mode, isolate: draft.isolate, schedule };
    const ok = await attempt(() => automation ? api('PATCH', 'automations/' + automation.id, body) : api('POST', 'automations', body));
    setBusy(false);
    if (ok) onClose();
  };
  return html`<${Modal} title=${automation ? 'Edit automation' : 'New automation'} onClose=${onClose} wide>
    <form onSubmit=${save}>
      <div class="modal-body form">
        <label>Name<input class="input" value=${draft.name} onInput=${event => patch({ name: event.target.value })} placeholder="Morning dependency check" /></label>
        <label>Instructions<textarea class="input" rows="5" value=${draft.prompt} onInput=${event => patch({ prompt: event.target.value })}
          placeholder="Check for outdated dependencies, update the safe ones, run the tests and summarise what changed." /></label>
        <div class="grid-2">
          <label>Project<select class="input" value=${draft.projectId} onChange=${event => patch({ projectId: event.target.value })}>
            ${projects.map(project => html`<option value=${project.id}>${project.name}</option>`)}</select></label>
          <label>Agent<select class="input" value=${draft.provider} onChange=${event => patch({ provider: event.target.value })}>
            ${providers.map(provider => html`<option value=${provider.id}>${provider.label}</option>`)}</select></label>
          <label>Repeat<select class="input" value=${schedule.type} onChange=${event => patch({ schedule: event.target.value === 'daily' ? { type: 'daily', time: '09:00' } : { type: 'interval', minutes: 60 } })}>
            <option value="daily">At a set time</option><option value="interval">On an interval</option></select></label>
          ${schedule.type === 'daily'
            ? html`<label>Time<input class="input" type="time" value=${schedule.time} onInput=${event => patch({ schedule: { ...schedule, time: event.target.value } })} /></label>`
            : html`<label>Every (minutes)<input class="input" type="number" min="5" value=${schedule.minutes} onInput=${event => patch({ schedule: { ...schedule, minutes: Number(event.target.value) } })} /></label>`}
          <label>Permissions<select class="input" value=${draft.mode} onChange=${event => patch({ mode: event.target.value })}>
            ${MODES.map(mode => html`<option value=${mode.id}>${mode.label} — ${mode.hint}</option>`)}</select></label>
          <label class="check inline"><input type="checkbox" checked=${draft.isolate} onChange=${event => patch({ isolate: event.target.checked })} /> Run in a fresh worktree</label>
        </div>
        ${schedule.type === 'daily' && html`<div class="days">${DAYS.map((day, index) => {
          const days = schedule.days || [0, 1, 2, 3, 4, 5, 6];
          return html`<button type="button" class=${'day' + (days.includes(index) ? ' on' : '')} aria-pressed=${days.includes(index)}
            onClick=${() => { const next = days.includes(index) ? days.filter(d => d !== index) : [...days, index].sort(); if (next.length) patch({ schedule: { ...schedule, days: next } }); }}>${day}</button>`; })}</div>`}
        ${draft.mode === 'ask' && html`<p class="hint warn"><${Icon} name="alert" size=${13} /> With “Ask first”, a run pauses at the first edit or command until you approve it here.</p>`}
        <p class="hint">Automations fire while AgentSutra is running. A run that was due while the app was closed is skipped.</p>
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//>
        <${Button} type="submit" kind="primary" busy=${busy} disabled=${!draft.name.trim() || !draft.prompt.trim() || !draft.projectId || !draft.provider}>Save<//></footer>
    </form>
  <//>`;
}

export function AutomationsView() {
  const automations = useStore(s => s.automations);
  const projects = useStore(s => s.projects);
  const providers = useStore(s => s.providers);
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const ready = projects.length > 0 && providers.some(provider => provider.available);
  return html`<main class="page">
    <div class="page-inner">
      <header class="page-head">
        <div><h1>Automations</h1><p class="lede">Hand an agent a recurring job. Each run starts a fresh session you can review like any other.</p></div>
        <${Button} kind="primary" icon="plus" disabled=${!ready} onClick=${() => setEditing({})}>New automation<//>
      </header>
      ${!ready && html`<div class="notice notice-info">Add a project and set up at least one agent first.</div>`}
      ${!automations.length ? html`<${Empty} icon="clock" title="No automations yet">For example: triage new issues every morning, or run the test suite and fix failures every night.<//>`
        : html`<div class="cards">${automations.map(automation => {
            const provider = providers.find(entry => entry.id === automation.provider) || { label: automation.provider };
            const project = projects.find(entry => entry.id === automation.projectId);
            return html`<article class=${'card' + (automation.enabled ? '' : ' off')} key=${automation.id}>
              <div class="card-main">
                <div class="card-title"><${Icon} name="clock" size=${16} /><strong>${automation.name}</strong><span class="chip">${describe(automation.schedule)}</span></div>
                <p class="muted clamp">${automation.prompt}</p>
                <div class="small muted row wrap"><span><${ProviderMark} id=${automation.provider} label=${provider.label} size=${14} /> ${provider.label}</span>
                  <span><${Icon} name="folder" size=${12} /> ${project?.name || 'missing project'}</span>
                  <span>Next: ${automation.enabled ? when(automation.nextRunAt) : 'paused'}</span>
                  ${automation.lastSessionId && html`<a href=${'#/s/' + automation.lastSessionId}>Last run: ${when(automation.lastRunAt)}</a>`}</div>
                ${automation.lastError && html`<div class="field-error">Last run did not start: ${automation.lastError}</div>`}
              </div>
              <div class="card-actions">
                <label class="switch" title=${automation.enabled ? 'Pause' : 'Resume'}><input type="checkbox" checked=${automation.enabled}
                  onChange=${event => attempt(() => api('PATCH', 'automations/' + automation.id, { enabled: event.target.checked }))} /><span /></label>
                <${Button} size="sm" icon="play" onClick=${() => attempt(() => api('POST', 'automations/' + automation.id + '/run', {}), 'Started a run.')}>Run now<//>
                <button class="icon-btn" onClick=${() => setEditing(automation)} aria-label=${'Edit ' + automation.name}><${Icon} name="edit" /></button>
                <button class="icon-btn" onClick=${() => setRemoving(automation)} aria-label=${'Delete ' + automation.name}><${Icon} name="trash" /></button>
              </div>
            </article>`; })}</div>`}
    </div>
    ${editing && html`<${AutomationForm} automation=${editing.id ? editing : null} onClose=${() => setEditing(null)} />`}
    ${removing && html`<${Confirm} title=${'Delete ' + removing.name + '?'} danger action="Delete" body="The schedule is removed. Sessions from earlier runs are kept."
      onConfirm=${() => attempt(() => api('DELETE', 'automations/' + removing.id))} onClose=${() => setRemoving(null)} />`}
  </main>`;
}
