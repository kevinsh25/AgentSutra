import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';

// The terminal panel: a real shell in the session's folder, drawn by xterm.js (web/vendor/xterm.mjs).
// Only keys typed into this panel reach it. Output arrives as a stream of base64 bytes, input and size changes go out as POSTs.
// Nothing here writes to a terminal from anywhere else: not a link, not the transcript, not text an agent wrote.
if (typeof document !== 'undefined') for (const href of ['/vendor/xterm.css', '/terminal.css']) if (!document.querySelector('link[href="' + href + '"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href }));

let xterm;   // loaded the first time a terminal opens
const loadXterm = () => xterm ??= Promise.all([import('/vendor/xterm.mjs'), import('/vendor/xterm-addon-fit.mjs')]).then(([a, b]) => ({ Terminal: a.Terminal, FitAddon: b.FitAddon }));
const decode = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
const mac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.userAgentData?.platform || navigator.platform || '');

export function TerminalButton({ open, onClick }) {
  const device = useStore(s => s.remote?.device);   // a paired phone has no terminal; the server refuses it too
  return device ? null : html`<${Button} id="terminal-button" size="sm" icon="terminal" kind=${open ? 'active' : 'default'} onClick=${onClick} aria-pressed=${open} aria-label="Terminal" title="Terminal"><span class="cmd-label">Terminal</span><//>`;
}

// One terminal: an xterm.js screen joined to one stream and the POSTs for its input and size.
function Screen({ session, terminal, active, onEnd }) {
  const box = useRef();
  const live = useRef({});
  useEffect(() => {
    let dead = false, source, observer, screen;
    const base = 'sessions/' + session.id + '/terminals/' + terminal.id;
    // Input is sent in order, in as few requests as possible: what is typed while one request is out goes in the next.
    let queue = [], sending = false;
    const flush = async () => {
      if (sending) return;
      sending = true;
      while (queue.length && !dead) {
        const { kind, text } = queue.shift();
        let merged = text;
        while (queue.length && queue[0].kind === kind && merged.length < 16000) merged += queue.shift().text;
        try { await api('POST', base + '/input', { [kind]: merged }); } catch { /* the stream shows that it ended */ }
      }
      sending = false;
    };
    const type = (kind, text) => { queue.push({ kind, text }); flush(); };
    (async () => {
      const { Terminal, FitAddon } = await loadXterm();
      if (dead) return;
      const style = getComputedStyle(document.documentElement);
      const fit = new FitAddon();
      screen = new Terminal({
        cursorBlink: true, scrollback: 5000, fontSize: 13, fontFamily: style.getPropertyValue('--mono').trim() || 'monospace', allowProposedApi: false,
        theme: { background: style.getPropertyValue('--bg').trim(), foreground: style.getPropertyValue('--text').trim(), cursor: style.getPropertyValue('--accent').trim(), selectionBackground: 'rgba(120,140,160,.45)' },
        // A terminal can be told to change the window title or to answer with text; the panel allows neither beyond what xterm does by default.
        screenReaderMode: false
      });
      screen.loadAddon(fit);
      screen.open(box.current);
      // Ctrl+C copies when something is selected and is the interrupt key otherwise; on a Mac, Cmd+C copies as usual.
      screen.attachCustomKeyEventHandler(event => !(event.type === 'keydown' && event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'c' && screen.hasSelection()));
      screen.onData(data => type('data', data));
      screen.onBinary(data => type('bin', data));
      let sent = '';
      const resize = () => {
        if (dead || !box.current?.offsetWidth) return;
        try { fit.fit(); } catch { return; }
        const size = screen.rows + 'x' + screen.cols;
        if (size !== sent && terminal.resizable) { sent = size; api('POST', base + '/resize', { rows: screen.rows, cols: screen.cols }).catch(() => { sent = ''; }); }
      };
      live.current = { focus: () => screen.focus(), resize, screen };
      let timer;
      observer = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(resize, 60); });
      observer.observe(box.current);
      resize();
      source = new EventSource('/api/' + base + '/stream');
      source.onmessage = event => { try { screen.write(decode(event.data)); } catch { /* a damaged frame is skipped */ } };
      source.addEventListener('reset', () => screen.reset());
      source.addEventListener('end', event => {
        source.close();
        let code = null; try { code = JSON.parse(event.data).code; } catch { /* no code */ }
        screen.write('\r\n\x1b[2m[The shell ended' + (code === null ? '' : ' with exit code ' + code) + '. Open a new terminal to go on.]\x1b[0m\r\n');
        onEnd(terminal.id);
      });
      source.onerror = () => { if (source.readyState === EventSource.CLOSED && !dead) { screen.write('\r\n\x1b[2m[The connection was lost. Close this terminal and open a new one.]\x1b[0m\r\n'); onEnd(terminal.id); } };
      screen.focus();
    })();
    return () => { dead = true; observer?.disconnect(); source?.close(); screen?.dispose(); live.current = {}; };
  }, [terminal.id]);
  useEffect(() => { if (active) { live.current.resize?.(); live.current.focus?.(); } }, [active]);
  // While this screen has focus the app's own shortcuts (Ctrl+K search, the slash key, Escape) stay out of it:
  // the event is stopped here, after xterm has used it and before it reaches the page's listeners.
  return html`<div class=${'term-screen' + (active ? '' : ' term-hidden')} ref=${box} role="group" aria-label="Terminal" onKeyDown=${event => event.stopPropagation()}
    onKeyUp=${event => event.stopPropagation()} />`;
}

