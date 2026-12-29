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
const POLL_MS = 3000;   // only a fallback for a missed event, and it asks for the running entry alone
export const seconds = ms => {
  if (ms < 9950) return (ms / 1000).toFixed(1) + ' s';
  const total = Math.round(ms / 1000);   // whole seconds first, so 59.6 s cannot print as "0 min 60 s"
  return total < 60 ? total + ' s' : Math.floor(total / 60) + ' min ' + total % 60 + ' s';
};
const statusText = entry => entry.status === 'failed' ? (entry.signal ? 'Killed (' + entry.signal + ')' : entry.exitCode === null || entry.exitCode === undefined ? 'Failed' : 'Exit ' + entry.exitCode) : LABEL[entry.status] || entry.status;

function Entry({ entry, clock }) {
  const end = entry.finishedAt || clock;
  const status = statusText(entry);
  return html`<li class="cmd-entry">
    <div class="cmd-head"><code class="cmd-line mono">${entry.line}</code>
      <span class=${'chip ' + (KIND[entry.status] || '')}>${entry.status === 'running' && html`<span class="spinner" />`}${status}</span>
      <span class="muted small">${seconds(Math.max(0, end - entry.startedAt))}</span>${entry.image && html`<span class="muted small">ran in ${entry.image}</span>`}${entry.note && html`<span class="muted small">${entry.note}</span>`}</div>
    ${entry.output ? html`<pre class="cmd-out mono" tabindex="0" aria-label=${'Output of ' + entry.line}>${entry.output}</pre>`
      : entry.status !== 'running' && html`<p class="muted small cmd-none">No output.</p>`}
    ${entry.cut && html`<p class="muted small cmd-none">Only the end of the output is kept.</p>`}
  </li>`;
}

export function CommandsButton({ open, onClick }) {
  const device = useStore(s => s.remote?.device);   // a paired phone cannot run commands; the server refuses it too
  return device ? null : html`<${Button} id="commands-button" size="sm" icon="terminal" kind=${open ? 'active' : 'default'} onClick=${onClick} aria-pressed=${open} aria-label="Commands" title="Commands"><span class="cmd-label">Commands</span><//>`;
}

export function CommandsPanel({ session, onClose }) {
  const device = useStore(s => s.remote?.device);
  const boxed = useStore(s => s.projects.find(project => project.id === session.projectId)?.sandbox);
  const live = useStore(s => s.commands[session.id]);
  const [data, setData] = useState({ running: null, history: [], recall: [] });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [clock, setClock] = useState(Date.now());
  const [recall, setRecall] = useState(-1);
  const log = useRef(), input = useRef(), stick = useRef(true);
  const draft = useRef('');          // what was typed before the arrow keys started recalling
  const eventAt = useRef(0);         // when the last command event arrived: a poll reply asked for earlier is out of date
  const ended = useRef(new Set());   // commands known to have finished: nothing flips them back to Running
  const first = useRef(live);        // the event already in the store when the panel opened is not news
  const load = () => api('GET', 'sessions/' + session.id + '/commands').then(setData, () => {});
  const poll = () => {
    const sent = Date.now();
    api('GET', 'sessions/' + session.id + '/commands?running=1').then(({ running }) => {
      if (eventAt.current >= sent || (running && ended.current.has(running.id))) return;
      setData(current => ({ ...current, running }));
    }, () => {});
  };
  useEffect(() => { setData({ running: null, history: [], recall: [] }); setRecall(-1); first.current = live; ended.current = new Set(); load(); }, [session.id]);
  useEffect(() => {
    if (!live || live === first.current) return;
    eventAt.current = Date.now();
    if (live.status === 'running') { if (!ended.current.has(live.id)) setData(current => ({ ...current, running: live })); }
    else { ended.current.add(live.id); setData(current => current.running?.id === live.id ? { ...current, running: null } : current); load(); }
  }, [live]);
  const running = data.running;
  useEffect(() => {   // the clock, and a fallback if the event stream is down
    if (!running) return;
    const tick = setInterval(() => setClock(Date.now()), 1000);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') poll(); }, POLL_MS);
    return () => { clearInterval(tick); clearInterval(timer); };
  }, [running?.id]);
  useEffect(() => { if (stick.current && log.current) log.current.scrollTop = log.current.scrollHeight; }, [data]);
  if (device) return null;

  // Only lines typed into this panel since the app started are offered again; the server never offers anything it read from disk.
  const lines = data.recall || [];
  const close = () => { onClose(); document.getElementById('commands-button')?.focus(); };
  const run = async event => {
    event.preventDefault();
    if (!text.trim() || running || busy) return;
    setBusy(true);
    const ok = await attempt(() => api('POST', 'sessions/' + session.id + '/commands', { command: text }));
    setBusy(false);
    if (ok) {
      setText(''); setRecall(-1); stick.current = true;
      if (ok.run && !ended.current.has(ok.run.id)) setData(current => current.running ? current : { ...current, running: ok.run });
    }
    input.current?.focus();
  };
  const stop = async () => { setBusy(true); const result = await attempt(() => api('DELETE', 'sessions/' + session.id + '/commands')); setBusy(false); if (result) setData(current => ({ ...current, ...result })); };
  const key = event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (event.key === 'ArrowUp' ? !lines.length : recall < 0) return;   // nothing to recall: the typed text stays as it is
    event.preventDefault();
    if (event.key === 'ArrowUp') {
      if (recall < 0) draft.current = text;
      const next = Math.min(recall + 1, lines.length - 1);
      setRecall(next); setText(lines[lines.length - 1 - next]);
    } else if (recall === 0) { setRecall(-1); setText(draft.current); }
    else { setRecall(recall - 1); setText(lines[lines.length - recall]); }
  };
  const entries = running ? [...data.history.filter(entry => entry.id !== running.id), running] : data.history;
  return html`<section class="cmd-panel" aria-label="Commands">
    <header class="cmd-bar"><h2>Commands</h2>
      <span class="muted small cmd-help">Runs in ${session.worktree ? 'this session\'s worktree' : 'the project folder'} ${boxed ? 'in a container made from ' + boxed.image + ' (' + (boxed.network === 'on' ? 'network on' : 'no network') + '). The terminal is not sandboxed' : 'through your own shell, as you, with no sandbox'}. Not interactive: input is closed and there is no terminal, so a program that asks a question will fail or exit.</span>
      <span class="spacer" /><button class="icon-btn" onClick=${close} aria-label="Close the commands panel"><${Icon} name="x" size=${15} /></button></header>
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
