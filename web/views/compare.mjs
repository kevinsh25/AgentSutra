import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, go, useStore } from '/store.mjs';
import { Composer, Transcript } from '/transcript.mjs';
import { Button, Empty, Icon, ProviderMark, StatusDot, tokens } from '/ui.mjs';
import { CandidateActions, CheckChip, CheckOutput, ParentLine, PickButton } from '/views/candidate.mjs';
import { sendMessage, useSessionItems } from '/views/session.mjs';

function Column({ session }) {
  const items = useSessionItems(session.id);
  const providers = useStore(s => s.providers);
  const turn = useStore(s => s.turns[session.id] || 0);
  const provider = providers.find(entry => entry.id === session.provider) || { label: session.provider };
  const [stats, setStats] = useState(null);
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState(false);
  useEffect(() => { api('GET', 'sessions/' + session.id + '/diff').then(setStats, () => {}); }, [session.id, turn, session.worktree?.merged]);
  const tree = session.worktree;
  const working = session.status === 'running' || session.status === 'waiting';
  const merge = async () => {
    setBusy(true);
    await attempt(() => api('POST', 'sessions/' + session.id + '/git', { action: 'merge' }), 'Merged ' + provider.label + '\'s work into ' + (tree.baseBranch || 'the project') + '.');
    setBusy(false);
  };
  return html`<section class="column">
    <header>
      <div class="column-title"><${StatusDot} status=${session.status} unread=${false} />
        <${ProviderMark} id=${session.provider} label=${provider.label} size=${20} /><strong>${provider.label}</strong>
        ${session.activeModel && html`<span class="muted mono small">${session.activeModel}</span>`}</div>
      <div class="column-meta">
        ${stats?.git && html`<span class="stat"><span class="plus">+${stats.additions}</span> <span class="minus">−${stats.deletions}</span> · ${stats.files.length} ${stats.files.length === 1 ? 'file' : 'files'}</span>`}
        ${session.usage?.outputTokens > 0 && html`<span class="muted small">${tokens(session.usage.outputTokens)} out${session.usage.costUsd ? ' · $' + session.usage.costUsd.toFixed(3) : ''}</span>`}
        ${tree?.merged && html`<span class="chip chip-ok">merged</span>`}
      </div>
      <div class="column-check"><${CheckChip} session=${session} onClick=${() => setOutput(true)} /><${PickButton} session=${session} /></div>
      ${session.parentId && html`<div><${ParentLine} session=${session} /></div>`}
    </header>
    <${Transcript} items=${items} session=${session} compact />
    <footer>
      <a class="btn btn-default btn-sm" href=${'#/s/' + session.id}>Open</a>
      ${tree && !tree.removed && html`<${Button} size="sm" kind="primary" icon="branch" busy=${busy} disabled=${working || tree.merged || !stats?.files?.length} onClick=${merge}>Merge this one<//>`}
      ${working && html`<${Button} size="sm" icon="stop" onClick=${() => attempt(() => api('POST', 'sessions/' + session.id + '/interrupt', {}))}>Stop<//>`}
      <${CandidateActions} session=${session} up />
    </footer>
    ${output && html`<${CheckOutput} session=${session} onClose=${() => setOutput(false)} />`}
  </section>`;
}

export function CompareView({ id }) {
  // A team's group is not a comparison: it has its own page (a paired device has no team page, so it goes home).
  const device = useStore(s => s.remote?.device);
  const team = id.startsWith('t_');
  useEffect(() => { if (team) go(device ? 'home' : 't/' + id); }, [team, id]);
  if (team) return null;
  const sessions = useStore(s => s.sessions).filter(session => session.groupId === id).sort((a, b) => a.createdAt - b.createdAt);
  if (!sessions.length) return html`<main class="page"><${Empty} icon="columns" title="Nothing to compare">These sessions were deleted. <a href="#/new">Start a new run</a>.<//></main>`;
  const open = sessions.filter(session => !session.closed);
  const broadcast = async text => {
    const results = await Promise.all(open.map(session => sendMessage(session.id, text)));
    return results.some(Boolean);
  };
  return html`<main class="compare">
    <header class="compare-head">
      <div><h1>${sessions[0].title}</h1>
        <p class="muted">${sessions.length} agents on the same task, each in its own worktree. Pick the one you prefer, then merge it. A pick on its own changes nothing.</p></div>
    </header>
    <div class="columns" style=${{ '--count': sessions.length }}>
      ${sessions.map(session => html`<${Column} key=${session.id} session=${session} />`)}
    </div>
    <div class="composer-dock">
      <${Composer} placeholder=${'Send a follow-up to all ' + open.length + ' agents…'} disabled=${!open.length} onSend=${broadcast} sendLabel="Send to all">
        <span class="muted small"><${Icon} name="columns" size=${13} /> Goes to every agent in this run</span>
      <//>
    </div>
  </main>`;
}
