import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { ChangesPanel, showDiff } from '/diff.mjs';
import { api, attempt, go, loadSession, useStore } from '/store.mjs';
import { Composer, Transcript, steerNow, steerOf } from '/transcript.mjs';
import { exportSession } from '/views/search.mjs';
import { ActionsStrip } from '/views/actions.mjs';
import { CommandsButton, CommandsPanel } from '/views/commands.mjs';
import { FilesButton, FilesPanel } from '/views/files.mjs';
import { TerminalButton, TerminalPanel } from '/views/terminal.mjs';
import { PreviewButton, PreviewPanel, usePreviewTarget } from '/views/preview.mjs';
import { CandidateActions, CheckChip, CheckOutput, ParentLine, PickButton } from '/views/candidate.mjs';
import { setupUnsettled } from '/views/setup.mjs';
import { IssueChip } from '/views/draft.mjs';
import { ContinueDialog, ForkLine, useForkDraft } from '/views/fork.mjs';
import { Button, Confirm, Empty, Icon, ModeSelect, ProviderMark, StatusDot, tokens, useProvider } from '/ui.mjs';

export function useSessionItems(id) {
  const items = useStore(s => s.items[id]);
  useEffect(() => { if (id && items === undefined) loadSession(id).catch(() => {}); }, [id]);
  return items;
}

export function sendMessage(id, text, attachments = []) {
  return attempt(() => api('POST', 'sessions/' + id + '/messages', { text, ...(attachments.length ? { attachments } : {}) }));
}

// Queue the text, then send it now: the server answers the first call before the message is in the transcript, so it is looked up.
export async function sendNow(id, text, attachments = []) {
  const sent = await sendMessage(id, text, attachments);
  if (!sent) return false;
  const view = await attempt(() => api('GET', 'sessions/' + id));
  const item = view && [...view.items].reverse().find(entry => entry.type === 'user' && entry.queued && entry.typed && entry.text === text);
  if (item) await steerNow(id, item.id);   // not queued any more: the turn had just ended and it was sent the ordinary way
  return true;
}

export const interruptSession = id => attempt(() => api('POST', 'sessions/' + id + '/interrupt', {}));
export const setSessionMode = (id, mode) => attempt(() => api('PATCH', 'sessions/' + id, { mode }));

export function SessionMenu({ session }) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(null);
  const device = useStore(s => s.remote?.device);
  const ref = useRef();
  useEffect(() => {
    if (!open) return;
    const close = event => { if (!ref.current?.contains(event.target)) setOpen(false); };
    addEventListener('mousedown', close);
    return () => removeEventListener('mousedown', close);
  }, [open]);
  const rename = () => {
    const title = prompt('Rename session', session.title);
    if (title?.trim()) attempt(() => api('PATCH', 'sessions/' + session.id, { title }));
  };
  const tree = session.worktree && !session.worktree.removed ? session.worktree : null;
  return html`<div class="menu-wrap" ref=${ref}>
    <button class="icon-btn" onClick=${() => setOpen(!open)} aria-label="Session menu" aria-expanded=${open}><${Icon} name="dots" /></button>
    ${open && html`<div class="menu" role="menu" onClick=${() => setOpen(false)}>
      <button role="menuitem" onClick=${rename}><${Icon} name="edit" size=${14} /> Rename</button>
      <button role="menuitem" onClick=${() => attempt(() => api('PATCH', 'sessions/' + session.id, { archived: !session.archived }))}>
        <${Icon} name="archive" size=${14} /> ${session.archived ? 'Unarchive' : 'Archive'}</button>
      <button role="menuitem" onClick=${() => exportSession(session.id)}><${Icon} name="download" size=${14} /> Export as Markdown</button>
      ${!device && !session.closed && !session.teamRole && !session.groupId && html`<button role="menuitem" onClick=${() => setDialog('continue')}><${Icon} name="bot" size=${14} /> Continue with…</button>`}
      <button role="menuitem" class="danger" onClick=${() => setDialog('delete')}><${Icon} name="trash" size=${14} /> Delete…</button>
    </div>`}
    ${dialog === 'continue' && html`<${ContinueDialog} session=${session} onClose=${() => setDialog(null)} />`}
    ${dialog === 'delete' && html`<${Confirm} title="Delete this session?" danger action="Delete session"
      body=${'The transcript is deleted.' + (tree ? ' Its worktree and the branch ' + tree.branch + ' are removed too' + (tree.merged ? '.' : ', including any work that was not merged.') : ' Files the agent changed in your project stay as they are.') + ' This cannot be undone.'}
      onConfirm=${async () => { const ok = await attempt(() => api('DELETE', 'sessions/' + session.id)); if (ok) go('new'); }}
      onClose=${() => setDialog(null)} />`}
  </div>`;
}

