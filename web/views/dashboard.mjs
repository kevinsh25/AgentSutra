import { html, useCallback, useEffect, useMemo, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, toast, useStore } from '/store.mjs';
import { ActionsSettings } from '/views/actions.mjs';
import { CheckChip, CheckSettings, PickedChip, SetupSettings, commandLine } from '/views/candidate.mjs';
import { SandboxSettings } from '/views/sandbox.mjs';
import { UsagePanel } from '/views/usage.mjs';
import { Button, Confirm, Empty, Icon, ProviderMark, StatusDot, ago } from '/ui.mjs';

const BUCKETS = [
  { id: 'working', label: 'Working', empty: 'Nothing is running.' },
  { id: 'needs-you', label: 'Needs you', empty: 'Nothing is waiting for approval.' },
  { id: 'review', label: 'Ready to review', empty: 'No unsaved work to look at.' },
  { id: 'failed', label: 'Failed', empty: 'No session stopped on an error.' },
  { id: 'done', label: 'Done', empty: 'Nothing finished yet.' }
];
// A comparison run sits in its most urgent column, so it reads as one unit.
const URGENCY = ['needs-you', 'working', 'review', 'failed', 'done'];
const COLUMN_LIMIT = 8;

export function formatBytes(count) {
  if (count === null || count === undefined) return '…';
  if (count < 1024) return count + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = count / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return (value >= 100 || unit === 0 && value >= 10 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[unit];
}
const plural = (count, one, many = one + 's') => count + ' ' + (count === 1 ? one : many);
const since = ts => { const text = ago(ts); return text === 'now' ? 'just now' : /^\d+[mhd]$/.test(text) ? text + ' ago' : text; };

let lastData = null;   // shown again at once when you come back to the page

// Keeps /api/dashboard fresh: on load, when a turn ends, when a session changes
// state, when sizes are still being measured, and every 30 seconds while visible.
function useDashboard() {
  const [data, setData] = useState(lastData);
  const [error, setError] = useState('');
  const state = useRef({ busy: false, again: null, alive: true });
  const turns = useStore(s => Object.values(s.turns).reduce((sum, count) => sum + count, 0));
  const signature = useStore(s => s.sessions.map(x => [x.id, x.status, x.archived ? 'a' : '', x.worktree?.merged ? 'm' : '', x.worktree?.removed ? 'r' : ''].join(':')).join(','));

  const load = useCallback(async fresh => {
    const run = state.current;
    if (run.busy) { run.again = run.again || !!fresh; return; }
    run.busy = true;
    try {
      const next = await api('GET', 'dashboard' + (fresh ? '?fresh=1' : ''));
      if (!run.alive) return;
      lastData = next;
      setData(next); setError('');
    } catch (problem) {
      if (run.alive) setError(problem.message);
    } finally {
      run.busy = false;
      if (run.again !== null && run.alive) { const again = run.again; run.again = null; load(again); }
    }
  }, []);

  useEffect(() => { state.current.alive = true; return () => { state.current.alive = false; }; }, []);
  useEffect(() => { load(false); }, []);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const timer = setTimeout(() => load(false), 400);   // several events often arrive together
    return () => clearTimeout(timer);
  }, [turns, signature]);
  useEffect(() => {
    const tick = () => { if (!document.hidden) load(false); };
    const timer = setInterval(tick, 30000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, []);
  const measuring = data?.totals?.pending > 0;
  useEffect(() => {
    if (!measuring) return;
    const timer = setTimeout(() => load(false), 2000);   // sizes of big folders arrive on a later request
    return () => clearTimeout(timer);
  }, [data, measuring]);
  return { data, error, reload: load };
}

function jump(id) {
  const target = document.getElementById(id);
  target?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  target?.focus?.({ preventScroll: true });
}

// What the board shows: the live sessions from the store (so a status change
// moves a card at once), with git details from the last dashboard response.
function buildCards(sessions, data) {
  const known = new Map();
  for (const list of Object.values(data?.buckets || {})) for (const card of list) known.set(card.id, card);
  return sessions.filter(session => !session.archived).map(session => {
    const old = known.get(session.id);
    const bucket = session.status === 'running' ? 'working' : session.status === 'waiting' ? 'needs-you'
      : old && old.bucket !== 'working' && old.bucket !== 'needs-you' ? old.bucket : session.status === 'error' ? 'failed' : 'done';
    return { id: session.id, title: session.title, projectId: session.projectId, provider: session.provider, status: session.status,
      groupId: session.groupId || null, updatedAt: session.updatedAt, bucket, worktree: old?.worktree || null, pending: old?.pending || null, check: session.check || null, picked: !!session.picked,
      error: session.lastError || '' };
  });
}

function arrange(cards) {
  const columns = Object.fromEntries(BUCKETS.map(bucket => [bucket.id, []]));
  const groups = new Map();
  for (const card of cards.sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!card.groupId) { columns[card.bucket].push({ card }); continue; }
    if (!groups.has(card.groupId)) groups.set(card.groupId, []);
    groups.get(card.groupId).push(card);
  }
  for (const [groupId, members] of groups) {
    members.sort((a, b) => a.updatedAt - b.updatedAt);
    const bucket = URGENCY.find(id => members.some(member => member.bucket === id));
    const newest = Math.max(...members.map(member => member.updatedAt));
    const placed = columns[bucket];
    placed.push({ group: groupId, members, bucket, updatedAt: newest });
  }
  for (const list of Object.values(columns)) list.sort((a, b) => (b.card?.updatedAt ?? b.updatedAt) - (a.card?.updatedAt ?? a.updatedAt));
  return columns;
}

