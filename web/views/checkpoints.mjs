// What the transcript shows for checkpoints: under a message of the person, a line saying how many files the turn changed
// and an action to put the files back, and on a "files restored" notice an action to undo it. Logic is in core/checkpoints.mjs.
import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { FileDiff } from '/diff.mjs';
import { api, attempt, getState, set, useStore } from '/store.mjs';
import { Button, Confirm } from '/ui.mjs';
import { ForkButton } from '/views/fork.mjs';

// One overview per session, shared by every message under it, fetched again when a turn ends or files were restored.
const cache = new Map();   // sessionId -> { key, promise }
function overviewOf(sessionId, key) {
  const found = cache.get(sessionId);
  if (found && found.key === key) return found.promise;
  const promise = api('GET', 'sessions/' + sessionId + '/checkpoints').catch(() => null);
  cache.set(sessionId, { key, promise });
  return promise;
}
function useOverview(sessionId) {
  const turn = useStore(s => s.turns[sessionId] || 0);
  const count = useStore(s => (s.items[sessionId] || []).filter(entry => entry.restored).length);
  const [data, setData] = useState(null);
  useEffect(() => {
    let live = true;
    overviewOf(sessionId, turn + ':' + count).then(value => { if (live) setData(value); });
    return () => { live = false; };
  }, [sessionId, turn, count]);
  return data;
}

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

async function restoreTo(sessionId, id) {
  const ok = await attempt(() => api('POST', 'sessions/' + sessionId + '/checkpoints/' + id + '/restore', {}));
  // The files changed: the Changes panel and the counts under each message read them again, as after a turn.
  const turns = getState().turns;
  set({ turns: { ...turns, [sessionId]: (turns[sessionId] || 0) + 1 } });
  return ok;
}

function TurnDiff({ sessionId, id }) {
  const [data, setData] = useState(null);
  const [closed, setClosed] = useState({});
  useEffect(() => { api('GET', 'sessions/' + sessionId + '/checkpoints/' + id + '/diff').then(setData, error => setData({ error: error.message, files: [] })); }, [sessionId, id]);
  if (!data) return html`<p class="muted small">Loading…</p>`;
  if (data.error) return html`<p class="muted small">${data.error}</p>`;
  return html`<div class="turn-diff">${data.files.map(file => html`<${FileDiff} key=${file.path} file=${file} open=${!closed[file.path]}
    onToggle=${() => setClosed({ ...closed, [file.path]: !closed[file.path] })} />`)}</div>`;
}

// Under a message of the person.
export function TurnActions({ item, sessionId }) {
  const overview = useOverview(sessionId);
  const status = useStore(s => s.sessions.find(entry => entry.id === sessionId)?.status);
  const device = useStore(s => s.remote?.device);
  const [asking, setAsking] = useState(false);
  const [open, setOpen] = useState(false);
  if (item.checkpointNote) return html`<div class="turn-note muted small">${item.checkpointNote}</div>`;
  if (!item.checkpoint) return null;
  const row = overview?.turns?.find(entry => entry.id === item.checkpoint);
  const idle = status !== 'running' && status !== 'waiting';
  return html`<div class="turn-actions">
    <div class="turn-line">
      ${row?.available && row.files !== null && html`<button class="link-btn small" aria-expanded=${open} onClick=${() => setOpen(!open)}>${row.files === 0 ? 'No files changed in this turn' : plural(row.files, 'file') + ' changed in this turn'}</button>`}
      ${!device && row?.available && html`<button class="link-btn small" disabled=${!idle} title=${idle ? '' : 'Wait for the agent to finish first'} onClick=${() => setAsking(true)}>Restore files to before this message</button>`}
      ${!device && row?.available && html`<${ForkButton} item=${item} sessionId=${sessionId} />`}
      ${row && !row.available && html`<span class="muted small">Older than the newest 50 checkpoints</span>`}
    </div>
    ${open && row.files > 0 && html`<${TurnDiff} sessionId=${sessionId} id=${item.checkpoint} />`}
    ${asking && html`<${Confirm} title="Restore files to before this message?" action="Restore files"
      body=${'The files in this folder go back to how they were before this message: files the agent changed are put back, files it added are removed, and files it deleted come back. Files Git ignores are not touched. The branch and its commits stay as they are, so if the agent committed during these turns, the restored files show up as changes against the newer commit. The current files are saved first, and "Undo restore" appears right after. The agent does not forget the conversation; it is told on your next message that files were restored.'}
      onConfirm=${() => restoreTo(sessionId, item.checkpoint)} onClose=${() => setAsking(false)} />`}
  </div>`;
}

// On the notice that files were restored.
export function RestoreNotice({ item, sessionId }) {
  const device = useStore(s => s.remote?.device);
  const status = useStore(s => s.sessions.find(entry => entry.id === sessionId)?.status);
  const latest = useStore(s => { const list = (s.items[sessionId] || []).filter(entry => entry.restored); return list.at(-1)?.id === item.id; });
  const [busy, setBusy] = useState(false);
  const canUndo = item.undo && latest && !device && status !== 'running' && status !== 'waiting';
  return html`<div class=${'notice notice-info restored' + (item.partial ? ' partial' : '')} role="status">
    <div><div>${item.text}</div><div class="small">${item.detail}</div>
      ${item.failed?.length > 0 && html`<ul class="small restore-failed">${item.failed.map(file => html`<li key=${file.path}>${file.path} (${file.reason})</li>`)}
        ${item.failedCount > item.failed.length && html`<li>and ${item.failedCount - item.failed.length} more</li>`}</ul>`}</div>
    ${canUndo && html`<${Button} size="sm" busy=${busy} onClick=${async () => { setBusy(true); await restoreTo(sessionId, item.undo); setBusy(false); }}>Undo restore<//>`}
  </div>`;
}
