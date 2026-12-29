import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, go, useStore } from '/store.mjs';
import { Composer } from '/transcript.mjs';
import { Button, Confirm, Empty, Icon, MODES, ModeSelect, ProviderMark, StatusDot } from '/ui.mjs';
import { CandidateActions, CheckChip, CheckOutput, PickButton } from '/views/candidate.mjs';

// Team runs: one agent (the lead) starts and reads other sessions (workers) through tools only it gets.
// The person sets the limits here, sees the team as a board, and does every merge, pick and hand-off.
// Titles, prompts and notes come from an agent: they are shown as text, never as markup.

const RANK = { plan: 0, ask: 1, 'auto-edit': 2, full: 3 };
const STATE = {
  waiting_to_start: ['Waiting to start', ''], waiting_for_setup: ['Setting up', 'chip-info'], working: ['Working', 'chip-info'], needs_person: ['Needs you', 'chip-warn'],
  finished: ['Finished', 'chip-ok'], failed: ['Failed', 'chip-bad'], stopped: ['Stopped', 'chip-warn']
};
const modeLabel = id => MODES.find(mode => mode.id === id)?.label || id;

// ---- starting a team, inside the new-session view ----------------------------------------------
export function TeamSetup({ project, onNeedProject }) {
  const providers = useStore(s => s.providers);
  const settings = useStore(s => s.settings);
  const [leads, setLeads] = useState(null);
  const available = providers.filter(provider => provider.available);
  const [lead, setLead] = useState('');
  const [workers, setWorkers] = useState(null);   // null: only the lead's own agent
  const [concurrent, setConcurrent] = useState(3);
  const [total, setTotal] = useState(8);
  const [messages, setMessages] = useState(null);   // null: three times the workers in total
  const [budget, setBudget] = useState('');   // empty: no spending cap
  const [mode, setMode] = useState(settings.defaultMode || 'ask');
  const [workerMode, setWorkerMode] = useState(null);   // null: the same as the lead's
  const [busy, setBusy] = useState(false);
  useEffect(() => { api('GET', 'teams').then(data => setLeads(data.leads), () => setLeads([])); }, [providers.length]);
  const can = id => leads?.find(entry => entry.id === id);
  const chosen = lead && can(lead)?.ok ? lead : available.find(provider => can(provider.id)?.ok)?.id || '';
  const allowed = (workers || [chosen]).filter(id => available.some(provider => provider.id === id));
  const effectiveWorkerMode = workerMode && RANK[workerMode] <= RANK[mode] ? workerMode : mode;
  const toggle = id => {
    const next = allowed.includes(id) ? allowed.filter(entry => entry !== id) : [...allowed, id];
    setWorkers(next);
  };
  const start = async goal => {
    if (!project) { onNeedProject(); return false; }
    if (!chosen || !allowed.length) return false;
    setBusy(true);
    const result = await attempt(() => api('POST', 'teams', { projectId: project.id, lead: { provider: chosen }, goal, mode, workerMode: effectiveWorkerMode,
      agents: allowed, concurrent: Number(concurrent), total: Number(total), messages: Number(messages ?? Math.min(3 * total, 200)), budgetUsd: budget.trim() ? budget.trim() : null }));
    setBusy(false);
    if (!result) return false;
    go('t/' + result.team.id);
  };
  const number = (value, set, max, label) => html`<label class="team-number">${label}
    <input class="input input-sm" type="number" min="1" max=${max} value=${value} onInput=${event => set(Math.max(1, Math.min(max, Math.round(Number(event.target.value) || 1))))} /></label>`;

  return html`<div class="team-setup">
    <div class="field-row top">
      <span class="field-label">Lead</span>
      <div class="agents">
        ${providers.map(provider => {
          const support = can(provider.id);
          const ok = provider.available && support?.ok;
          return html`<button key=${provider.id} class=${'agent-chip' + (chosen === provider.id ? ' on' : '')} disabled=${!ok} aria-pressed=${chosen === provider.id}
              title=${ok ? support.note || provider.note : (support?.reason || provider.reason || 'Not available')} onClick=${() => setLead(provider.id)}>
            <${ProviderMark} id=${provider.id} label=${provider.label} size=${20} /><span>${provider.label}</span>
            ${chosen === provider.id && html`<${Icon} name="check" size=${14} />`}
            ${provider.available && support && !support.ok && html`<span class="muted small">cannot lead</span>`}
          </button>`;
        })}
      </div>
    </div>
    <div class="field-row top">
      <span class="field-label">Workers may use</span>
      <div class="agents">
        ${available.map(provider => html`<button key=${provider.id} class=${'agent-chip' + (allowed.includes(provider.id) ? ' on' : '')} aria-pressed=${allowed.includes(provider.id)} onClick=${() => toggle(provider.id)}>
          <${ProviderMark} id=${provider.id} label=${provider.label} size=${20} /><span>${provider.label}</span>
          ${allowed.includes(provider.id) && html`<${Icon} name="check" size=${14} />`}</button>`)}
      </div>
    </div>
    <div class="field-row team-limits">
      <span class="field-label">Limits</span>
      ${number(concurrent, setConcurrent, 8, 'At a time')}
      ${number(total, setTotal, 24, 'In total')}
      ${number(messages ?? Math.min(3 * total, 200), setMessages, 200, 'Messages to workers')}
      <label class="team-number">Spending cap (USD)
        <input class="input input-sm" type="text" inputmode="decimal" placeholder="none" value=${budget} onInput=${event => setBudget(event.target.value)} aria-label="Spending cap in US dollars, empty for none" /></label>
      <label class="team-number">Workers' mode
        <label class="select"><${Icon} name="shield" size=${14} />
          <select value=${effectiveWorkerMode} onChange=${event => setWorkerMode(event.target.value)} aria-label="Workers' permission mode">
            ${MODES.filter(entry => RANK[entry.id] <= RANK[mode]).map(entry => html`<option value=${entry.id}>${entry.label}</option>`)}
          </select></label></label>
    </div>
    <${Composer} autofocus placeholder=${project ? 'Describe the goal for the team…' : 'Add a project folder first, then describe the goal…'}
      sendLabel="Start team" disabled=${busy || !chosen || !allowed.length} onSend=${start}>
      <${ModeSelect} value=${mode} onChange=${setMode} />
      <span class="muted small">Lead's mode</span>
    <//>
    <p class="hint">The lead works in its own worktree and gets tools to start workers, each in a new worktree from the same commit, and to read and message them. It cannot merge, publish or pick anything: you review each worker and decide. Workers ask you for permission as usual, and count toward usage and spending limits.</p>
    ${leads && !available.some(provider => can(provider.id)?.ok) && html`<p class="hint warn"><${Icon} name="alert" size=${13} /> No agent on this machine can lead a team.</p>`}
    ${project?.git === false && html`<p class="hint warn"><${Icon} name="alert" size=${13} /> A team needs a Git repository with at least one commit.</p>`}
  </div>`;
}

