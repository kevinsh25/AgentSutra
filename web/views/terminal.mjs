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
const INPUT_PIECE = 16 * 1024;   // bytes in one input request; the server takes at most 64 KB
const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const BREAKOUT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;   // controls other than tab, line feed and carriage return; this takes ESC, so \x1b[201~ cannot end a bracketed paste

// Splits text into pieces of at most `max` UTF-8 bytes (`bin` text is one byte per character), never inside a character.
export function splitInput(text, kind = 'data', max = INPUT_PIECE) {
  if (kind === 'bin') { const out = []; for (let at = 0; at < text.length; at += max) out.push(text.slice(at, at + max)); return out; }
  const out = []; let piece = '', bytes = 0;
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (bytes + size > max) { out.push(piece); piece = ''; bytes = 0; }
    piece += char; bytes += size;
  }
  if (piece) out.push(piece);
  return out;
}
const size = (kind, text) => kind === 'bin' ? text.length : encoder.encode(text).length;

// xterm.js answers some of what a program prints (what kind of terminal this is, the cursor position, the colours,
// the window size) by sending text back "as if typed". Output can be text an agent wrote, so these questions are
// removed before the emulator sees them: nothing is answered, and nothing reaches the shell that the person did not type.
// The list covers every place xterm.js 6.0 answers (see docs/terminal.md).
const ASKS = [
  { final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' },                 // device attributes
  { final: 'n' }, { prefix: '?', final: 'n' },                                                // status reports, cursor position
  { final: 'x' }, { final: 't' },                                                             // terminal parameters, window reports
  { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' },        // mode queries
  { prefix: '?', final: 'u' }, { prefix: '>', final: 'u' }, { prefix: '<', final: 'u' }, { prefix: '=', final: 'u' }   // keyboard protocol
];
const ASKING = /(^|;)\?(;|$)/;   // a colour sequence that asks for a colour has a ? where the colour would be
export function silence(parser) {
  for (const id of ASKS) parser.registerCsiHandler(id, () => true);
  for (const id of [4, 5, 10, 11, 12, 17, 19]) parser.registerOscHandler(id, data => ASKING.test(data));   // false: setting a colour still works
  parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true);                  // DECRQSS
  parser.registerDcsHandler({ intermediates: '+', final: 'q' }, () => true);                  // XTGETTCAP
}

const mac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.userAgentData?.platform || navigator.platform || '');

export function TerminalButton({ open, onClick }) {
  const device = useStore(s => s.remote?.device);   // a paired phone has no terminal; the server refuses it too
  return device ? null : html`<${Button} id="terminal-button" size="sm" icon="terminal" kind=${open ? 'active' : 'default'} onClick=${onClick} aria-pressed=${open} aria-label="Terminal" title="Terminal"><span class="cmd-label">Terminal</span><//>`;
}

