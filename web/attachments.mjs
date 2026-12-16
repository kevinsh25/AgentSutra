import { html, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, toast } from '/store.mjs';
import { Icon } from '/ui.mjs';

// Files attached to a prompt for the built-in agent: the limits mirror core/attachments.mjs, which checks them again.
const LIMITS = { files: 5, image: 5 * 1024 * 1024 * 3 / 4, text: 256 * 1024 };
export const ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,text/*,.md,.json,.csv,.log,.svg,.yaml,.yml,.toml,.js,.mjs,.ts,.tsx,.jsx,.py,.go,.rs,.sh';
export const sizeText = bytes => bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
export const attachmentUrl = (sessionId, id) => '/api/sessions/' + sessionId + '/attachments/' + id;

async function base64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

export function useAttachments(sessionId) {
  const [list, setList] = useState([]);
  const [busy, setBusy] = useState(0);
  const current = useRef(list);
  current.current = list;

  async function add(files) {
    for (const file of [...files]) {
      if (current.current.length >= LIMITS.files) { toast('You can attach up to ' + LIMITS.files + ' files to a message.', 'error'); break; }
      const imageLike = /^image\//.test(file.type);
      if (file.size > (imageLike ? LIMITS.image : LIMITS.text)) { toast(file.name + ' is larger than ' + (imageLike ? '3.75 MB' : '256 KB') + '. Attach a smaller one.', 'error'); continue; }
      if (!file.size) { toast(file.name + ' is empty.', 'error'); continue; }
      setBusy(n => n + 1);
      try {
        const data = await base64(file);
        const meta = await api('POST', 'sessions/' + sessionId + '/attachments', { name: file.name || 'pasted', data });
        // The page's security policy allows data: pictures, so the thumbnail is built from the bytes just read.
        setList(previous => [...previous, { ...meta, preview: meta.kind === 'image' ? 'data:' + meta.type + ';base64,' + data : '' }]);
        current.current = [...current.current, meta];
      } catch (error) {
        toast(error.message, 'error');
      } finally { setBusy(n => n - 1); }
    }
  }
  // Taking a chip away also removes the file from the session's folder (the server refuses once a message has used it).
  const drop = ids => { current.current = current.current.filter(file => !ids.includes(file.id)); setList(previous => previous.filter(file => !ids.includes(file.id))); };
  const remove = id => { drop([id]); api('DELETE', 'sessions/' + sessionId + '/attachments/' + id).catch(() => {}); };
  // After a send: only the files that went with the message, not one that finished uploading meanwhile.
  const clear = ids => drop(ids);
  return { list, busy: busy > 0, add, remove, clear };
}

export function AttachChips({ files, remove, busy }) {
  if (!files.length && !busy) return null;
  return html`<div class="attach-row">
    ${files.map(file => html`<span class="attach-chip" key=${file.id}>
      ${file.preview ? html`<img src=${file.preview} alt="" />` : html`<${Icon} name="file" size=${14} />`}
      <span class="attach-name" title=${file.name}>${file.name}</span><span class="muted small">${sizeText(file.size)}</span>
      <button class="icon-btn" aria-label=${'Remove ' + file.name} onClick=${() => remove(file.id)}><${Icon} name="x" size=${12} /></button></span>`)}
    ${busy && html`<span class="attach-chip"><span class="spinner" /> Uploading…</span>`}
  </div>`;
}

// What a sent message shows: thumbnails for pictures, a link for text files.
export function Attachments({ sessionId, files }) {
  return html`<div class="att-list">${files.map(file => {
    const url = attachmentUrl(sessionId, file.id);
    return file.kind === 'image'
      ? html`<a key=${file.id} href=${url} target="_blank" rel="noopener" title=${file.name}><img class="att-thumb" src=${url} alt=${file.name} loading="lazy" /></a>`
      : html`<a key=${file.id} class="chip" href=${url} download=${file.name} title=${file.name}><${Icon} name="file" size=${13} /> ${file.name}</a>`;
  })}</div>`;
}