// ---- the team page ----------------------------------------------------------------------------
function WorkerCard({ worker, team, byId }) {
  const session = useStore(s => s.sessions.find(entry => entry.id === worker.sessionId));
  const provider = useStore(s => s.providers.find(entry => entry.id === worker.agent)) || { label: worker.agent };
  const [output, setOutput] = useState(false);
  const [label, kind] = STATE[worker.state] || [worker.state, ''];
  const stoppable = ['waiting_to_start', 'waiting_for_setup', 'working', 'needs_person'].includes(worker.state);
  return html`<article class=${'team-card state-' + worker.state}>
    <header>
      <strong class="team-card-title">${worker.title}</strong>
      <span class=${'chip ' + kind}>${label}</span>
    </header>
    <div class="team-card-meta">
      <span class="team-agent"><${ProviderMark} id=${worker.agent} label=${provider.label} size=${16} /> ${provider.label}</span>
      ${worker.sessionId && html`<span class="stat"><span class="plus">+${worker.additions}</span> <span class="minus">−${worker.deletions}</span> · ${worker.files} ${worker.files === 1 ? 'file' : 'files'}</span>`}
      ${session && html`<${CheckChip} session=${session} onClick=${() => setOutput(true)} />`}
    </div>
    ${worker.after.length > 0 && html`<p class="team-after small"><${Icon} name="branch" size=${12} /> After ${worker.after.map(id => byId.get(id)?.title || id).join(', ')}</p>`}
    ${worker.note && html`<p class="small muted team-note">${worker.note}</p>`}
    ${worker.pending?.length > 0 && html`<p class="team-pending small"><${Icon} name="shield" size=${12} /> Asks you: ${worker.pending[0]}${worker.pending.length > 1 ? ' and ' + (worker.pending.length - 1) + ' more' : ''}</p>`}
    <footer>
      ${worker.sessionId && html`<a class="btn btn-default btn-sm" href=${'#/s/' + worker.sessionId}>${worker.state === 'needs_person' ? 'Answer' : 'Open'}</a>`}
      ${stoppable && html`<${Button} size="sm" icon="stop" onClick=${() => attempt(() => api('POST', 'teams/' + team.id + '/workers/' + worker.id + '/stop', {}))}>Stop<//>`}
      ${session && html`<${PickButton} session=${session} />`}
      ${session && html`<${CandidateActions} session=${session} up />`}
    </footer>
    ${output && session && html`<${CheckOutput} session=${session} onClose=${() => setOutput(false)} />`}
  </article>`;
}

export function TeamView({ id }) {
  const [team, setTeam] = useState(null);
  const [missing, setMissing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  // Refresh when any of the team's sessions changes, and every few seconds while it runs (waiting workers change without one).
  const signature = useStore(s => s.sessions.filter(session => session.teamId === id).map(session => session.id + session.status + session.updatedAt).join());
  const lead = useStore(s => team && s.sessions.find(session => session.id === team.leadId));
  const providers = useStore(s => s.providers);
  const load = () => api('GET', 'teams/' + id).then(data => { setTeam(data); setMissing(false); }, () => setMissing(true));
  useEffect(() => { load(); }, [id, signature]);
  useEffect(() => {
    if (team?.status !== 'running') return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [id, team?.status]);
  if (missing) return html`<main class="page"><${Empty} icon="columns" title="This team no longer exists">Its sessions were deleted. <a href="#/new">Start a new run</a>.<//></main>`;
  if (!team) return html`<main class="page"><p class="muted">Loading the team…</p></main>`;
  const byId = new Map(team.workers.map(worker => [worker.id, worker]));
  const label = agent => providers.find(entry => entry.id === agent)?.label || agent;
  const running = team.status === 'running';
  const stop = async () => { const result = await attempt(() => api('POST', 'teams/' + team.id + '/stop', {}), 'Stopped the team.'); if (result) setTeam(result); };
  const counts = team.workers.reduce((all, worker) => ({ ...all, [worker.state]: (all[worker.state] || 0) + 1 }), {});

  return html`<main class="page team-page">
    <div class="team-inner">
      <header class="page-head">
        <div>
          <h1>${team.title}</h1>
          <p class="muted small">Team · ${team.workers.length} of at most ${team.limits.total} workers · ${team.active} working, at most ${team.limits.concurrent} at a time · workers use ${team.limits.agents.map(label).join(', ')} in ${modeLabel(team.limits.mode)} · ${team.messages || 0} of at most ${team.limits.messages} messages to workers${team.limits.budgetUsd ? ' · $' + team.spentUsd.toFixed(2) + ' of $' + team.limits.budgetUsd.toFixed(2) + ' reported' : ''}</p>
        </div>
        <div class="team-actions">
          <span class=${'chip ' + (running ? 'chip-info' : team.status === 'finished' ? 'chip-ok' : '')}>${running ? 'Running' : team.status === 'finished' ? 'Finished' : 'Stopped'}</span>
          ${running && html`<${Button} kind="danger" icon="stop" onClick=${() => setConfirm(true)}>Stop team<//>`}
        </div>
      </header>
      ${team.note && html`<p class="notice">${team.note}</p>`}
      <section class="team-lead">
        ${lead ? html`<${StatusDot} status=${lead.status} unread=${false} /><${ProviderMark} id=${lead.provider} label=${label(lead.provider)} size=${18} />
          <span><strong>Lead</strong> · ${label(lead.provider)} · ${modeLabel(lead.mode)}</span>
          <a class="btn btn-default btn-sm" href=${'#/s/' + lead.id}>Open the lead</a>` : html`<span class="muted">The lead's session was deleted.</span>`}
        <details class="team-goal"><summary>Goal</summary><p>${team.goal}</p></details>
      </section>
      <p class="muted small">${Object.entries(counts).map(([state, count]) => count + ' ' + (STATE[state]?.[0] || state).toLowerCase()).join(' · ') || 'No workers yet. The lead starts them.'}</p>
      <div class="team-board">
        ${team.workers.map(worker => html`<${WorkerCard} key=${worker.id} worker=${worker} team=${team} byId=${byId} />`)}
      </div>
      <p class="hint">Nothing here was merged, published or picked by an agent. Open a worker to see its diff, commit or merge it, or use Share to hand it off.</p>
    </div>
    ${confirm && html`<${Confirm} title="Stop the team?" body="The lead loses its team tools at once, workers waiting to start are not started, and every agent of the team stops its current turn. Their changes stay in their worktrees." action="Stop team" danger onConfirm=${stop} onClose=${() => setConfirm(false)} />`}
  </main>`;
}