// One terminal: an xterm.js screen joined to one stream and the POSTs for its input and size.
function Screen({ session, terminal, active, onEnd, onProblem }) {
  const box = useRef();
  const live = useRef({});
  useEffect(() => {
    let dead = false, source, observer, screen;
    const base = 'sessions/' + session.id + '/terminals/' + terminal.id;
    // Input is sent in order, in as few requests as possible: what is typed while one request is out goes in the next,
    // up to 16 KB. A larger paste is cut into pieces of at most that size, in order. If a piece cannot be delivered the
    // rest is dropped (so the shell does not get text with a hole in it) and the panel says so.
    let queue = [], sending = false;
    const flush = async () => {
      if (sending) return;
      sending = true;
      while (queue.length && !dead) {
        const { kind, text } = queue.shift();
        let merged = text, bytes = size(kind, text);
        while (queue.length && queue[0].kind === kind && bytes + size(kind, queue[0].text) <= INPUT_PIECE) { const next = queue.shift().text; merged += next; bytes += size(kind, next); }
        try { await api('POST', base + '/input', { [kind]: merged }); onProblem(''); }
        catch (failure) { queue = []; if (!dead) onProblem('Some of what you typed or pasted was not delivered: ' + (failure?.message || 'the server did not answer') + ' Check the terminal before you press Enter.'); }
      }
      sending = false;
    };
    const type = (kind, text) => { for (const piece of splitInput(text, kind)) queue.push({ kind, text: piece }); flush(); };
    (async () => {
      const { Terminal, FitAddon } = await loadXterm();
      if (dead) return;
      const style = getComputedStyle(document.documentElement);
      const fit = new FitAddon();
      screen = new Terminal({
        cursorBlink: true, scrollback: 5000, fontSize: 13, fontFamily: style.getPropertyValue('--mono').trim() || 'monospace', allowProposedApi: false,
        theme: { background: style.getPropertyValue('--bg').trim(), foreground: style.getPropertyValue('--text').trim(), cursor: style.getPropertyValue('--accent').trim(), selectionBackground: 'rgba(120,140,160,.45)' },
        // A terminal can be told to change the window title or to answer with text; the panel allows neither beyond what xterm does by default.
        screenReaderMode: false, windowOptions: {}, ignoreBracketedPasteMode: false
      });
      screen.loadAddon(fit);
      screen.open(box.current);
      // Ctrl+C copies when something is selected and is the interrupt key otherwise; on a Mac, Cmd+C copies as usual.
      screen.attachCustomKeyEventHandler(event => !(event.type === 'keydown' && event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'c' && screen.hasSelection()));
      silence(screen.parser);
      // Second line of defence: xterm.js tells (onUserInput) when a key, a paste or a mouse action caused the data it is about
      // to send. Anything else is an answer the emulator made up, and is dropped. Focus reports are the person moving
      // focus and are the only other thing let through.
      let byPerson = false;
      const core = screen._core?.coreService;
      if (core?.onUserInput) core.onUserInput(() => { byPerson = true; });
      screen.onData(data => {
        const ok = byPerson || !core?.onUserInput || data === '\x1b[I' || data === '\x1b[O';
        byPerson = false;
        if (ok) type('data', data);
      });
      screen.onBinary(data => type('bin', data));
      // Paste is taken over: the text is cleaned of control characters (so it cannot contain the end-of-paste mark of a
      // bracketed paste and run what follows as typed) and handed to xterm.js, which wraps it when the program asked.
      const paste = event => {
        const text = event.clipboardData?.getData('text/plain');
        event.preventDefault(); event.stopPropagation();
        if (text) screen.paste(text.replace(BREAKOUT, ''));
      };
      box.current.addEventListener('paste', paste, true);
      live.current.unpaste = () => box.current?.removeEventListener('paste', paste, true);
      let sent = '';
      const resize = () => {
        if (dead || !box.current?.offsetWidth) return;
        try { fit.fit(); } catch { return; }
        const size = screen.rows + 'x' + screen.cols;
        if (size !== sent && terminal.resizable) { sent = size; api('POST', base + '/resize', { rows: screen.rows, cols: screen.cols }).catch(() => { sent = ''; }); }
      };
      live.current = { ...live.current, focus: () => screen.focus(), resize, screen };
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
        // Mouse, focus and paste reporting stay on in the emulator when a program ends without turning them off. Turned off here, in the emulator only.
        screen.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?2004l');
        screen.write('\r\n\x1b[2m[The shell ended' + (code === null ? '' : ' with exit code ' + code) + '. Open a new terminal to go on.]\x1b[0m\r\n');
        onEnd(terminal.id);
      });
      source.onerror = () => { if (source.readyState === EventSource.CLOSED && !dead) { screen.write('\r\n\x1b[2m[The connection was lost. Close this terminal and open a new one.]\x1b[0m\r\n'); onEnd(terminal.id); } };
      screen.focus();
    })();
    return () => { dead = true; live.current.unpaste?.(); observer?.disconnect(); source?.close(); screen?.dispose(); live.current = {}; };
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
  const [problem, setProblem] = useState('');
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
    ${problem && html`<p class="notice notice-error term-note" role="alert">${problem}</p>`}
    ${unavailable && html`<p class="muted term-note">${info.note}</p>`}
    ${info && !unavailable && info.mode === 'script' && html`<p class="muted small term-note">${info.note}</p>`}
    <div class="term-body">${shown.map(term => html`<${Screen} key=${term.id} session=${session} terminal=${term} active=${term.id === current} onEnd=${end} onProblem=${setProblem} />`)}</div>
  </section>`;
}
