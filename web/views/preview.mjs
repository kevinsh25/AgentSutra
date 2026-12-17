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
    ${!origin ? html`<p class="preview-note muted">The preview needs the app to be open at http://127.0.0.1 or http://localhost, so that the page can be shown from the other name and kept apart from the app. Open the app at the address it printed at startup.</p>`
      : !published ? html`<p class="preview-note muted">This project's sandbox has no network, so the server's port is not published and cannot be reached from this computer. Turn the sandbox's network on in the project's sandbox settings, then start the action again.</p>`
      : html`<div class="preview-stage"><iframe key=${round} class="preview-frame" title="Preview of the running server" src=${origin + path} sandbox=${FRAME_SANDBOX} referrerpolicy="no-referrer" allow="" style=${px ? 'width:' + px + 'px' : ''}></iframe></div>`}
    <p class="preview-note muted small">The page is written by the agent or your own project and runs with scripts, in a frame that cannot reach this app. It shows ${origin ? origin.replace('http://', '') : 'the server'}; it is on this computer only. Picking an element to send to the agent is not offered.</p>
  </section>`;
}
