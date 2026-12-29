import { Component, html, useEffect, useLayoutEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { InlineDiff, diffStats } from '/diff.mjs';
import { Markdown } from '/markdown.mjs';
import { Attachments, AttachChips, ACCEPT, useAttachments } from '/attachments.mjs';
import { api, attempt, set, toast, useStore } from '/store.mjs';
import { Dictation } from '/dictation.mjs';
import { Button, Icon } from '/ui.mjs';
import { RestoreNotice, TurnActions } from '/views/checkpoints.mjs';
import { SetupBlock } from '/views/setup.mjs';

const KIND_ICON = { bash: 'terminal', read: 'file', edit: 'edit', search: 'search', web: 'globe', mcp: 'plug', task: 'bot', other: 'dots' };
const KIND_VERB = { bash: 'Run', read: 'Read', edit: 'Edit', search: 'Search', web: 'Web', mcp: 'MCP', task: 'Subagent', other: '' };

function ToolStatus({ status }) {
  if (status === 'running' || status === 'pending') return html`<span class="spinner" title="Running" />`;
  if (status === 'ok') return html`<${Icon} name="check" size=${14} class="ok" />`;
  if (status === 'cancelled') return html`<span class="muted small">stopped</span>`;
  return html`<${Icon} name="x" size=${14} class="bad" />`;
}

const tokens = n => n >= 10000 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);

// A sub-agent: one line of live status, then its requests, tokens and time; its steps are in the body.
function taskLine(item) {
  if (item.status === 'running' || item.status === 'pending') return item.queued ? 'Waiting for a free slot' : item.steps?.at(-1)?.title || (item.requests ? 'Thinking' : 'Starting');
  const sum = (item.inputTokens || 0) + (item.outputTokens || 0);
  return [item.requests + (item.requests === 1 ? ' request' : ' requests'), tokens(sum) + ' tokens', ((item.ms || 0) / 1000).toFixed(1) + ' s'].join(' · ');
}

function Tool({ item }) {
  const hasDiff = Array.isArray(item.diffs) && item.diffs.length > 0;
  const expandable = hasDiff || !!item.output || ((item.kind === 'mcp' || item.sentence) && item.input && item.kind !== 'edit') || (item.kind === 'bash' && (item.title || '').includes('\n')) || (item.kind === 'task' && !!item.input);
  const [open, setOpen] = useState(false);
  const stats = hasDiff ? diffStats(item.diffs) : null;
  const firstLine = String(item.title || item.name || 'Tool').split('\n')[0];
  return html`<div class=${'tool tool-' + item.status + (item.parentId ? ' nested' : '')}>
    <button class="tool-head" onClick=${() => expandable && setOpen(!open)} aria-expanded=${open} disabled=${!expandable}>
      <${Icon} name=${KIND_ICON[item.kind] || 'dots'} size=${15} class="tool-icon" />
      ${KIND_VERB[item.kind] && !item.sentence && html`<span class="tool-verb">${KIND_VERB[item.kind]}</span>`}
      <span class=${'tool-title' + (item.sentence ? '' : ' mono')}>${firstLine}</span>
      ${item.detail && html`<span class="muted small">${item.detail}</span>`}
      ${stats && html`<span class="stat"><span class="plus">+${stats.additions}</span> <span class="minus">−${stats.deletions}</span></span>`}
      ${item.files && !hasDiff && html`<span class="muted small">${item.files.length} ${item.files.length === 1 ? 'file' : 'files'}</span>`}
      <span class="tool-end"><${ToolStatus} status=${item.status} />${expandable && html`<${Icon} name="chevron" size=${14} class=${'muted ' + (open ? 'turn' : '')} />`}</span>
    </button>
    ${item.kind === 'task' && item.requests !== undefined && html`<div class="task-line muted small">${taskLine(item)}</div>`}
    ${open && html`<div class="tool-body">
      ${item.kind === 'task' && item.input && html`<pre class="code"><code>${item.input.prompt}</code></pre>`}
      ${item.kind === 'task' && item.steps?.length > 0 && html`<ul class="task-steps">
        ${item.stepsTotal > item.steps.length && html`<li class="muted small">${item.stepsTotal - item.steps.length} earlier steps not shown</li>`}
        ${item.steps.map(step => html`<li class=${'task-' + step.status}><${ToolStatus} status=${step.status} /><span class="mono">${step.title}</span></li>`)}</ul>`}
      ${item.kind === 'bash' && !item.sentence && html`<pre class="code cmd"><code>$ ${item.title}</code></pre>`}
      ${item.sentence && item.input && item.kind !== 'edit' && html`<pre class="code"><code>${typeof item.input === 'string' ? item.input : JSON.stringify(item.input, null, 2)}</code></pre>`}
      ${item.kind === 'mcp' && item.input && html`<pre class="code"><code>${JSON.stringify(item.input, null, 2)}</code></pre>`}
      ${hasDiff && html`<${InlineDiff} diffs=${item.diffs} />`}
      ${item.output && html`<pre class=${'code output' + (item.status === 'error' ? ' output-error' : '')}><code>${item.output}</code></pre>`}
    </div>`}
  </div>`;
}

