import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { useStore } from '/store.mjs';

const ICONS = {
  plus: 'M12 5v14M5 12h14',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  x: 'M6 6l12 12M18 6L6 18',
  chevron: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  terminal: 'M5 8l4 4-4 4M12 16h7',
  file: 'M7 3h7l4 4v14H7zM14 3v4h4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4',
  globe: 'M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  plug: 'M9 3v5M15 3v5M7 8h10v3a5 5 0 01-10 0zM12 16v5',
  bot: 'M6 9h12v9H6zM12 9V5M9.5 13v1.5M14.5 13v1.5M3 13v2M21 13v2',
  clock: 'M12 4a8 8 0 100 16 8 8 0 000-16zM12 8v4l3 2',
  gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1',
  branch: 'M7 4v16M7 8a4 4 0 004 4h2a4 4 0 014 4M17 4a2 2 0 100 4 2 2 0 000-4zM7 2a2 2 0 100 4 2 2 0 000-4zM7 18a2 2 0 100 4 2 2 0 000-4z',
  stop: 'M7 7h10v10H7z',
  send: 'M12 19V5M6 11l6-6 6 6',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  folder: 'M3 7h6l2 2h10v10H3z',
  diff: 'M8 4v8M4 8h8M12 18h8M6 20L18 4',
  dots: 'M6 12h.01M12 12h.01M18 12h.01',
  columns: 'M4 5h7v14H4zM13 5h7v14h-7z',
  menu: 'M4 7h16M4 12h16M4 17h16',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
  brain: 'M12 5a3.5 3.5 0 00-6.5 1.8A3.5 3.5 0 004 13a3.5 3.5 0 004.5 5.5A3.5 3.5 0 0012 19zM12 5a3.5 3.5 0 016.5 1.8A3.5 3.5 0 0120 13a3.5 3.5 0 01-4.5 5.5A3.5 3.5 0 0112 19zM12 5v14',
  refresh: 'M20 11a8 8 0 00-14.5-4M4 4v4h4M4 13a8 8 0 0014.5 4M20 20v-4h-4',
  copy: 'M9 9h10v11H9zM5 15V4h10',
  play: 'M8 5l11 7-11 7z',
  shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z',
  alert: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  list: 'M8 7h12M8 12h12M8 17h12M4 7h.01M4 12h.01M4 17h.01',
  archive: 'M4 5h16v4H4zM6 9v10h12V9M10 13h4',
  paperclip: 'M20 11.5l-8 8a5 5 0 01-7-7l8.5-8.5a3.5 3.5 0 015 5L10 17.5a2 2 0 01-3-3l7.5-7.5',
  mic: 'M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3zM6 11a6 6 0 0012 0M12 17v4M9 21h6',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14'
};
export function Icon({ name, size = 16, class: cls = '' }) {
  return html`<svg class=${'icon ' + cls} width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${ICONS[name] || ''} /></svg>`;
}

export function Button({ kind = 'default', size = '', icon, busy, children, class: cls = '', ...rest }) {
  return html`<button type="button" class=${'btn btn-' + kind + (size ? ' btn-' + size : '') + ' ' + cls} disabled=${rest.disabled || busy} ...${rest}>
    ${busy ? html`<span class="spinner" />` : icon ? html`<${Icon} name=${icon} size=${size === 'sm' ? 14 : 16} />` : null}${children}</button>`;
}

const HUES = { claude: 22, codex: 205, gemini: 262, opencode: 150, goose: 45, hermes: 330, sutra: 172, demo: 215 };
export function providerHue(id) {
  if (HUES[id] !== undefined) return HUES[id];
  let hash = 0;
  for (const char of String(id)) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}
export function ProviderMark({ id, label, size = 18 }) {
  const text = (label || id || '?').replace(/[^A-Za-z]/g, '').slice(0, 2);
  return html`<span class="mark" style=${{ '--hue': providerHue(id), width: size + 'px', height: size + 'px', fontSize: Math.round(size * 0.5) + 'px' }}
    title=${label || id}>${text.charAt(0).toUpperCase() + text.charAt(1).toLowerCase()}</span>`;
}
export function useProvider(id) {
  const providers = useStore(s => s.providers);
  return providers.find(provider => provider.id === id) || { id, label: id, available: false };
}

const STATUS_LABEL = { running: 'Working', waiting: 'Needs you', error: 'Stopped on an error', idle: 'Idle' };
export function StatusDot({ status, unread }) {
  const kind = status === 'idle' && unread ? 'unread' : status;
  return html`<span class=${'dot dot-' + kind} title=${kind === 'unread' ? 'Finished, not viewed yet' : STATUS_LABEL[status] || status} />`;
}

