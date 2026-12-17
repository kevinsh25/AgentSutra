import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, useStore } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';
import { MarkdownView, ViewSwitch, canRender, isMarkdown } from '/views/file-preview.mjs';

// The files panel: a read-only tree of the session's folder, loaded one folder at a time, and the file you pick.
// Text is shown as text with line numbers; a picture is shown from a route that sends it with a fixed type; anything
// else says what it is. Nothing here changes a file. Paths are relative to the session folder and never absolute.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/files.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/files.css' }));

const bytes = n => n === null || n === undefined ? '' : n < 1024 ? n + ' bytes' : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const join = (folder, name) => folder ? folder + '/' + name : name;
const query = path => '?path=' + encodeURIComponent(path);

export function FilesButton({ open, onClick }) {
  const device = useStore(s => s.remote?.device);   // a paired phone cannot see files; the server refuses it too
  return device ? null : html`<${Button} id="files-button" size="sm" icon="file" kind=${open ? 'active' : 'default'} onClick=${onClick} aria-pressed=${open} aria-label="Files" title="Files"><span class="cmd-label">Files</span><//>`;
}

function Viewer({ session, file, changed, onShowDiff }) {
  const [rendered, setRendered] = useState(true);   // a Markdown file opens rendered; the switch shows its source
  const [failed, setFailed] = useState(false);
  const preview = canRender(file) && rendered && !failed;
  const lines = file.kind === 'text' ? file.text.split('\n') : [];
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return html`<div class="files-view">
    <div class="files-view-head"><span class="mono files-view-path">${file.pathLabel ?? file.path}</span><span class="muted small">${bytes(file.size)}</span>
      ${canRender(file) && html`<${ViewSwitch} rendered=${rendered} onChange=${setRendered} />`}
      ${changed && html`<${Button} size="sm" icon="diff" onClick=${() => onShowDiff(file.path)}>Show diff<//>`}</div>
    ${preview && html`<${MarkdownView} file=${file} onFail=${() => setFailed(true)} />`}
    ${failed && html`<p class="muted small files-note">This file could not be drawn, so its source is shown.</p>`}
    ${isMarkdown(file) && !canRender(file) && html`<p class="muted small files-note">This Markdown file is too long to render here, so its source is shown.</p>`}
    ${file.kind === 'text' && !preview && html`<div class="files-code" tabindex="0" aria-label=${'Contents of ' + (file.label ?? file.name)}>
      <pre class="files-gutter mono" aria-hidden="true">${lines.map((_, index) => index + 1).join('\n')}</pre><pre class="files-text mono">${file.text}</pre></div>
      ${file.truncated && html`<p class="muted small files-note">Showing the first part of this file (the first ${bytes(file.limit)} of ${bytes(file.size)}).</p>`}`}
    ${file.kind === 'image' && html`<div class="files-image"><img alt=${'Picture: ' + (file.label ?? file.name)} src=${'/api/sessions/' + session.id + '/file' + query(file.path) + '&raw=1'} /></div>`}
    ${file.kind === 'binary' && html`<p class="muted files-note">Binary file, ${bytes(file.size)}. It is not shown.</p>`}
  </div>`;
}

export function FilesPanel({ session, onClose, onShowDiff }) {
  const device = useStore(s => s.remote?.device);
  const turn = useStore(s => s.turns[session.id] || 0);
  const [dirs, setDirs] = useState({});          // folder path -> listing, or { error }
  const [open, setOpen] = useState({ '': true });
  const [file, setFile] = useState(null);        // the file shown, or { error } or { loading }
  const [changed, setChanged] = useState(new Set());
  const asked = useRef(0);
  const load = path => api('GET', 'sessions/' + session.id + '/files' + query(path)).then(
    data => setDirs(current => ({ ...current, [path]: data })), failure => setDirs(current => ({ ...current, [path]: { error: failure.message } })));
  const loadChanged = () => api('GET', 'sessions/' + session.id + '/diff').then(data => setChanged(new Set((data.files || []).map(entry => entry.path))), () => {});
  useEffect(() => { setDirs({}); setOpen({ '': true }); setFile(null); load(''); loadChanged(); }, [session.id]);
  useEffect(() => { if (turn) { load(''); for (const path of Object.keys(open)) if (path && open[path]) load(path); loadChanged(); } }, [turn]);   // after each turn the tree and the changed marks are read again
  if (device) return null;
  const close = () => { onClose(); document.getElementById('files-button')?.focus(); };
  const toggle = path => { const next = !open[path]; setOpen({ ...open, [path]: next }); if (next && !dirs[path]) load(path); };
  const show = async path => {
    const mine = ++asked.current;
    setFile({ loading: path });
    try {
      const data = await api('GET', 'sessions/' + session.id + '/file' + query(path));
      if (mine === asked.current) setFile(data);
    } catch (failure) { if (mine === asked.current) setFile({ error: failure.message, path }); }
  };
  const rows = [];
  const walk = (folder, depth) => {
    const listing = dirs[folder];
    if (!listing) { rows.push(html`<li class="files-note muted small" style=${'padding-left:' + (8 + depth * 14) + 'px'}>Loading…</li>`); return; }
    if (listing.error) { rows.push(html`<li class="files-note muted small" style=${'padding-left:' + (8 + depth * 14) + 'px'}>${listing.error}</li>`); return; }
    for (const entry of listing.entries) {
      const path = join(folder, entry.name), pad = 8 + depth * 14;
      if (entry.type === 'dir') {
        rows.push(html`<li><button class="files-row" style=${'padding-left:' + pad + 'px'} onClick=${() => toggle(path)} aria-expanded=${!!open[path]}>
          <${Icon} name="chevron" size=${12} class=${open[path] ? 'turn' : ''} /><${Icon} name="folder" size=${14} /><span class="files-name">${entry.label ?? entry.name}</span>${entry.link && html`<span class="muted small">link</span>`}</button></li>`);
        if (open[path]) walk(path, depth + 1);
      } else if (entry.type === 'file') {
        rows.push(html`<li><button class=${'files-row' + (file?.path === path ? ' on' : '')} style=${'padding-left:' + (pad + 16) + 'px'} onClick=${() => show(path)}>
          <${Icon} name="file" size=${14} /><span class="files-name">${entry.label ?? entry.name}</span>${changed.has(path) && html`<span class="badge badge-modified" title="Changed in this session">M</span>`}${entry.link && html`<span class="muted small">link</span>`}</button></li>`);
      } else {
        rows.push(html`<li><span class="files-row files-dead" style=${'padding-left:' + (pad + 16) + 'px'} title=${entry.type === 'link' ? 'A link that leaves the session folder, or cannot be followed. It is not followed or opened.' : 'Not a regular file'}>
          <${Icon} name="file" size=${14} /><span class="files-name">${entry.label ?? entry.name}</span><span class="muted small">${entry.type === 'link' ? 'link, not followed' : 'not shown'}</span></span></li>`);
      }
    }
    if (listing.truncated) rows.push(html`<li class="files-note muted small" style=${'padding-left:' + (8 + depth * 14) + 'px'}>${listing.partial ? 'This folder is very large. Showing the first ' + listing.limit + ' of the first ' + listing.total + ' entries read.' : 'Showing the first ' + listing.limit + ' of ' + listing.total + ' entries.'}</li>`);
  };
  walk('', 0);
  return html`<section class="files-panel" aria-label="Files">
    <header class="files-bar"><h2>Files</h2>
      <span class="muted small files-help">Read only. Everything in ${session.worktree ? 'this session\'s worktree' : 'the project folder'} except Git's own folder.</span>
      <span class="spacer" />
      <button class="icon-btn" onClick=${() => { load(''); for (const path of Object.keys(open)) if (path && open[path]) load(path); loadChanged(); }} aria-label="Refresh the files" title="Refresh"><${Icon} name="refresh" size=${15} /></button>
      <button class="icon-btn" onClick=${close} aria-label="Close the files panel"><${Icon} name="x" size=${15} /></button></header>
    <div class="files-body">
      <ul class="files-tree" role="tree" aria-label="Folder tree">${rows}</ul>
      <div class="files-main">${!file ? html`<p class="muted files-note">Pick a file to read it.</p>`
        : file.loading ? html`<p class="muted files-note">Loading…</p>`
        : file.error ? html`<p class="files-note">${file.error}</p>`
        : html`<${Viewer} key=${file.path} session=${session} file=${file} changed=${changed.has(file.path)} onShowDiff=${onShowDiff} />`}</div>
    </div>
  </section>`;
}