function Thinking({ item }) {
  const [open, setOpen] = useState(false);
  if (!item.text && !item.streaming) return null;
  return html`<div class="thinking">
    <button class="thinking-head" onClick=${() => setOpen(!open)} aria-expanded=${open}>
      <${Icon} name="brain" size=${14} /> ${item.streaming ? 'Thinking…' : 'Thought'}
      <${Icon} name="chevron" size=${13} class=${open ? 'turn' : ''} /></button>
    ${open && html`<div class="thinking-body"><${Markdown} text=${item.text} /></div>`}
  </div>`;
}

function Plan({ item }) {
  const done = item.entries.filter(entry => entry.status === 'completed').length;
  return html`<div class="plan">
    <div class="plan-head"><${Icon} name="list" size=${14} /> Plan <span class="muted small">${done} of ${item.entries.length} done</span></div>
    <ul>${item.entries.map(entry => html`<li class=${'plan-' + entry.status}>
      <span class="plan-box">${entry.status === 'completed' ? html`<${Icon} name="check" size=${12} />` : entry.status === 'in_progress' ? html`<span class="spinner" />` : null}</span>
      <span>${entry.text}</span></li>`)}</ul>
  </div>`;
}

function Question({ item, answer }) {
  const [picked, setPicked] = useState({});
  const [other, setOther] = useState({});
  const complete = item.questions.every(q => (picked[q.question]?.length || other[q.question]?.trim()));
  const toggle = (q, label) => {
    const current = picked[q.question] || [];
    setPicked({ ...picked, [q.question]: q.multiSelect ? (current.includes(label) ? current.filter(l => l !== label) : [...current, label]) : [label] });
  };
  const submit = () => {
    const answers = {};
    for (const q of item.questions) answers[q.question] = [...(picked[q.question] || []), ...(other[q.question]?.trim() ? [other[q.question].trim()] : [])].join(', ');
    answer('allow', { answers });
  };
  return html`<div class="questions">
    ${item.questions.map(q => html`<fieldset>
      <legend>${q.question}</legend>
      ${(q.options || []).map(option => html`<label class=${'option' + ((picked[q.question] || []).includes(option.label) ? ' on' : '')}>
        <input type=${q.multiSelect ? 'checkbox' : 'radio'} name=${q.question} checked=${(picked[q.question] || []).includes(option.label)} onChange=${() => toggle(q, option.label)} />
        <span><strong>${option.label}</strong>${option.description && html`<span class="muted"> ${option.description}</span>`}</span></label>`)}
      <input class="input" placeholder="Or type your own answer" value=${other[q.question] || ''} onInput=${event => setOther({ ...other, [q.question]: event.target.value })} />
    </fieldset>`)}
    <div class="row"><${Button} kind="primary" disabled=${!complete} onClick=${submit}>Send answers<//>
      <${Button} onClick=${() => answer('deny', { message: 'The user chose not to answer.' })}>Skip<//></div>
  </div>`;
}