export function SessionView({ id }) {
  const session = useStore(s => s.sessions.find(entry => entry.id === id));
  const items = useSessionItems(id);
  const provider = useProvider(session?.provider);
  const device = useStore(s => s.remote?.device);
  const [output, setOutput] = useState(false);
  const [commands, setCommands] = useState(false);
  const [files, setFiles] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const [preview, setPreview] = useState(false);
  const previewTarget = usePreviewTarget(session);
  const project = useStore(state => state.projects.find(entry => entry.id === session?.projectId));
  const draft = useForkDraft(session, items);   // a fork's message waits in the box until the person sends something
  const [changes, setChanges] = useState(() => localStorage.getItem('sutra.changes') !== '0');
  useEffect(() => { try { localStorage.setItem('sutra.changes', changes ? '1' : '0'); } catch { /* private mode */ } }, [changes]);
  useEffect(() => {
    if (session?.unread && document.visibilityState === 'visible') api('PATCH', 'sessions/' + id, { unread: false }).catch(() => {});
  }, [session?.unread, id]);

  // The command palette opens the same two panels the buttons below open.
  useEffect(() => {
    const open = event => { if (event.detail === 'changes') setChanges(true); else if (event.detail === 'commands') setCommands(true); };
    addEventListener('sutra-panel', open);
    return () => removeEventListener('sutra-panel', open);
  }, []);

  if (!session) return html`<main class="page"><${Empty} icon="search" title="Session not found">It may have been deleted. <a href="#/new">Start a new one</a>.<//></main>`;
  const working = session.status === 'running' || session.status === 'waiting';
  const usage = session.usage || {};
  const models = session.options?.models || (provider.models || []).map(name => ({ id: name, name }));
  const update = patch => attempt(() => api('PATCH', 'sessions/' + id, patch));

  return html`<main class=${'session' + (changes ? ' with-changes' : '')}>
    <section class="session-main">
      <header class="session-head">
        <div class="session-title">
          <${StatusDot} status=${session.status} />
          <h1 title=${session.title}>${session.title}</h1>
          <span class="spacer" />
          <${CandidateActions} session=${session} />
          <${Button} size="sm" icon="diff" kind=${changes ? 'active' : 'default'} onClick=${() => setChanges(!changes)} aria-pressed=${changes}>Changes<//>
          <${FilesButton} open=${files} onClick=${() => setFiles(!files)} />
          ${previewTarget && html`<${PreviewButton} open=${preview} onClick=${() => setPreview(!preview)} />`}
          <${TerminalButton} open=${terminal} onClick=${() => setTerminal(!terminal)} />
          <${CommandsButton} open=${commands} onClick=${() => setCommands(!commands)} />
          <${SessionMenu} session=${session} />
        </div>
        <div class="session-meta">
          <span class="chip"><${ProviderMark} id=${session.provider} label=${provider.label} size=${16} /> ${provider.label}${session.activeModel ? html` <span class="muted mono">${session.activeModel}</span>` : ''}</span>
          ${session.worktree && html`<span class="chip mono" title=${session.worktree.removed ? 'Worktree removed' : session.cwd}><${Icon} name="branch" size=${13} /> ${session.worktree.branch}${session.worktree.merged ? ' · merged' : ''}</span>`}
          ${usage.turns > 0 && (usage.inputTokens > 0 || usage.outputTokens > 0) && html`<span class="chip muted" title="Tokens read and written across this session, including cached context">${tokens(usage.inputTokens)} in · ${tokens(usage.outputTokens)} out${usage.costUsd ? ' · $' + usage.costUsd.toFixed(usage.costUsd < 1 ? 3 : 2) : ''}</span>`}
          ${project?.sandbox && html`<span class="chip" title=${'Checks, setup, actions, the Commands panel and the built-in agent\'s shell tool run in ' + project.sandbox.image + '. External agents and the terminal do not.'}><${Icon} name="shield" size=${13} /> Sandboxed commands</span>`}
          ${session.groupId && (session.teamId ? !device && html`<a class="chip link" href=${'#/t/' + session.teamId}><${Icon} name="branch" size=${13} /> Team</a>`
            : html`<a class="chip link" href=${'#/g/' + session.groupId}><${Icon} name="columns" size=${13} /> Compare</a>`)}
          <${IssueChip} session=${session} />
          <${CheckChip} session=${session} onClick=${() => setOutput(true)} />
          <${PickButton} session=${session} />
          <${ParentLine} session=${session} />
          <${ForkLine} session=${session} />
        </div>
      </header>
      <${ActionsStrip} session=${session} />
      <${Transcript} items=${items} session=${session} />
      ${files && html`<${FilesPanel} session=${session} onClose=${() => setFiles(false)} onShowDiff=${path => { setChanges(true); showDiff(path); }} />`}
      ${preview && previewTarget && html`<${PreviewPanel} session=${session} target=${previewTarget} onClose=${() => setPreview(false)} />`}
      ${terminal && html`<${TerminalPanel} session=${session} onClose=${() => setTerminal(false)} />`}
      ${commands && html`<${CommandsPanel} session=${session} onClose=${() => setCommands(false)} />`}
      <div class="composer-dock">
        ${session.closed ? html`<div class="notice notice-info">This session is closed because its worktree was removed. The transcript is kept for reference.</div>`
          : html`<${Composer} autofocus fill=${draft} busy=${working} placeholder=${working && setupUnsettled(session) ? 'Add a message; it is sent once setup is done…' : working ? 'Add a follow-up; it is sent when the agent finishes. Ctrl or Cmd+Enter sends it now…' : 'Reply to ' + provider.label + '…'}
              attach=${provider.kind === 'sutra' ? { sessionId: id } : { unsupported: provider.label }}
              onSend=${(text, attachments) => sendMessage(id, text, attachments)} onSendNow=${device ? undefined : (text, attachments) => sendNow(id, text, attachments)}
              sendNowLabel=${steerOf(provider) === 'inject' ? 'Send now' : 'Stop and send'} onStop=${() => interruptSession(id)}>
            <${ModeSelect} value=${session.mode} onChange=${mode => setSessionMode(id, mode)} />
            <input class="input input-sm mono" list=${'models-' + id} placeholder="Model (default)" defaultValue=${session.model} key=${session.model}
              onChange=${event => update({ model: event.target.value.trim() })} aria-label="Model" disabled=${working} />
            <datalist id=${'models-' + id}>${models.map(model => html`<option value=${model.id}>${model.name}</option>`)}</datalist>
          <//>`}
      </div>
    </section>
    ${output && html`<${CheckOutput} session=${session} onClose=${() => setOutput(false)} />`}
    ${changes && html`<${ChangesPanel} session=${session} edits=${(items || []).filter(item => item.type === 'tool' && item.status !== 'running').length} onClose=${() => setChanges(false)} />`}
  </main>`;
}
