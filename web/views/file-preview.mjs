import { html } from '/vendor/preact-htm.mjs';
import { Markdown } from '/markdown.mjs';

// Markdown files in the Files panel are shown rendered, with a switch back to the source. The renderer is the one for the
// conversation (web/markdown.mjs). It builds elements, so nothing in a file becomes HTML, and it has no image element and no
// way to load anything: `![x](url)` and `<img>` are shown as text, a link is an anchor that opens only when it is clicked.
export const MARKDOWN_LIMIT = 200 * 1024;   // characters rendered; a longer file is shown as source
export const isMarkdown = file => file?.kind === 'text' && /\.(md|markdown)$/i.test(file.name || file.path || '');
export const canRender = file => isMarkdown(file) && file.text.length <= MARKDOWN_LIMIT;

export function MarkdownView({ file, onFail }) {
  return html`<div class="files-md" tabindex="0" aria-label=${'Rendered contents of ' + (file.label ?? file.name)}><${Markdown} text=${file.text} onError=${onFail} /></div>
    ${file.truncated && html`<p class="muted small files-note">Showing the first part of this file (the first ${Math.round(file.limit / 1024)} KB of ${Math.round(file.size / 1024)} KB).</p>`}`;
}

// The two buttons that switch between the rendered file and its text.
export function ViewSwitch({ rendered, onChange }) {
  return html`<span class="files-switch" role="group" aria-label="How to show this file">
    <button type="button" class=${'btn btn-sm' + (rendered ? ' btn-active' : '')} aria-pressed=${rendered} onClick=${() => onChange(true)}>Rendered</button>
    <button type="button" class=${'btn btn-sm' + (!rendered ? ' btn-active' : '')} aria-pressed=${!rendered} onClick=${() => onChange(false)}>Source</button></span>`;
}
