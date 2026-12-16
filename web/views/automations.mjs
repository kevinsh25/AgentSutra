import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Confirm, Empty, Icon, MODES, Modal, ProviderMark } from '/ui.mjs';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const money = amount => '$' + (amount || 0).toFixed(2);
const WHY = { schedule: 'Schedule', 'catch-up': 'Catch-up', manual: 'Manual' };
const ENDED = { running: ['Still running', ''], finished: ['Finished', 'chip-ok'], failed: ['Failed', 'chip-bad'], stopped: ['Stopped', 'chip-warn'], removed: ['Session deleted', ''] };
const inWords = ts => new Date(ts).toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

function describe(schedule) {
  if (schedule.type === 'cron') return 'Cron ' + schedule.expr;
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
  const [preview, setPreview] = useState({ runs: [] });
  const patch = change => setDraft({ ...draft, ...change });
  const schedule = draft.schedule;
  const scheduleKey = JSON.stringify(schedule);
  // The next three runs, in words, from the same code that will schedule them.
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => api('POST', 'automations/preview', { schedule })
      .then(result => current && setPreview(result), error => current && setPreview({ error: error.message })), 250);
    return () => { current = false; clearTimeout(timer); };
  }, [scheduleKey]);
  const save = async event => {
    event.preventDefault();
    setBusy(true);
    const body = { name: draft.name, prompt: draft.prompt, projectId: draft.projectId, provider: draft.provider, mode: draft.mode, isolate: draft.isolate, schedule,
      catchUp: draft.catchUp || 'skip', skipIfRunning: draft.skipIfRunning !== false, maxPerDay: draft.maxPerDay ? Number(draft.maxPerDay) : null };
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
          <label>Repeat<select class="input" value=${schedule.type} onChange=${event => patch({ schedule: event.target.value === 'daily' ? { type: 'daily', time: '09:00' } : event.target.value === 'cron' ? { type: 'cron', expr: '0 9 * * 1-5' } : { type: 'interval', minutes: 60 } })}>
            <option value="daily">At a set time</option><option value="interval">On an interval</option><option value="cron">Cron expression</option></select></label>
          ${schedule.type === 'daily'
            ? html`<label>Time<input class="input" type="time" value=${schedule.time} onInput=${event => patch({ schedule: { ...schedule, time: event.target.value } })} /></label>`
            : schedule.type === 'cron'
            ? html`<label>Cron expression<input class="input mono" value=${schedule.expr} spellcheck="false" autocomplete="off" aria-describedby="cron-help" onInput=${event => patch({ schedule: { type: 'cron', expr: event.target.value } })} /></label>`
            : html`<label>Every (minutes)<input class="input" type="number" min="5" value=${schedule.minutes} onInput=${event => patch({ schedule: { ...schedule, minutes: Number(event.target.value) } })} /></label>`}
          <label>Permissions<select class="input" value=${draft.mode} onChange=${event => patch({ mode: event.target.value })}>
            ${MODES.map(mode => html`<option value=${mode.id}>${mode.label} — ${mode.hint}</option>`)}</select></label>
          <label class="check inline"><input type="checkbox" checked=${draft.isolate} onChange=${event => patch({ isolate: event.target.checked })} /> Run in a fresh worktree</label>
        </div>
        ${schedule.type === 'daily' && html`<div class="days">${DAYS.map((day, index) => {
          const days = schedule.days || [0, 1, 2, 3, 4, 5, 6];
          return html`<button type="button" class=${'day' + (days.includes(index) ? ' on' : '')} aria-pressed=${days.includes(index)}
            onClick=${() => { const next = days.includes(index) ? days.filter(d => d !== index) : [...days, index].sort(); if (next.length) patch({ schedule: { ...schedule, days: next } }); }}>${day}</button>`; })}</div>`}
        ${schedule.type === 'cron' && html`<p class="hint" id="cron-help">Five fields: minute, hour, day of month, month, day of week. For example <code>30 9 * * mon-fri</code> is 09:30 on weekdays, and <code>*/15 * * * *</code> is every 15 minutes. Times are in this computer's time zone.</p>`}
        <div class="runs-next" aria-live="polite">${preview.error ? html`<div class="field-error">${preview.error}</div>`
          : preview.runs.length ? html`<strong>Next runs</strong><ol>${preview.runs.map(ts => html`<li key=${ts}>${inWords(ts)}</li>`)}</ol>` : null}</div>
        <div class="grid-2">
          <label>If runs were missed while the app was closed<select class="input" value=${draft.catchUp || 'skip'} onChange=${event => patch({ catchUp: event.target.value })}>
            <option value="skip">Skip them</option><option value="once">Run once when the app starts</option></select></label>
          <label>Most runs per day<input class="input" type="number" min="1" max="1000" value=${draft.maxPerDay || ''} placeholder="No limit" onInput=${event => patch({ maxPerDay: event.target.value })} /></label>
          <label class="check inline"><input type="checkbox" checked=${draft.skipIfRunning !== false} onChange=${event => patch({ skipIfRunning: event.target.checked })} /> Do not start while the previous run is still working</label>
        </div>
        ${draft.mode === 'ask' && html`<p class="hint warn"><${Icon} name="alert" size=${13} /> With “Ask first”, a run pauses at the first edit or command until you approve it here.</p>`}
        <p class="hint">Automations run only while AgentSutra is running. To keep it running without a window, start it with <code>node agentsutra.mjs serve</code>. Limits apply to scheduled runs, never to Run now.</p>
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//>
        <${Button} type="submit" kind="primary" busy=${busy} disabled=${!draft.name.trim() || !draft.prompt.trim() || !draft.projectId || !draft.provider}>Save<//></footer>
    </form>
  <//>`;
}