export function TerminalPanel({ session, onClose }) {
  const device = useStore(s => s.remote?.device);
  const [info, setInfo] = useState(null);   // { mode, note, max, terminals }
  const [shown, setShown] = useState([]);
  const [current, setCurrent] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  const open = async () => {
    setBusy(true);
    const result = await attempt(() => api('POST', 'sessions/' + session.id + '/terminals', { rows: 24, cols: 80 }));
    setBusy(false);
    if (result) { setShown(list => [...list, result.terminal]); setCurrent(result.terminal.id); }
  };
  useEffect(() => {
    if (device || started.current) return;
    started.current = true;
    api('GET', 'sessions/' + session.id + '/terminals').then(async data => {
      setInfo(data);
      if (data.mode === 'none') return;
      const live = data.terminals.filter(term => term.status === 'running');
      if (live.length) { setShown(live); setCurrent(live[0].id); } else await open();
    }, failure => setError(failure.message));
  }, []);
  if (device) return null;
  const close = () => { onClose(); document.getElementById('terminal-button')?.focus(); };
  const end = id => setShown(list => list.map(term => term.id === id ? { ...term, status: 'ended' } : term));
  const closeOne = async id => {
    await attempt(() => api('DELETE', 'sessions/' + session.id + '/terminals/' + id)).catch(() => {});
    const rest = shown.filter(term => term.id !== id);
    setShown(rest);
    if (current === id) setCurrent(rest.at(-1)?.id || null);
    if (!rest.length) close();
  };
  const unavailable = info?.mode === 'none';
  return html`<section class="term-panel" aria-label="Terminal">
    <header class="term-bar"><h2>Terminal</h2>
      ${shown.map((term, index) => html`<span key=${term.id} class=${'term-tab' + (term.id === current ? ' on' : '')}>
        <button class="term-tab-main" onClick=${() => setCurrent(term.id)} aria-pressed=${term.id === current}>${index + 1}${term.status === 'ended' ? ' (ended)' : ''}</button>
        <button class="icon-btn term-tab-x" onClick=${() => closeOne(term.id)} aria-label=${'Close terminal ' + (index + 1)} title="Close this terminal"><${Icon} name="x" size=${12} /></button></span>`)}
      ${info && !unavailable && html`<${Button} size="sm" icon="plus" busy=${busy} disabled=${shown.filter(term => term.status !== 'ended').length >= info.max} onClick=${open} title=${'At most ' + info.max + ' terminals per session'}>New<//>`}
      <span class="muted small term-help">${unavailable ? '' : 'Your own shell in ' + (session.worktree ? 'this session\'s worktree' : 'the project folder') + ', as you, with no sandbox, even when the project has a sandbox for its commands. Keys go to the shell while this panel has focus.'}</span>
      <span class="spacer" /><button class="icon-btn" onClick=${close} aria-label="Close the terminal panel" title="Hide the panel (terminals keep running)"><${Icon} name="x" size=${15} /></button></header>
    ${error && html`<p class="notice notice-error term-note">${error}</p>`}
    ${unavailable && html`<p class="muted term-note">${info.note}</p>`}
    ${info && !unavailable && info.mode === 'script' && html`<p class="muted small term-note">${info.note}</p>`}
    <div class="term-body">${shown.map(term => html`<${Screen} key=${term.id} session=${session} terminal=${term} active=${term.id === current} onEnd=${end} />`)}</div>
  </section>`;
}