function changeSummary(worktree) {
  if (!worktree) return '';
  const parts = [];
  if (worktree.dirty) parts.push(plural(worktree.dirty, 'file') + ' changed');
  if (worktree.ahead) parts.push(plural(worktree.ahead, 'commit'));
  return parts.join(', ');
}

function DiffStat({ worktree }) {
  if (!worktree || !(worktree.additions || worktree.deletions)) return null;
  return html`<span class="dash-stat"><span class="add">+${worktree.additions}</span> <span class="del">−${worktree.deletions}</span></span>`;
}

function Card({ card, projects, providers }) {
  const project = projects.get(card.projectId);
  const label = providers.get(card.provider)?.label;
  const summary = changeSummary(card.worktree);
  return html`<a class=${'dash-card dash-' + card.bucket} href=${'#/s/' + card.id}>
    <span class="dash-card-title">${card.title}</span>
    ${card.bucket === 'needs-you' && html`<span class="dash-ask"><${Icon} name="shield" size=${12} /> ${card.pending?.title || 'Waiting for your approval'}</span>`}
    ${card.bucket === 'failed' && card.error && html`<span class="dash-err">${card.error}</span>`}
    <span class="dash-card-meta">
      <${ProviderMark} id=${card.provider} label=${label} size=${16} />
      <span class="dash-trunc">${project?.name || 'Unknown project'}</span>
      <span class="dash-time">${since(card.updatedAt)}</span>
    </span>
    ${card.bucket === 'review' && html`<span class="dash-card-chips"><${CheckChip} session=${card} /><${PickedChip} session=${card} /></span>`}
    ${(summary || card.worktree?.merged) && html`<span class="dash-card-meta">
      ${card.worktree.merged && html`<span class="chip chip-ok">merged</span>`}
      ${summary && html`<span class="muted small dash-trunc">${summary}</span>`}<${DiffStat} worktree=${card.worktree} />
    </span>`}
  </a>`;
}

