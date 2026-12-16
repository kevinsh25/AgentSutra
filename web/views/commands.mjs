import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';

// The commands panel: a line a person types runs in the session's folder through their shell, and its output
// is shown as it arrives. It is not a terminal: nothing is read from the keyboard while a command runs.
// The only text that can be run is what is typed into the box here. Output is shown as text, never as markup,
// and nothing on this page fills the box except the person's own earlier lines, recalled with the arrow keys.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/commands.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/commands.css' }));

const LABEL = { running: 'Running', exited: 'Exited 0', failed: 'Failed', stopped: 'Stopped', error: 'Did not start' };
const KIND = { running: 'chip-warn', exited: 'chip-ok', failed: 'chip-bad', stopped: 'chip-warn', error: 'chip-bad' };
const seconds = ms => ms < 10000 ? (ms / 1000).toFixed(1) + ' s' : ms < 60000 ? Math.round(ms / 1000) + ' s' : Math.floor(ms / 60000) + ' min ' + Math.round(ms % 60000 / 1000) + ' s';

function Entry({ entry, clock }) {
  const end = entry.finishedAt || clock;
  const status = entry.status === 'failed' ? 'Exit ' + entry.exitCode : LABEL[entry.status] || entry.status;
  return html`<li class="cmd-entry">
    <div class="cmd-head"><code class="cmd-line mono">${entry.line}</code>
      <span class=${'chip ' + (KIND[entry.status] || '')}>${entry.status === 'running' && html`<span class="spinner" />`}${status}</span>
      <span class="muted small">${seconds(Math.max(0, end - entry.startedAt))}</span></div>
    ${entry.output ? html`<pre class="cmd-out mono" tabindex="0" aria-label=${'Output of ' + entry.line}>${entry.output}</pre>`
      : entry.status !== 'running' && html`<p class="muted small cmd-none">No output.</p>`}
    ${entry.cut && html`<p class="muted small cmd-none">Only the end of the output is kept.</p>`}
  </li>`;
}

export function CommandsButton({ open, onClick }) {
  const device = useStore(s => s.remote?.device);   // a paired phone cannot run commands; the server refuses it too
  return device ? null : html`<${Button} size="sm" icon="terminal" kind=${open ? 'active' : 'default'} onClick=${onClick} aria-pressed=${open} aria-label="Commands" title="Commands"><span class="cmd-label">Commands</span><//>`;
}

export function CommandsPanel({ session, onClose }) {
  const device = useStore(s => s.remote?.device);
  const live = useStore(s => s.commands[session.id]);
  const [data, setData] = useState({ running: null, history: [] });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [clock, setClock] = useState(Date.now());
  const [recall, setRecall] = useState(-1);
  const log = useRef(), input = useRef(), stick = useRef(true);
  const load = () => api('GET', 'sessions/' + session.id + '/commands').then(setData, () => {});
  useEffect(() => { setData({ running: null, history: [] }); load(); }, [session.id]);
  useEffect(() => {
    if (!live) return;
    if (live.status === 'running') setData(current => ({ ...current, running: live }));
    else { setData(current => current.running?.id === live.id ? { ...current, running: null } : current); load(); }
  }, [live]);
  const running = data.running;
  useEffect(() => {   // the clock, and a fallback if the event stream is down
    if (!running) return;
    const timer = setInterval(() => { setClock(Date.now()); if (document.visibilityState === 'visible') load(); }, 1000);
    return () => clearInterval(timer);
  }, [running?.id]);
  useEffect(() => { if (stick.current && log.current) log.current.scrollTop = log.current.scrollHeight; }, [data]);
  if (device) return null;

  const lines = data.history.map(entry => entry.line);
  const run = async event => {
    event.preventDefault();
    if (!text.trim() || running || busy) return;
    setBusy(true);
    const ok = await attempt(() => api('POST', 'sessions/' + session.id + '/commands', { command: text }));
    setBusy(false);
    if (ok) { setText(''); setRecall(-1); stick.current = true; load(); }
    input.current?.focus();
  };
  const stop = async () => { setBusy(true); const result = await attempt(() => api('DELETE', 'sessions/' + session.id + '/commands')); setBusy(false); if (result) setData(result); };
  const key = event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const next = event.key === 'ArrowUp' ? Math.min(recall + 1, lines.length - 1) : recall - 1;
    setRecall(next);
    setText(next < 0 ? '' : lines[lines.length - 1 - next] ?? '');
  };
  const entries = running ? [...data.history.filter(entry => entry.id !== running.id), running] : data.history;
  return html`<section class="cmd-panel" aria-label="Commands">
    <header class="cmd-bar"><h2>Commands</h2>
      <span class="muted small cmd-help">Runs in ${session.worktree ? 'this session\'s worktree' : 'the project folder'} through your own shell, as you, with no sandbox. Not interactive: input is closed and there is no terminal, so a program that asks a question will fail or exit.</span>
      <span class="spacer" /><button class="icon-btn" onClick=${onClose} aria-label="Close the commands panel"><${Icon} name="x" size=${15} /></button></header>
    <div class="cmd-log" ref=${log} role="log" aria-live="off" tabindex="0" aria-label="Command history"
      onScroll=${() => { const box = log.current; stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40; }}>
      ${entries.length ? html`<ol class="cmd-list">${entries.map(entry => html`<${Entry} key=${entry.id} entry=${entry} clock=${clock} />`)}</ol>`
        : html`<p class="muted small cmd-none">Nothing has been run in this session yet. The last 20 commands are kept here, with the end of their output.</p>`}
    </div>
    <form class="cmd-form" onSubmit=${run}>
      <span class="mono cmd-prompt" aria-hidden="true">$</span>
      <input ref=${input} class="input mono cmd-input" value=${text} onInput=${event => { setText(event.target.value); setRecall(-1); }} onKeyDown=${key}
        placeholder=${session.closed ? 'This session is closed' : 'git status'} aria-label="Command to run" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="4000" disabled=${session.closed} />
      ${running ? html`<${Button} icon="stop" busy=${busy} onClick=${stop}>Stop<//>`
        : html`<${Button} type="submit" kind="primary" icon="play" busy=${busy} disabled=${!text.trim() || session.closed}>Run<//>`}
    </form>
  </section>`;
}