function Permission({ item, sessionId }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [declining, setDeclining] = useState(false);
  const device = useStore(s => s.remote?.device);   // "Always allow" is decided at the computer
  const answer = async (decision, extra = {}) => {
    setBusy(true);
    await attempt(() => api('POST', 'sessions/' + sessionId + '/permissions/' + item.id, { decision, ...extra }));
    setBusy(false);
  };
  if (item.status !== 'pending') {
    const text = { allowed: item.kind === 'question' ? 'Answered' : item.always ? 'Always allowed' : 'Allowed', denied: 'Declined', cancelled: 'Cancelled' }[item.status];
    return html`<div class=${'resolved resolved-' + item.status}><${Icon} name=${item.status === 'allowed' ? 'check' : 'x'} size=${13} />
      ${text}: <span class="mono">${String(item.title || item.toolName).split('\n')[0]}</span>
      ${item.answers && html`<span class="muted"> — ${Object.values(item.answers).join('; ')}</span>`}</div>`;
  }
  return html`<div class="permission" role="group" aria-label="Approval needed">
    <div class="permission-head"><${Icon} name=${item.kind === 'question' ? 'alert' : 'shield'} size=${16} />
      <strong>${item.kind === 'question' ? 'The agent has a question' : item.kind === 'plan' ? 'Plan ready for review' : 'Approval needed'}</strong>
      ${item.kind !== 'question' && item.kind !== 'plan' && html`<span class="muted">${KIND_VERB[item.kind] || item.toolName}</span>`}</div>
    ${item.kind === 'question' ? html`<${Question} item=${item} answer=${answer} />` : html`
      ${item.kind === 'plan' ? html`<div class="permission-plan"><${Markdown} text=${item.plan} /></div>`
        : html`<pre class="code cmd"><code>${item.kind === 'bash' ? '$ ' : ''}${item.title}</code></pre>`}
      ${item.detail && html`<p class="hint">${item.detail}</p>`}
      ${item.onlyAlways && html`<p class="hint">${device ? 'This agent only offers a permission that lasts, so it has to be answered at the computer. You can decline it here.' : 'This agent does not offer a one-time permission. Allowing lasts for the rest of its session.'}</p>`}
      ${item.fromSubagent && item.canAlways && html`<p class="hint">Always allow applies to the main agent and every sub-agent in this session.</p>`}
      ${item.diffs && html`<${InlineDiff} diffs=${item.diffs} />`}
      ${item.input && item.kind !== 'bash' && item.kind !== 'edit' && html`<pre class="code"><code>${JSON.stringify(item.input, null, 2)}</code></pre>`}
      ${declining ? html`<form class="row" onSubmit=${event => { event.preventDefault(); answer('deny', { message: note.trim() || undefined }); }}>
          <input class="input" autofocus placeholder="Tell the agent what to do instead (optional)" value=${note} onInput=${event => setNote(event.target.value)} />
          <${Button} type="submit" kind="danger" busy=${busy}>Decline<//><${Button} onClick=${() => setDeclining(false)}>Back<//></form>`
        : html`<div class="row wrap">
          ${item.onlyAlways ? !device && html`<${Button} kind="primary" icon="check" busy=${busy} onClick=${() => answer('always')}>Always allow<//>`
            : html`<${Button} kind="primary" icon="check" busy=${busy} onClick=${() => answer('allow')}>${item.kind === 'plan' ? 'Approve plan' : 'Allow'}<//>`}
          ${item.canAlways && !item.onlyAlways && !device && html`<${Button} disabled=${busy} onClick=${() => answer('always')}>Always allow<//>`}
          <${Button} disabled=${busy} onClick=${() => setDeclining(true)}>${item.kind === 'plan' ? 'Keep planning' : 'Decline'}<//>
        </div>`}`}
  </div>`;
}

// "Send now" on a message that waits in the queue. What the button says depends on how this agent can be reached while it works
// (`steer` is decided in core/providers/index.mjs): 'inject' agents (Sutra) read the message at their next step; the others are stopped first.
const STEER = {
  inject: { label: 'Send now', hint: 'The agent reads this message at its next step. Nothing it is doing is cut off.' },
  restart: { label: 'Stop and send', hint: 'Stops what the agent is doing now, then sends this message. The step in progress is abandoned.' }
};
// A paired device is not told the agent's setup, only its kind: from that it is the same answer as core/providers/index.mjs gives.
export const steerOf = provider => provider?.steer || (provider?.kind === 'sutra' ? 'inject' : 'restart');
export function steerNow(sessionId, messageId) {
  return attempt(() => api('POST', 'sessions/' + sessionId + '/queue/' + messageId + '/now', {}));
}
function SteerButton({ sessionId, id, steer }) {
  const [busy, setBusy] = useState(false);
  const mode = STEER[steer] || STEER.restart;
  return html`<button type="button" class="btn btn-sm steer-btn" disabled=${busy} title=${mode.hint}
    onClick=${async () => { setBusy(true); await steerNow(sessionId, id); setBusy(false); }}>${mode.label}</button>`;
}

// Items re-render only when their own object changes, which keeps long
// transcripts smooth while one message streams.
class Item extends Component {
  shouldComponentUpdate(next) { return next.item !== this.props.item || next.steer !== this.props.steer; }
  render({ item, sessionId, steer }) {
    switch (item.type) {
      case 'user': return html`<div class=${'msg user' + (item.queued ? ' queued' : '') + (item.dropped ? ' dropped' : '')}>
        ${item.text && html`<div class="bubble">${item.text}</div>`}
        ${item.attachments?.length > 0 && html`<${Attachments} sessionId=${sessionId} files=${item.attachments} />`}
        ${item.queued && item.heldFor === 'setup' && html`<span class="muted small">Held until setup has finished, or you continue without it</span>`}
        ${item.queued && item.heldFor !== 'setup' && html`<span class="muted small steer-row">Queued, sends when the agent finishes${item.typed && steer && html` <${SteerButton} sessionId=${sessionId} id=${item.id} steer=${steer} />`}</span>`}
        ${item.steering && html`<span class="muted small">Handed to the agent. It reads this at its next step; the turn goes on.</span>`}
        ${item.redirecting && html`<span class="muted small">Stopping the agent, then sending this.</span>`}
        ${item.steered === 'inject' && html`<span class="muted small">Sent while the agent was working. It read this at the step above.</span>`}
        ${item.notDelivered && !item.dropped && html`<span class="muted small">Not delivered: the agent ended its turn before it read this, so it was sent as the next message.</span>`}
        ${item.steered === 'restart' && html`<span class="muted small">Sent after stopping the agent.</span>`}
        ${item.dropped && html`<span class="muted small">Not sent: the turn was stopped</span>`}
        ${(item.checkpoint || item.checkpointNote) && html`<${TurnActions} item=${item} sessionId=${sessionId} />`}</div>`;
      case 'assistant': return item.text ? html`<div class=${'msg assistant' + (item.parentId ? ' nested' : '')}><${Markdown} text=${item.text} />${item.streaming && html`<span class="caret" />`}</div>` : null;
      case 'thinking': return html`<${Thinking} item=${item} />`;
      case 'tool': return html`<${Tool} item=${item} />`;
      case 'permission': return html`<${Permission} item=${item} sessionId=${sessionId} />`;
      case 'plan': return html`<${Plan} item=${item} />`;
      case 'error': return html`<div class="notice notice-error" role="alert"><${Icon} name="alert" size=${15} /><span>${item.text}</span></div>`;
      case 'info': return item.restored ? html`<${RestoreNotice} item=${item} sessionId=${sessionId} />` : html`<div class="notice notice-info">${item.text}</div>`;
      default: return null;
    }
  }
}

export function Transcript({ items, session, compact }) {
  const ref = useRef();
  // A paired device cannot send a message now (the server refuses it), so it is not offered one.
  const steer = useStore(state => state.remote?.device ? null : steerOf(state.providers.find(entry => entry.id === session.provider)));
  const pinned = useRef(true);
  const onScroll = () => {
    const el = ref.current;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => { const el = ref.current; if (el && pinned.current) el.scrollTop = el.scrollHeight; });
  useEffect(() => { pinned.current = true; const el = ref.current; if (el) el.scrollTop = el.scrollHeight; }, [session.id]);
  // A search result opens its session at the first matching item.
  const target = useStore(s => s.scrollTo);
  useEffect(() => {
    if (!target || target.sessionId !== session.id || !items) return;
    const node = target.itemId && ref.current?.querySelector('[data-item="' + CSS.escape(target.itemId) + '"]')?.firstElementChild;
    set({ scrollTo: null });
    if (!node) return;
    pinned.current = false;
    node.scrollIntoView({ block: 'center' });
    node.classList.add('hit-item');
    setTimeout(() => node.classList.remove('hit-item'), 2500);
  }, [target, items, session.id]);
  const working = session.status === 'running';
  const last = items?.at(-1);
  const quiet = working && session.setup?.status !== 'running' && !(last && (last.streaming || (last.type === 'tool' && (last.status === 'running' || last.status === 'pending'))));
  return html`<div class=${'transcript' + (compact ? ' compact' : '')} ref=${ref} onScroll=${onScroll}>
    <div class="transcript-inner">
      ${session.setup && html`<${SetupBlock} session=${session} />`}
      ${items === undefined ? html`<p class="muted pad">Loading…</p>`
        : items.map(item => html`<div class=${'tr-item' + (item.forked ? ' history' : '')} key=${item.id} data-item=${item.id}><${Item} item=${item} sessionId=${session.id} steer=${steer} /></div>`)}
      ${session.note && html`<div class="notice notice-info">${session.note}</div>`}
      ${quiet && html`<div class="working"><span class="spinner" /> Working…</div>`}
    </div>
  </div>`;
}

export function Composer({ placeholder, busy, onSend, onSendNow, sendNowLabel, onStop, children, autofocus, disabled, sendLabel = 'Send', attach, fill }) {
  const [text, setText] = useState('');
  const [over, setOver] = useState(false);
  const ref = useRef();
  const picker = useRef();
  // attach: { sessionId } when the agent reads attachments, { unsupported: 'Agent name' } when it does not.
  const files = useAttachments(attach?.sessionId);
  const canAttach = !!attach?.sessionId && !disabled;
  const resize = () => { const el = ref.current; if (!el) return; el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 260) + 'px'; };
  useEffect(resize, [text]);
  useEffect(() => { if (autofocus) ref.current?.focus(); }, []);
  useEffect(() => { if (fill) { setText(old => fill.append && old.trim() ? old.trimEnd() + '\n\n' + fill.text : fill.text); ref.current?.focus(); } }, [fill]);   // text chosen elsewhere (an issue): the person reads and edits it before sending
  const ready = (text.trim() || files.list.length) && !disabled && !files.busy;
  const submit = async () => {
    if (!ready) return;
    const ids = files.list.map(file => file.id);
    const ok = await onSend(text.trim(), ids);
    if (ok !== false) { setText(''); files.clear(ids); }
  };
  // Ctrl+Enter or Cmd+Enter while the agent works: queue the message and send it now. Plain Enter still queues it.
  const submitNow = async () => {
    if (!ready || !busy || !onSendNow) return;
    const ids = files.list.map(file => file.id);
    const ok = await onSendNow(text.trim(), ids);
    if (ok !== false) { setText(''); files.clear(ids); }
  };
  const take = list => {
    if (!list.length) return false;
    if (canAttach) files.add(list); else if (attach?.unsupported) toast('Attachments are not supported for ' + attach.unsupported + ' yet.', 'error'); else return false;
    return true;
  };
  return html`<div class=${'composer' + (disabled ? ' is-disabled' : '') + (over ? ' is-over' : '')}
      onDragOver=${event => { if (attach && event.dataTransfer?.types?.includes('Files')) { event.preventDefault(); setOver(true); } }}
      onDragLeave=${event => { if (!event.currentTarget.contains(event.relatedTarget)) setOver(false); }}
      onDrop=${event => { setOver(false); if (attach && event.dataTransfer?.files?.length) { event.preventDefault(); take([...event.dataTransfer.files]); } }}>
    <${AttachChips} files=${files.list} remove=${files.remove} busy=${files.busy} />
    <textarea ref=${ref} rows="1" value=${text} placeholder=${placeholder} disabled=${disabled} aria-label="Message"
      onInput=${event => setText(event.target.value)}
      onPaste=${event => { const list = [...(event.clipboardData?.files || [])]; if (list.length && take(list)) event.preventDefault(); }}
      onKeyDown=${event => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        if ((event.ctrlKey || event.metaKey) && busy && onSendNow) submitNow(); else submit();
      }} />
    <div class="composer-bar">
      <div class="composer-tools">
        ${canAttach && html`<button class="icon-btn" type="button" aria-label="Attach files" title="Attach images or text files" onClick=${() => picker.current?.click()}><${Icon} name="paperclip" /></button>
          <input ref=${picker} type="file" multiple hidden accept=${ACCEPT} onChange=${event => { take([...event.target.files]); event.target.value = ''; }} />`}
        <${Dictation} text=${text} setText=${setText} disabled=${disabled} />
        ${attach?.unsupported && html`<span class="muted small">Attachments are not supported for ${attach.unsupported} yet.</span>`}
        ${children}</div>
      <div class="row">
        ${busy && onStop && html`<${Button} icon="stop" onClick=${onStop}>Stop<//>`}
        ${busy && onSendNow && html`<${Button} disabled=${!ready} onClick=${submitNow} title=${'Queue this message and send it now (Ctrl+Enter, or Cmd+Enter on a Mac). ' + (sendNowLabel === 'Send now' ? 'The agent reads it at its next step.' : 'The agent is stopped first.')}>${sendNowLabel}<//>`}
        <${Button} kind="primary" icon="send" disabled=${!ready} onClick=${submit}>${busy ? 'Queue' : sendLabel}<//>
      </div>
    </div>
  </div>`;
}
