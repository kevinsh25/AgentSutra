import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { useStore } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';
import { FRAME_SANDBOX, WIDTHS, previewPath, runningServer, serverOrigin } from '/preview-host.mjs';

// The Preview panel: the session's running server (an action that keeps running) shown in a frame. The page in the frame is written
// by an agent. It is shown from the other loopback name than the app (see preview-host.mjs), so it never receives the app's cookie
// and cannot reach the app; the frame is sandboxed without top navigation or popups. See docs/preview.md.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/preview.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/preview.css' }));

// The running server of this session, and where the browser reaches it. null when none runs, on a paired device (the port is on
// this computer), or when the app was opened under a name the frame cannot be kept apart from.
export function usePreviewTarget(session) {
  const device = useStore(s => s.remote?.device);
  if (device || !session || session.closed) return null;
  const server = runningServer(session);
  if (!server) return null;
  return { ...server, origin: serverOrigin(location.hostname, server.port) };
}

export function PreviewButton({ open, onClick }) {
  return html`<${Button} id="preview-button" size="sm" icon="globe" kind=${open ? 'active' : 'default'} onClick=${onClick} aria-pressed=${open} aria-label="Preview" title="Preview the running server"><span class="cmd-label">Preview</span><//>`;
}

export function PreviewPanel({ session, target, onClose }) {
  const [path, setPath] = useState('/');          // what the frame shows
  const [typed, setTyped] = useState('/');        // what the address bar holds
  const [error, setError] = useState('');
  const [width, setWidth] = useState('full');
  const [round, setRound] = useState(0);          // a new number makes a new frame: that is Reload
  useEffect(() => { setPath('/'); setTyped('/'); setError(''); setRound(0); }, [session.id, target.port]);
  const published = target.reach !== 'none';
  const origin = target.origin;
  const [down, setDown] = useState(false);     // nothing answered on the port: the frame would only show the browser's error page
  useEffect(() => {
    if (!origin || !published) return;
    const control = new AbortController(), timer = setTimeout(() => control.abort(), 5000);
    setDown(false);
    // An answer of any kind is fine (the reply is opaque); a refused connection or a name that does not resolve is an error. The app's
    // page policy allows this address and no other (core/preview.mjs).
    fetch(origin + '/', { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: control.signal }).then(() => clearTimeout(timer), () => { clearTimeout(timer); setDown(true); });
    return () => { clearTimeout(timer); control.abort(); };
  }, [origin, published, round, target.port]);
  const go = event => {
    event.preventDefault();
    const next = previewPath(typed, origin);
    if (typeof next !== 'string') { setError(next.error); return; }
    setError(''); setTyped(next); setPath(next); setRound(value => value + 1);
  };
  const close = () => { onClose(); document.getElementById('preview-button')?.focus(); };
  const px = WIDTHS.find(entry => entry.id === width)?.px;
  return html`<section class="preview-panel" aria-label="Preview">
    <header class="preview-bar"><h2>Preview</h2>
      <form class="preview-address" onSubmit=${go}>
        <span class="mono muted small preview-origin" title="The server's address. Only paths on this server can be shown.">${origin ? origin.replace('http://', '') : ''}</span>
        <input class="input input-sm mono" value=${typed} onInput=${event => setTyped(event.target.value)} aria-label="Path on the server" spellcheck="false" autocomplete="off" maxlength="2000" />
        <${Button} size="sm" type="submit">Go<//>
      </form>
      <div class="preview-widths" role="group" aria-label="Width">${WIDTHS.map(entry => html`<button type="button" key=${entry.id} class=${'btn btn-sm' + (width === entry.id ? ' btn-active' : '')} aria-pressed=${width === entry.id}
        title=${entry.px ? entry.label + ', ' + entry.px + ' pixels wide' : 'The whole panel'} onClick=${() => setWidth(entry.id)}>${entry.label}</button>`)}</div>
      <${Button} size="sm" icon="refresh" disabled=${!published || !origin} onClick=${() => setRound(value => value + 1)} title="Load the page again">Reload<//>
      ${published && origin && html`<a class="btn btn-sm" href=${origin + path} target="_blank" rel="noopener noreferrer" title="Opens this page in your browser, on its own address">Open in browser</a>`}
      <button class="icon-btn" onClick=${close} aria-label="Close the preview"><${Icon} name="x" size=${15} /></button>
    </header>
    ${error && html`<p class="preview-note" role="alert">${error}</p>`}
    ${down && html`<p class="preview-note" role="status" id="preview-down">Nothing answered at ${origin}. The program must listen on port ${target.port}, on 127.0.0.1 or on all addresses, and one that listens only on [::1] may not be reached under this name. Some browsers (Safari, for one) do not open names ending in .localhost; Open in browser will not work there either. Read the program's output in the strip above, then press Reload.</p>`}
    ${!origin ? html`<p class="preview-note muted">The preview needs the app to be open at http://127.0.0.1 (or [::1]), so that the page can be shown under a name that holds none of the app's cookies. It is not offered when the app is open at localhost or over a tunnel. Open the app at the address it printed at startup.</p>`
      : !published ? html`<p class="preview-note muted">This project's sandbox has no network, so the server's port is not published and cannot be reached from this computer. Turn the sandbox's network on in the project's sandbox settings, then start the action again.</p>`
      : html`<div class="preview-stage"><iframe key=${round} class="preview-frame" title="Preview of the running server" src=${origin + path} sandbox=${FRAME_SANDBOX} referrerpolicy="no-referrer" allow="" style=${px ? 'width:' + px + 'px' : ''}></iframe></div>`}
    <p class="preview-note muted small">The page is written by the agent or your own project and runs with scripts, in a frame that cannot reach this app. It shows ${origin ? origin.replace('http://', '') : 'the server'}, on this computer only. The browser keeps what a page stores under a port (cookies, local storage, service workers), so a later session that gets the same port can see it; the app avoids reusing a port of the same project when it can. Picking an element to send to the agent is not offered.</p>
  </section>`;
}
