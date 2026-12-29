import { html, useErrorBoundary } from '/vendor/preact-htm.mjs';
import { linkTarget } from '/preview-host.mjs';

// A small Markdown renderer that builds elements directly, so model output can
// never inject HTML. It covers what agents actually write: headings, lists,
// code, quotes, tables, links and emphasis.
// Limits that keep a hostile text from freezing the page: nesting of quotes and lists, and the length of a piece of text that is
// searched for emphasis and links (longer text is shown as it is).
const MAX_NEST = 20, MAX_INLINE = 4000;
const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\*([^*\s][^*\n]*?)\*|(?<![A-Za-z0-9])_([^_\s][^_\n]*?)_(?![A-Za-z0-9])|~~([^~\n]+?)~~|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

// A link built from text that an agent, a file or a stranger wrote. An address on this computer is never followed under the name the
// app is open at (its cookie would go with it): it is rewritten to the preview name, or shown as text. See docs/preview.md.
function anchor(url, label) {
  const target = linkTarget(url);
  if (!target) return label ?? url;
  return html`<a href=${target} target="_blank" rel="noopener noreferrer">${label ?? target}</a>`;
}

function inline(text) {
  if (text.length > MAX_INLINE) return [text];
  const out = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    if (match[2] !== undefined) out.push(html`<code>${match[2]}</code>`);
    else if (match[3] ?? match[4]) out.push(html`<strong>${inline(match[3] ?? match[4])}</strong>`);
    else if (match[5] ?? match[6]) out.push(html`<em>${inline(match[5] ?? match[6])}</em>`);
    else if (match[7]) out.push(html`<del>${inline(match[7])}</del>`);
    else if (match[8]) out.push(/^https?:\/\//.test(match[9]) ? anchor(match[9], inline(match[8])) : match[8]);
    else if (match[10]) out.push(anchor(match[10]));
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());

function listBlock(lines, start, depth = 0) {
  const first = LIST.exec(lines[start]);
  const indent = first[1].length, ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const match = LIST.exec(lines[i]);
    if (!match || match[1].length < indent) break;
    if (match[1].length > indent && depth >= MAX_NEST) { items.at(-1).text += ' ' + match[3]; i++; continue; }   // too deep: the text joins the item above
    if (match[1].length > indent) {
      const nested = listBlock(lines, i, depth + 1);
      items.at(-1)?.children.push(nested.node);
      i = nested.next;
      continue;
    }
    if (/\d/.test(match[2]) !== ordered) break;
    const item = { text: match[3], children: [] };
    i++;
    while (i < lines.length && lines[i].trim() && !LIST.test(lines[i]) && /^\s{2,}/.test(lines[i])) item.text += ' ' + lines[i++].trim();
    if (i < lines.length - 1 && !lines[i].trim() && LIST.test(lines[i + 1]) && LIST.exec(lines[i + 1])[1].length >= indent) i++;
    items.push(item);
  }
  const body = items.map(item => {
    const task = /^\[([ xX])\]\s+(.*)$/.exec(item.text);
    return html`<li class=${task ? 'task' : ''}>${task ? html`<input type="checkbox" checked=${task[1] !== ' '} disabled />` : null}${inline(task ? task[2] : item.text)}${item.children}</li>`;
  });
  return { node: ordered ? html`<ol start=${parseInt(first[2], 10) || 1}>${body}</ol>` : html`<ul>${body}</ul>`, next: i };
}

const source = text => { try { return String(text ?? ''); } catch { return ''; } };

// What is shown if drawing a text fails for any reason: the text itself. onError tells the caller (Files then shows its source view).
export function Markdown({ text, onError }) {
  let error = null;
  try { [error] = useErrorBoundary(failure => { try { onError?.(failure); } catch { /* the caller is gone */ } }); } catch { /* called outside a render, as the unit tests do */ }
  return error ? html`<pre class="md-source">${source(text)}</pre>` : html`<${MarkdownBody} text=${text} />`;
}

// Closing hashes of a heading ("## a ##") without a pattern that can backtrack on a long line.
function headingText(body) {
  let text = body.trimEnd(), end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  if (end < text.length && (end === 0 || /\s/.test(text[end - 1]))) text = text.slice(0, end).trimEnd();
  return text;
}

function MarkdownBody({ text, depth = 0 }) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      const body = [];
      i++;
      const close = new RegExp('^\\s*' + fence[2][0] + '{' + fence[2].length + ',}\\s*$');
      while (i < lines.length && !close.test(lines[i])) {
        const raw = lines[i++];
        body.push(raw.slice(Math.min(fence[1].length, raw.search(/\S|$/))));
      }
      i++;
      out.push(html`<pre class="code">${fence[3] && html`<span class="lang">${fence[3]}</span>`}<code>${body.join('\n')}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      out.push(html`<div class=${'md-h md-h' + heading[1].length} role="heading" aria-level=${level}>${inline(headingText(line.slice(heading[0].length)))}</div>`);
      i++; continue;
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { out.push(html`<hr />`); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      if (depth >= MAX_NEST) out.push(html`<p>${body.join('\n')}</p>`);   // quoted too deep: shown as text, with its marks cut
      else out.push(html`<blockquote><${MarkdownBody} text=${body.join('\n')} depth=${depth + 1} /></blockquote>`);
      continue;
    }
    if (LIST.test(line)) { const list = listBlock(lines, i, depth); out.push(list.node); i = list.next; continue; }
    if (line.length <= MAX_INLINE && line.includes('|') && i + 1 < lines.length && lines[i + 1].length <= MAX_INLINE && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(html`<div class="table-wrap"><table><thead><tr>${head.map(cell => html`<th>${inline(cell)}</th>`)}</tr></thead>
        <tbody>${rows.map(row => html`<tr>${head.map((_, c) => html`<td>${inline(row[c] || '')}</td>`)}</tr>`)}</tbody></table></div>`);
      continue;
    }
    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !/^(\s*)(`{3,}|~{3,})/.test(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && !/^\s*>/.test(lines[i]) && !(LIST.test(lines[i]) && paragraph.length)) {
      paragraph.push(lines[i++]);
    }
    const parts = [];
    paragraph.forEach((entry, index) => { if (index) parts.push(html`<br />`); parts.push(...inline(entry)); });
    out.push(html`<p>${parts}</p>`);
  }
  return html`<div class="md">${out}</div>`;
}