export const MODES = [
  { id: 'ask', label: 'Ask first', hint: 'Approve each edit and command' },
  { id: 'auto-edit', label: 'Auto-edit', hint: 'Edits run freely, commands ask' },
  { id: 'plan', label: 'Plan only', hint: 'Read and plan, change nothing' },
  { id: 'full', label: 'Full access', hint: 'No approval prompts' }
];
export function ModeSelect({ value, onChange, disabled }) {
  return html`<label class="select" title=${MODES.find(mode => mode.id === value)?.hint}>
    <${Icon} name="shield" size=${14} />
    <select value=${value} disabled=${disabled} onChange=${event => onChange(event.target.value)} aria-label="Permission mode">
      ${MODES.map(mode => html`<option value=${mode.id}>${mode.label}</option>`)}
    </select></label>`;
}

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';
const tabbable = root => [...root.querySelectorAll(FOCUSABLE)].filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);

export function Modal({ title, onClose, children, wide }) {
  const ref = useRef();
  useEffect(() => {
    const opener = document.activeElement;
    const key = event => {
      if (event.key === 'Escape') return onClose();
      if (event.key !== 'Tab' || !ref.current) return;
      // Keep Tab inside the dialog: wrap at the ends, and pull focus back if it ever sits outside.
      const list = tabbable(ref.current);
      if (!list.length) { event.preventDefault(); ref.current.focus(); return; }
      const first = list[0], last = list[list.length - 1], at = document.activeElement;
      if (!ref.current.contains(at) || (event.shiftKey && at === first) || (!event.shiftKey && at === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    addEventListener('keydown', key);
    (ref.current?.querySelector('input, textarea, select, button.btn-primary') || ref.current)?.focus();
    return () => { removeEventListener('keydown', key); if (opener?.isConnected) opener.focus?.(); };
  }, []);
  return html`<div class="overlay" onMouseDown=${event => { if (event.target === event.currentTarget) onClose(); }}>
    <div class=${'modal' + (wide ? ' modal-wide' : '')} role="dialog" aria-modal="true" aria-label=${title} tabindex="-1" ref=${ref}>
      <header><h2>${title}</h2><button class="icon-btn" onClick=${onClose} aria-label="Close"><${Icon} name="x" /></button></header>
      ${children}
    </div></div>`;
}

export function Confirm({ title, body, action, danger, onConfirm, onClose }) {
  const [busy, setBusy] = useState(false);
  return html`<${Modal} title=${title} onClose=${onClose}>
    <div class="modal-body"><p>${body}</p></div>
    <footer><${Button} onClick=${onClose}>Cancel<//>
      <${Button} kind=${danger ? 'danger' : 'primary'} busy=${busy} onClick=${async () => { setBusy(true); await onConfirm(); setBusy(false); onClose(); }}>${action}<//></footer>
  <//>`;
}

export function Toasts() {
  const toasts = useStore(s => s.toasts);
  return html`<div class="toasts" role="status" aria-live="polite">${toasts.map(entry =>
    html`<div key=${entry.id} class=${'toast toast-' + entry.kind}>${entry.text}</div>`)}</div>`;
}

export function Empty({ icon, title, children }) {
  return html`<div class="empty">${icon && html`<${Icon} name=${icon} size=${28} />`}<h3>${title}</h3><div>${children}</div></div>`;
}

export function ago(ts) {
  const seconds = Math.max(0, (Date.now() - ts) / 1000);
  if (seconds < 60) return 'now';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h';
  if (seconds < 86400 * 30) return Math.floor(seconds / 86400) + 'd';
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
export function tokens(count) {
  if (!count) return '0';
  if (count < 1000) return String(count);
  if (count < 1e6) return (count / 1000).toFixed(count < 10000 ? 1 : 0) + 'k';
  return (count / 1e6).toFixed(1) + 'M';
}
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// Folder browser used when adding a project.
export function FolderPicker({ start, onPick, onClose }) {
  const [listing, setListing] = useState(null);
  const [path, setPath] = useState(start || '');
  const [error, setError] = useState('');
  const load = async target => {
    try {
      const response = await fetch('/api/fs?path=' + encodeURIComponent(target || ''));
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setListing(data); setPath(data.path); setError('');
    } catch (problem) { setError(problem.message); }
  };
  useEffect(() => { load(start); }, []);
  const join = name => listing.path + (listing.path.endsWith(listing.separator) ? '' : listing.separator) + name;
  return html`<${Modal} title="Add a project folder" onClose=${onClose}>
    <div class="modal-body">
      <form class="row" onSubmit=${event => { event.preventDefault(); load(path); }}>
        <input class="input mono" value=${path} onInput=${event => setPath(event.target.value)} placeholder="/path/to/project" aria-label="Folder path" />
        <${Button} type="submit">Go<//>
      </form>
      ${error && html`<p class="field-error">${error}</p>`}
      <div class="folders">
        ${listing?.parent && html`<button class="folder" onClick=${() => load(listing.parent)}><${Icon} name="folder" /> ..</button>`}
        ${listing?.folders.map(name => html`<button key=${name} class="folder" onClick=${() => load(join(name))}><${Icon} name="folder" /> ${name}</button>`)}
        ${listing && !listing.folders.length && html`<p class="muted pad">No folders inside.</p>`}
      </div>
    </div>
    <footer><${Button} onClick=${onClose}>Cancel<//>
      <${Button} kind="primary" disabled=${!listing} onClick=${() => onPick(listing.path)}>Use this folder<//></footer>
  <//>`;
}