function GroupCard({ entry, projects, providers }) {
  const first = entry.members[0];
  const project = projects.get(first.projectId);
  const bucketLabel = id => BUCKETS.find(bucket => bucket.id === id).label;
  const team = entry.group.startsWith('t_');   // a team is not a comparison: it has its own page
  return html`<a class=${'dash-card dash-group dash-' + entry.bucket} href=${(team ? '#/t/' : '#/g/') + entry.group}>
    <span class="dash-card-title"><${Icon} name=${team ? 'branch' : 'columns'} size=${14} /> ${first.title}</span>
    <span class="dash-card-meta"><span class="muted small">${team ? 'Team of ' + plural(entry.members.length, 'session') : 'Comparison of ' + plural(entry.members.length, 'agent')}</span></span>
    <span class="dash-members">${entry.members.map(member => html`<span class=${'dash-member' + (member.bucket === 'review' ? ' dash-member-wide' : '')} key=${member.id} title=${(providers.get(member.provider)?.label || member.provider) + ': ' + bucketLabel(member.bucket)}>
      <${ProviderMark} id=${member.provider} label=${providers.get(member.provider)?.label} size=${16} /><${StatusDot} status=${member.status} />
      <span class="small muted">${bucketLabel(member.bucket)}</span>
      ${member.bucket === 'review' && html`<${CheckChip} session=${member} /><${PickedChip} session=${member} />`}</span>`)}</span>
    <span class="dash-card-meta"><span class="dash-trunc">${project?.name || 'Unknown project'}</span><span class="dash-time">${since(entry.updatedAt)}</span></span>
  </a>`;
}

function Column({ bucket, entries, projects, providers, flash }) {
  const [all, setAll] = useState(false);
  const shown = all ? entries : entries.slice(0, COLUMN_LIMIT);
  const total = entries.reduce((sum, entry) => sum + (entry.members?.length || 1), 0);
  return html`<section id=${'dash-col-' + bucket.id} tabindex="-1" class=${'dash-col' + (flash ? ' flash' : '')} aria-label=${bucket.label}>
    <h3>${bucket.label} <span class="count">${total}</span></h3>
    ${!entries.length && html`<p class="muted small dash-none">${bucket.empty}</p>`}
    ${shown.map(entry => entry.group ? html`<${GroupCard} key=${entry.group} entry=${entry} projects=${projects} providers=${providers} />`
      : html`<${Card} key=${entry.card.id} card=${entry.card} projects=${projects} providers=${providers} />`)}
    ${entries.length > COLUMN_LIMIT && html`<button class="btn btn-sm" onClick=${() => setAll(!all)}>${all ? 'Show fewer' : 'Show all ' + entries.length}</button>`}
  </section>`;
}

function Tile({ label, value, hint, kind, onClick }) {
  return html`<button class=${'dash-tile' + (kind ? ' dash-tile-' + kind : '')} onClick=${onClick}>
    <span class="dash-tile-label">${label}</span><strong>${value}</strong><span class="dash-tile-hint">${hint}</span></button>`;
}

function Sorter({ label, name, sort, onSort }) {
  const active = sort.key === name;
  return html`<th aria-sort=${active ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'} class=${'num-' + name}>
    <button class="dash-sort" onClick=${() => onSort(name)}>${label}<span aria-hidden="true">${active ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''}</span></button></th>`;
}

function discardCopy(row) {
  const where = 'the folder ' + row.path + ' (' + formatBytes(row.bytes) + ')';
  const lost = [];
  if (row.dirty) lost.push(plural(row.dirty, 'uncommitted file'));
  if (!row.merged && row.ahead) lost.push(plural(row.ahead, 'commit'));
  const base = row.baseBranch ? ' into ' + row.baseBranch : '';
  if (row.merged) {
    return 'This deletes ' + where + '. The branch ' + row.branch + ' is already merged' + base + ' and is kept.' +
      (row.dirty ? ' ' + plural(row.dirty, 'file') + ' changed since the merge will be lost.' : '') + ' The session stays in the list, closed.';
  }
  return 'This deletes ' + where + ' and the branch ' + row.branch + '. The branch is not merged' + base + ', so ' +
    (lost.length ? lost.join(' and ') + ' will be lost for good' : 'nothing in it is saved elsewhere') + '. The session stays in the list, closed.';
}