function Runs({ automation }) {
  const history = automation.history || [];
  if (!history.length) return null;
  return html`<details class="runs">
    <summary>Run history (${history.length})</summary>
    <ul>${history.map(entry => {
      const [label, kind] = ENDED[entry.ended] || ['', ''];
      return html`<li key=${entry.at + (entry.sessionId || entry.skipped || '')}>
        <span class="runs-when">${when(entry.at)}</span><span class="chip">${WHY[entry.why] || entry.why}</span>
        ${entry.skipped ? html`<span class="runs-note"><strong>Not started${entry.count > 1 ? ' (' + entry.count + ' times)' : ''}.</strong> ${entry.note}</span>`
          : entry.error ? html`<span class="runs-note field-error">Did not start: ${entry.error}</span>`
          : html`${label && html`<span class=${'chip ' + kind}>${label}</span>`}
            <span class="muted small">${entry.costUsd ? money(entry.costUsd) : 'cost not reported'}</span>
            ${entry.sessionId && entry.ended !== 'removed' && html`<a href=${'#/s/' + entry.sessionId}>Open session</a>`}`}
      </li>`; })}</ul></details>`;
}

// Reported spending against the limits. Only cost that agents report is counted, and the page says so.
function Spending() {
  const [usage, setUsage] = useState(null);
  const signature = useStore(s => s.automations.map(a => (a.history?.[0]?.at || 0) + ':' + (a.history?.[0]?.ended || '')).join(','));
  useEffect(() => { api('GET', 'usage?days=1').then(setUsage, () => {}); }, [signature]);
  if (!usage) return null;
  const { limits, spent } = usage;
  const hit = [['today', 'daily', limits.dailyUsd], ['month', 'monthly', limits.monthlyUsd]].filter(([key, , limit]) => limit && spent[key].costUsd >= limit);
  const part = (label, period, limit) => html`<span>${label}: <strong>${money(period.costUsd)}</strong>${limit ? ' of ' + money(limit) : ''}</span>`;
  return html`<section class="spend" aria-label="Spending">
    ${hit.length > 0 && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /> <span>The ${hit.map(([, name]) => name).join(' and ')} spending limit is reached, so automations are not starting new sessions. Sessions you start yourself are not affected. <a href="#/settings">Change the limits</a>.</span></div>`}
    <div class="row wrap small">${part('Reported cost today', spent.today, limits.dailyUsd)}${part('This month', spent.month, limits.monthlyUsd)}
      <span class="muted">${!limits.dailyUsd && !limits.monthlyUsd ? html`No spending limit. <a href="#/settings">Set one</a>.` : html`<a href="#/settings">Limits</a>`}</span></div>
    <p class="hint">${'Many agents and services do not report cost, so a limit counts only what is reported. ' +
      (spent.today.noCost ? spent.today.noCost + (spent.today.noCost === 1 ? ' session' : ' sessions') + ' today reported no cost' : 'No session today without a reported cost') + (spent.month.noCost ? ', ' + spent.month.noCost + ' this month' : '') + '.'}</p>
  </section>`;
}

// Settings: spending limits for automations, in US dollars.
export function SpendingLimits() {
  const limits = useStore(s => s.settings.limits) || {};
  const [draft, setDraft] = useState({ dailyUsd: limits.dailyUsd ?? '', monthlyUsd: limits.monthlyUsd ?? '' });
  const [busy, setBusy] = useState(false);
  const save = async event => {
    event.preventDefault();
    setBusy(true);
    await attempt(() => api('PUT', 'settings', { limits: { dailyUsd: draft.dailyUsd === '' ? null : draft.dailyUsd, monthlyUsd: draft.monthlyUsd === '' ? null : draft.monthlyUsd } }), 'Saved the limits.');
    setBusy(false);
  };
  return html`<section class="block form">
    <h2>Spending limits for automations</h2>
    <form onSubmit=${save} class="form">
      <div class="grid-2">
        <label>Per day (US dollars)<input class="input" inputmode="decimal" value=${draft.dailyUsd} placeholder="No limit" onInput=${event => setDraft({ ...draft, dailyUsd: event.target.value })} /></label>
        <label>Per month (US dollars)<input class="input" inputmode="decimal" value=${draft.monthlyUsd} placeholder="No limit" onInput=${event => setDraft({ ...draft, monthlyUsd: event.target.value })} /></label>
      </div>
      <p class="muted small">When a limit is reached, automations stop starting new sessions and say why in their run history. Sessions you start yourself are never blocked and a session that is running is never stopped.
        The limit counts only the cost that agents report. Many agents and services report none, so those sessions add nothing here. Every session counts, including ones you start by hand, but only scheduled runs are held back. A session counts on the day it was created.</p>
      <div><${Button} type="submit" kind="primary" size="sm" busy=${busy}>Save limits<//></div>
    </form>
  </section>`;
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
      <${Spending} />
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
                  ${automation.catchUp === 'once' && html`<span class="chip">Catches up once</span>`}${automation.maxPerDay && html`<span class="chip">Up to ${automation.maxPerDay} a day</span>`}
                  ${automation.lastSessionId && html`<a href=${'#/s/' + automation.lastSessionId}>Last run: ${when(automation.lastRunAt)}</a>`}</div>
                ${automation.lastError && html`<div class="field-error">Last run did not start: ${automation.lastError}</div>`}
                ${automation.enabled && automation.history?.[0]?.skipped && html`<div class="hint warn"><${Icon} name="alert" size=${13} /> <span>Held back: ${automation.history[0].note}</span></div>`}
                <${Runs} automation=${automation} />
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
    ${removing && html`<${Confirm} title=${'Delete ' + removing.name + '?'} danger action="Delete" body="The schedule and its run history are removed. Sessions from earlier runs are kept."
      onConfirm=${() => attempt(() => api('DELETE', 'automations/' + removing.id))} onClose=${() => setRemoving(null)} />`}
  </main>`;
}
