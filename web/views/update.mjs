import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, getState, set, useStore } from '/store.mjs';
import { Button, Confirm, Icon } from '/ui.mjs';

// In the Changes panel: how far the session's branch is behind its base branch, the Update button, the conflicts a merge stopped on,
// and "Revert this merge" after the app merged the session. The logic is in core/update.mjs. A paired device is only told that an
// update is waiting. Names that come from Git are shown as text.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/update.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/update.css' }));

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const WAIT = 'Wait for the agent to finish, or stop it first.';

export function UpdatePanel({ session, data, onChange }) {
  const device = useStore(s => s.remote?.device);
  const turn = useStore(s => s.turns[session.id] || 0);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState('');
  const [reverting, setReverting] = useState(false);
  const tree = session.worktree;
  const live = tree && !tree.removed && !session.closed;
  const working = session.status === 'running' || session.status === 'waiting';
  const load = () => api('GET', 'sessions/' + session.id + '/update').then(setStatus, () => setStatus(null));
  useEffect(() => { if (live && !device) load(); }, [session.id, turn, session.update?.status, session.update?.asked, session.worktree?.base, session.worktree?.merged, session.worktree?.reverted, session.status, data]);
  if (!live) return null;

  if (device) {   // reading only: the buttons stay on the computer
    const waiting = data?.worktree?.update;
    if (!waiting || (!waiting.behind && !waiting.state)) return null;
    return html`<div class="update-panel" role="status"><p class="small">${waiting.state === 'conflicted' ? 'An update from ' + waiting.baseBranch + ' has stopped on conflicts.'
      : plural(waiting.behind, 'commit') + ' behind ' + waiting.baseBranch + '.'} Update it at the computer.</p></div>`;
  }
  if (!status) return null;

  const run = async (name, path, success) => {
    setBusy(name);
    const result = await attempt(() => api('POST', 'sessions/' + session.id + path, {}), success);
    setBusy('');
    if (result && result !== true) setStatus(result); else await load();
    // The files changed: the Changes panel and the counts under each message read them again, as after a turn.
    const turns = getState().turns;
    set({ turns: { ...turns, [session.id]: (turns[session.id] || 0) + 1 } });
    onChange?.();
  };
  const base = status.baseBranch || tree.baseBranch || 'the base branch';
  const names = list => list.map(name => html`<li key=${name} class="mono">${name}</li>`);

  return html`<div class="update-panel">
    ${status.state === 'conflicted' ? html`<div class="update-conflict" role="alert">
        <p class="small"><strong>Updating from ${base} stopped on conflicts.</strong> The files below are left as Git wrote them, with conflict markers.</p>
        <ul class="update-files small">${names(status.files)}${status.moreFiles > 0 && html`<li>and ${status.moreFiles} more</li>`}</ul>
        <p class="muted small">A file leaves this list when its markers are gone and it is marked resolved with <code>git add</code>.</p>
        ${status.markers.length > 0 && html`<p class="muted small">Conflict markers are still in ${plural(status.markers.length, 'file')}.</p>`}
        
        ${working && html`<p class="muted small">${WAIT}</p>`}
        <div class="row wrap">
          ${status.ready && html`<${Button} size="sm" kind="primary" icon="check" busy=${busy === 'finish'} disabled=${working} onClick=${() => run('finish', '/update/finish', 'Update finished.')}>Finish update<//>`}
          <${Button} size="sm" kind="primary" icon="send" busy=${busy === 'ask'} disabled=${working || status.ready} title=${working ? WAIT : ''} onClick=${() => run('ask', '/update/ask')}>Ask the agent to resolve<//>
          <${Button} size="sm" kind="ghost-danger" busy=${busy === 'abort'} disabled=${working} title=${working ? WAIT : 'Go back to how the branch was before the update'} onClick=${() => run('abort', '/update/abort', 'Update aborted.')}>Abort update<//>
        </div></div>`
      : status.behind > 0 && html`<div class="update-behind row wrap">
        <${Icon} name="branch" size=${14} /><span class="small"><strong>${plural(status.behind, 'commit')}</strong> behind ${base}.</span>
        <${Button} size="sm" busy=${busy === 'start'} disabled=${working} title=${working ? WAIT : 'Merge ' + base + ' into ' + tree.branch + '. Commit your changes first.'} onClick=${() => run('start', '/update')}>Update from ${base}<//></div>`}
    ${status.revert?.available && html`<div class="update-revert row wrap"><span class="small muted">Merged into ${base} as ${status.revert.commit}.</span>
      <${Button} size="sm" kind="ghost-danger" onClick=${() => setReverting(true)}>Revert this merge<//></div>`}
    ${reverting && html`<${Confirm} title="Revert this merge?" danger action="Revert this merge"
      body=${'This adds a revert commit on ' + base + ' in the project folder that undoes what this session merged. Nothing is deleted from history, and the project folder must have no uncommitted changes. To merge this branch again later, revert the revert first.'}
      onConfirm=${() => run('revert', '/revert', 'Merge reverted.')} onClose=${() => setReverting(false)} />`}
  </div>`;
}
