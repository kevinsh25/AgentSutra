import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, useStore } from '/store.mjs';
import { tokens } from '/ui.mjs';

const money = amount => '$' + (amount || 0).toFixed(2);
const plural = (count, one, many = one + 's') => count + ' ' + (count === 1 ? one : many);

function Period({ label, total }) {
  return html`<div class="usage-tile">
    <span class="dash-tile-label">${label}</span>
    <strong>${total.costUsd ? money(total.costUsd) : '$0.00'}</strong>
    <span class="dash-tile-hint">${plural(total.sessions, 'session')} · ${tokens(total.inputTokens)} in · ${tokens(total.outputTokens)} out</span>
    <span class="dash-tile-hint">${total.noCost ? plural(total.noCost, 'session') + ' reported no cost' : total.sessions ? 'Every session reported its cost' : 'Nothing yet'}</span>
  </div>`;
}

function Breakdown({ title, rows }) {
  return html`<div class="usage-break"><h3>${title}</h3>${rows.length === 0 ? html`<p class="muted small">Nothing in the last 30 days.</p>`
    : html`<ul>${rows.slice(0, 6).map(row => html`<li key=${row.id}><span class="usage-name">${row.name || row.id}</span>
      <span class="muted small">${plural(row.sessions, 'session')}</span><span class="usage-cost">${row.costUsd ? money(row.costUsd) : 'no cost reported'}</span></li>`)}</ul>`}</div>`;
}

// Today, the last 7 and the last 30 days, added up from session metadata (no transcripts are read).
export function UsagePanel() {
  const [usage, setUsage] = useState(null);
  const signature = useStore(s => s.sessions.length + ':' + s.sessions.map(x => x.updatedAt).reduce((a, b) => Math.max(a, b), 0));
  useEffect(() => { api('GET', 'usage?days=30').then(setUsage, () => {}); }, [signature]);
  if (!usage) return null;
  const { periods } = usage;
  return html`<section class="usage" aria-label="Usage">
    <h2 class="dash-h">Usage</h2>
    <div class="usage-tiles"><${Period} label="Today" total=${periods.today} /><${Period} label="Last 7 days" total=${periods.week} /><${Period} label="Last 30 days" total=${periods.month} /></div>
    <p class="hint">Cost is what the agents report. Many agents and services report none, so these totals can be lower than what you are billed. A session counts on the day it was created.</p>
    <details class="usage-more"><summary>By agent and project, last 30 days</summary>
      <div class="usage-breaks"><${Breakdown} title="Agents" rows=${usage.agents} /><${Breakdown} title="Projects" rows=${usage.projects} /></div></details>
  </section>`;
}