function WorktreeTable({ rows, sort, onSort, onDiscard }) {
  return html`<div class="dash-table-wrap"><table class="dash-table">
    <thead><tr><th>Session</th><th>Project</th><th>Branch</th><th>Changes</th>
      <${Sorter} label="Size" name="size" sort=${sort} onSort=${onSort} /><${Sorter} label="Last activity" name="age" sort=${sort} onSort=${onSort} /><th><span class="sr-only">Actions</span></th></tr></thead>
    <tbody>${rows.map(row => html`<tr key=${row.sessionId}>
      <td data-label="Session" class="dash-cell-title"><div class="dash-title"><${ProviderMark} id=${row.provider} label=${row.provider} size=${16} /><a href=${'#/s/' + row.sessionId}>${row.title}</a></div></td>
      <td data-label="Project" class="dash-trunc">${row.project || '—'}</td>
      <td data-label="Branch"><code class="dash-branch" title=${row.path}>${row.branch}</code>${row.merged && html` <span class="chip chip-ok">merged</span>`}</td>
      <td data-label="Changes" class="small">${row.missing ? html`<span class="muted">folder missing</span>` : changeSummary(row) || html`<span class="muted">none</span>`}</td>
      <td data-label="Size" class="num">${row.bytes === null ? html`<span class="muted"><span class="spinner" /> measuring</span>` : formatBytes(row.bytes)}</td>
      <td data-label="Last activity" class="muted">${since(row.updatedAt)}</td>
      <td class="dash-actions-cell"><div class="dash-actions"><a class="btn btn-sm" href=${'#/s/' + row.sessionId}>Open</a>
        <${Button} size="sm" kind="ghost-danger" icon="trash" disabled=${!row.canDiscard} title=${row.canDiscard ? 'Delete this worktree' : 'Stop the session before discarding its worktree'}
          onClick=${() => onDiscard(row)}>Discard<//></div></td>
    </tr>`)}</tbody></table></div>`;
}

