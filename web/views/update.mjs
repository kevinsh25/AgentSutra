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

  const run = async (name, path, success, body = {}) => {
    setBusy(name);
    const result = await attempt(() => api('POST', 'sessions/' + session.id + path, body), success);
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
        <ul class="update-files small">${status.files.length === 0 ? html`<li>No file is left to resolve.</li>` : names(status.files.filter(name => !status.manual.some(entry => entry.name === name)))}${status.moreFiles > 0 && html`<li>and ${status.moreFiles} more</li>`}</ul>
        <p class="muted small">A file leaves this list when its conflict markers are gone. AgentSutra stages it when you finish.</p>
        ${status.manual.length > 0 && html`<div class="update-manual"><p class="small">These conflicts have no markers, so you decide:</p>
          <ul class="small">${status.manual.map(entry => html`<li key=${entry.file}><span class="mono">${entry.name}</span>
            <span class="muted"> ${entry.will === 'deletion' ? 'is deleted now, and its deletion will be committed' : 'will be committed as it is now'}</span>
            <${Button} size="sm" busy=${busy === 'resolve:' + entry.file} disabled=${working} onClick=${() => run('resolve:' + entry.file, '/update/resolve', '', { file: entry.file })}>Mark resolved<//></li>`)}</ul></div>`}
        ${status.othersCount > 0 && html`<div class="update-others"><p class="small">${status.othersCount === 1 ? '1 other tracked file was' : status.othersCount + ' other tracked files were'} changed while the update was open. They are not part of the merge unless you include them:</p>
          <ul class="update-files small">${names(status.others)}${status.othersCount > status.others.length && html`<li>and ${status.othersCount - status.others.length} more</li>`}</ul></div>`}
        ${status.markers.length > 0 && html`<p class="muted small">Conflict markers are still in ${plural(status.markers.length, 'file')}.</p>`}
        
        ${working && html`<p class="muted small">${WAIT}</p>`}
        <div class="row wrap">
          ${status.ready && !status.othersCount && html`<${Button} size="sm" kind="primary" icon="check" busy=${busy === 'finish'} disabled=${working} onClick=${() => run('finish', '/update/finish', 'Update finished.')}>Finish update<//>`}
          ${status.ready && status.othersCount > 0 && html`<${Button} size="sm" kind="primary" icon="check" busy=${busy === 'finish'} disabled=${working} onClick=${() => run('finish', '/update/finish', 'Update finished.', { includeOthers: true })}>Include these ${status.othersCount} other changed ${status.othersCount === 1 ? 'file' : 'files'}<//>`}
          <${Button} size="sm" kind="primary" icon="send" busy=${busy === 'ask'} disabled=${working || status.markers.length === 0} title=${working ? WAIT : status.markers.length === 0 ? 'No file has conflict markers left' : ''} onClick=${() => run('ask', '/update/ask')}>Ask the agent to resolve<//>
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