export function DashboardView() {
  const { data, error, reload } = useDashboard();
  const sessions = useStore(s => s.sessions);
  const providerList = useStore(s => s.providers);
  const projectList = useStore(s => s.projects);
  const dataDir = useStore(s => s.dataDir);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState({ key: 'size', dir: 'desc' });
  const [confirm, setConfirm] = useState(null);
  const [flash, setFlash] = useState('');
  const [checking, setChecking] = useState(null);
  const [boxing, setBoxing] = useState(null);
  const [settingUp, setSettingUp] = useState(null);
  const [actioning, setActioning] = useState(null);
  const [, tick] = useState(0);
  useEffect(() => { const timer = setInterval(() => tick(n => n + 1), 60000); return () => clearInterval(timer); }, []);

  const projects = useMemo(() => new Map(projectList.map(project => [project.id, project])), [projectList]);
  const providers = useMemo(() => new Map(providerList.map(provider => [provider.id, provider])), [providerList]);
  const active = filter && projects.has(filter) ? filter : '';
  const cards = useMemo(() => buildCards(sessions, data).filter(card => !active || card.projectId === active), [sessions, data, active]);
  const columns = useMemo(() => arrange([...cards]), [cards]);
  const counts = Object.fromEntries(BUCKETS.map(bucket => [bucket.id, cards.filter(card => card.bucket === bucket.id).length]));
  const live = new Map(sessions.map(session => [session.id, session]));

  const rows = useMemo(() => {
    const list = (data?.worktrees || []).filter(row => !active || row.projectId === active)
      .map(row => ({ ...row, canDiscard: row.canDiscard && !['running', 'waiting'].includes(live.get(row.sessionId)?.status) }));
    const direction = sort.dir === 'desc' ? -1 : 1;
    const key = sort.key === 'size' ? row => row.bytes : row => row.updatedAt;
    // Folders still being measured sort last whichever way round it is.
    return list.sort((a, b) => (key(a) === null) - (key(b) === null) || ((key(a) ?? 0) - (key(b) ?? 0)) * direction);
  }, [data, active, sort, sessions]);
  const orphans = (data?.orphans || []).filter(row => !active || row.projectId === active);
  const merged = rows.filter(row => row.merged && row.canDiscard && !row.dirty && !row.ahead);
  const changedAfter = rows.filter(row => row.merged && row.canDiscard && (row.dirty || row.ahead)).length;   // the server leaves these alone
  const scope = active ? { projectId: active } : {};   // the buttons count only what the filter shows, so only that is cleaned
  const sum = list => list.reduce((total, row) => total + (row.bytes || 0), 0);
  const unknown = [...rows, ...orphans].some(row => row.bytes === null);
  const total = sum(rows) + sum(orphans);

  const onSort = key => setSort(current => current.key === key ? { key, dir: current.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: 'desc' });
  const go = id => { setFlash(id); jump(id.startsWith('dash-') ? id : 'dash-col-' + id); setTimeout(() => setFlash(''), 1400); };

  async function clean(body) {
    const result = await attempt(() => api('POST', 'dashboard/cleanup', body));
    if (result && result !== true) {
      const removed = result.removed.length + result.orphans.length;
      const skipped = result.skipped.length;
      const kept = result.skipped.filter(entry => entry.title).length;   // merged worktrees with later work
      toast('Removed ' + plural(removed, result.orphans.length ? 'folder' : 'worktree') + ', freed ' + formatBytes(result.freedBytes) + '.' +
        (skipped ? ' ' + plural(skipped, 'item') + ' skipped' + (kept === skipped ? ' because ' + (kept === 1 ? 'it has' : 'they have') + ' changes made after the merge, so ' + (kept === 1 ? 'it is' : 'they are') + ' still under Ready to review.' : ': ' + result.skipped[0].reason) : ''), skipped ? 'info' : 'ok');
    }
    await reload(true);
  }
  const ask = (title, body, action, run) => setConfirm({ title, body, action, run });

  if (!data && !error) return html`<main class="page"><div class="page-inner dash"><p class="muted dash-loading"><span class="spinner" /> Loading the dashboard…</p></div></main>`;
  const nothing = !sessions.length && !data?.worktrees.length && !data?.orphans.length;

  const head = html`<header class="page-head">
    <div><h1>Dashboard</h1><p class="lede">What your agents are doing, what is waiting for you, and which worktrees are using disk space.</p></div>
    <div class="row wrap dash-tools">
      ${projectList.length > 1 && html`<label class="select" title="Show one project"><${Icon} name="folder" size=${14} />
        <select value=${active} onChange=${event => setFilter(event.target.value)} aria-label="Project">
          <option value="">All projects</option>${projectList.map(project => html`<option value=${project.id}>${project.name}</option>`)}</select></label>`}
      <${Button} icon="refresh" onClick=${() => reload(true)} title="Check the disk again">Refresh<//>
      <a class="btn btn-primary" href="#/new"><${Icon} name="plus" /> New session</a>
    </div></header>`;

  if (nothing) return html`<main class="page"><div class="page-inner dash">${head}
    ${error && html`<div class="notice notice-error" role="alert">${error}</div>`}
    <${Empty} icon="grid" title="Nothing to show yet">
      This page lists the sessions that are working, the ones waiting for your approval, work ready to review, and how much disk space session worktrees use. Start a session and it will appear here.
      <p><a class="btn btn-primary" href="#/new"><${Icon} name="plus" /> New session</a></p><//></div></main>`;

  const waiting = columns['needs-you'].flatMap(entry => entry.card ? [entry.card] : entry.members.filter(member => member.bucket === 'needs-you'));
  return html`<main class="page"><div class="page-inner dash">
    ${head}
    ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /> <span>Could not refresh: ${error} <button class="btn btn-sm" onClick=${() => reload(true)}>Try again</button></span></div>`}

    ${waiting.length > 0 && html`<section id="dash-needs" tabindex="-1" class=${'dash-attention' + (flash === 'dash-needs' ? ' flash' : '')} aria-label="Needs you">
      <h2><${Icon} name="shield" size=${15} /> ${waiting.length === 1 ? '1 session needs' : waiting.length + ' sessions need'} your approval</h2>
      <ul>${waiting.map(card => html`<li key=${card.id}>
        <${ProviderMark} id=${card.provider} label=${providers.get(card.provider)?.label} size=${20} />
        <div class="grow"><strong class="dash-trunc">${card.title}</strong>
          <div class="small muted dash-trunc">${providers.get(card.provider)?.label || card.provider} · ${projects.get(card.projectId)?.name || 'Unknown project'} · ${since(card.updatedAt)}</div>
          <div class="dash-ask">${card.pending?.title || 'Waiting for your approval'}</div></div>
        <a class="btn btn-primary btn-sm" href=${'#/s/' + card.id}>Review</a></li>`)}</ul></section>`}

    <div class="dash-tiles">
      <${Tile} label="Working" value=${counts.working} hint=${counts.working === 1 ? 'session running' : 'sessions running'} onClick=${() => go('working')} />
      <${Tile} label="Needs you" kind=${counts['needs-you'] ? 'warn' : ''} value=${counts['needs-you']} hint="waiting for approval" onClick=${() => go(waiting.length ? 'dash-needs' : 'needs-you')} />
      <${Tile} label="Ready to review" value=${counts.review} hint="unsaved changes" onClick=${() => go('review')} />
      <${Tile} label="Worktree disk use" value=${(unknown && !total ? '…' : (unknown ? '≥ ' : '') + formatBytes(total))}
        hint=${plural(rows.length, 'worktree') + (orphans.length ? ' + ' + plural(orphans.length, 'leftover folder') : '')} onClick=${() => go('dash-worktrees')} />
    </div>

    <${UsagePanel} />

    <h2 class="dash-h">Sessions</h2>
    <div class="dash-board">${BUCKETS.map(bucket => html`<${Column} key=${bucket.id} bucket=${bucket} entries=${columns[bucket.id]} projects=${projects} providers=${providers} flash=${flash === bucket.id} />`)}</div>

    <section id="dash-worktrees" tabindex="-1" class=${'dash-worktrees' + (flash === 'dash-worktrees' ? ' flash' : '')}>
      <div class="dash-bar"><h2 class="dash-h">Worktrees</h2>
        <div class="row wrap">
          ${merged.length > 0 && html`<${Button} size="sm" icon="trash" onClick=${() => ask('Remove ' + plural(merged.length, 'merged worktree') + '?',
            'This deletes ' + plural(merged.length, 'folder') + ' and frees ' + (merged.some(row => row.bytes === null) ? 'some space' : formatBytes(sum(merged))) +
              '. The branches are already merged and are kept.' +
              (changedAfter ? ' ' + plural(changedAfter, 'merged worktree') + ' with changes made after the merge will be skipped. Discard ' + (changedAfter === 1 ? 'it' : 'them') + ' one by one if you do not need that work.' : '') +
              ' Sessions that are running or waiting are skipped.',
            'Remove ' + merged.length, () => clean({ target: 'merged', ...scope }))}>Remove ${plural(merged.length, 'merged worktree')} (${merged.some(row => row.bytes === null) ? '…' : formatBytes(sum(merged))})<//>`}
          ${orphans.length > 0 && html`<${Button} size="sm" icon="trash" onClick=${() => ask('Delete ' + plural(orphans.length, 'leftover folder') + '?',
            'No session uses ' + (orphans.length === 1 ? 'this folder' : 'these folders') + ' any more. They are deleted for good from ' + dataDir + '/worktrees, freeing ' +
              (orphans.some(row => row.bytes === null) ? 'some space' : formatBytes(sum(orphans))) + '.',
            'Delete ' + orphans.length, () => clean({ target: 'orphans', ...scope }))}>Delete ${plural(orphans.length, 'leftover folder')} (${orphans.some(row => row.bytes === null) ? '…' : formatBytes(sum(orphans))})<//>`}
        </div></div>
      ${rows.length ? html`<${WorktreeTable} rows=${rows} sort=${sort} onSort=${onSort} onDiscard=${row => ask('Discard the worktree for “' + row.title + '”?', discardCopy(row), 'Discard worktree', () => clean({ target: 'sessions', ids: [row.sessionId] }))} />`
        : html`<p class="muted">No session has its own worktree${active ? ' in this project' : ''}. Sessions started with “Isolate in a worktree” appear here.</p>`}
      ${orphans.length > 0 && html`<div class="dash-orphans"><h3>Leftover folders</h3>
        <p class="muted small">These folders are in the worktrees folder but no session refers to them, usually because a session was deleted while its folder was in use.</p>
        <ul>${orphans.map(row => html`<li key=${row.path}><code class="dash-trunc" title=${row.path}>${row.projectId}/${row.name}</code><span class="muted">${row.bytes === null ? 'measuring' : formatBytes(row.bytes)}</span></li>`)}</ul></div>`}
    </section>

    ${data?.projects?.length > 0 && html`<section class="dash-projects"><h2 class="dash-h">Projects</h2>
      <div class="dash-plist">${data.projects.map(project => html`<div key=${project.id} class="dash-project">
        <strong class="dash-trunc" title=${project.path}>${project.name}</strong>
        <span class="small muted">${project.missing ? 'folder missing' : !project.git ? 'not a Git repository' : html`<code>${project.branch || 'no commits yet'}</code> · ${project.dirty ? plural(project.dirty, 'uncommitted change') : 'clean'}`}</span>
        <span class="small muted">${plural(Object.values(project.sessions).reduce((a, b) => a + b, 0), 'session')}</span>
        <span class="dash-check small">${projects.get(project.id)?.check ? html`<code class="muted" title=${commandLine(projects.get(project.id).check)}>${commandLine(projects.get(project.id).check)}</code>` : html`<span class="muted">No check</span>`}
          <button class="btn btn-sm" onClick=${() => setChecking(project.id)}>${projects.get(project.id)?.check ? 'Edit check…' : 'Set a check…'}</button>
          <button class="btn btn-sm" onClick=${() => setBoxing(project.id)} title="Run this project's commands in a container">${projects.get(project.id)?.sandbox ? 'Sandbox: ' + projects.get(project.id).sandbox.image + '…' : 'Sandbox…'}</button></span>
        <span class="dash-check small">${projects.get(project.id)?.setup ? html`<code class="muted" title=${commandLine(projects.get(project.id).setup)}>${commandLine(projects.get(project.id).setup)}</code>` : html`<span class="muted">No setup command</span>`}
          <button class="btn btn-sm" onClick=${() => setSettingUp(project.id)}>${projects.get(project.id)?.setup ? 'Edit setup…' : 'Add setup…'}</button></span>
        <span class="dash-check small">${projects.get(project.id)?.actions?.length ? html`<span class="muted">${plural(projects.get(project.id).actions.length, 'action')}</span>` : html`<span class="muted">No actions</span>`}
          <button class="btn btn-sm" onClick=${() => setActioning(project.id)} title="Programs you run in a session's folder with one click, such as Test or Dev server">${projects.get(project.id)?.actions?.length ? 'Actions…' : 'Add actions…'}</button></span></div>`)}</div></section>`}
    ${boxing && projects.get(boxing) && html`<${SandboxSettings} project=${projects.get(boxing)} onClose=${() => setBoxing(null)} />`}
    ${actioning && projects.get(actioning) && html`<${ActionsSettings} project=${projects.get(actioning)} onClose=${() => setActioning(null)} />`}    ${checking && projects.get(checking) && html`<${CheckSettings} project=${projects.get(checking)} onClose=${() => setChecking(null)} />`}
    ${settingUp && projects.get(settingUp) && html`<${SetupSettings} project=${projects.get(settingUp)} onClose=${() => setSettingUp(null)} />`}
    ${confirm && html`<${Confirm} title=${confirm.title} body=${confirm.body} action=${confirm.action} danger onConfirm=${confirm.run} onClose=${() => setConfirm(null)} />`}
  </div></main>`;
}
