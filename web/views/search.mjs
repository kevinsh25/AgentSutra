import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { attempt, go, set, toast, useStore } from '/store.mjs';
import { Icon, ago } from '/ui.mjs';

// Search across sessions: the box in the sidebar, its results, and the keys that open it.
export const openSearch = () => dispatchEvent(new Event('sutra-search'));
const typing = target => target?.closest?.('input, textarea, select, [contenteditable]');

// "/" and Cmd+K (Ctrl+K elsewhere) open the search from anywhere except a text field (the chord works there too).
// On a Mac, Ctrl+K in a text field deletes to the end of the line, so it is left alone.
const mac = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform || navigator.platform || '');
export function useSearchKeys() {
  useEffect(() => {
    const key = event => {
      const k = event.key.toLowerCase();
      if ((mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && k === 'k') { event.preventDefault(); openSearch(); }
      else if (k === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !typing(event.target)) { event.preventDefault(); openSearch(); }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
}

export function Marked({ text, marks = [] }) {
  const out = [];
  let at = 0;
  for (const [from, to] of marks) {
    if (from > at) out.push(text.slice(at, from));
    out.push(html`<mark>${text.slice(from, to)}</mark>`);
    at = to;
  }
  if (at < text.length) out.push(text.slice(at));
  return html`<span>${out}</span>`;
}

const KIND = { user: 'You', assistant: 'Agent', tool: 'Tool' };

function notice(data) {
  if (!data) return '';
  if (data.truncated && data.reason === 'results') return 'Showing the ' + data.results.length + ' most recently active matches. Add a word to narrow the search.';
  if (data.truncated) return 'Stopped after searching the ' + data.scanned + ' most recently active of ' + data.total + ' sessions. Add a word to narrow the search.';
  if (data.partial) return 'Very long transcripts are searched from their start only.';
  return '';
}

export function SearchBox({ onOpen }) {
  const q = useStore(s => s.searchQuery || '');
  const [state, setState] = useState({ loading: false, data: null, error: '' });
  const [active, setActive] = useState(0);
  const input = useRef();
  const text = q.trim();
  const results = state.data?.results || [];

  useEffect(() => {
    const focus = () => { input.current?.focus(); input.current?.select(); };
    addEventListener('sutra-search', focus);
    return () => removeEventListener('sutra-search', focus);
  }, []);
  useEffect(() => {
    if (text.length < 2) { setState({ loading: false, data: null, error: '' }); return; }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setState(previous => ({ ...previous, loading: true, error: '' }));
      try {
        const response = await fetch('/api/search?q=' + encodeURIComponent(text), { signal: controller.signal });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'The search failed (' + response.status + ').');
        setState({ loading: false, data, error: '' });
        setActive(0);
      } catch (error) {
        if (error.name !== 'AbortError') setState({ loading: false, data: null, error: error instanceof TypeError ? 'AgentSutra is not responding. Is it still running in your terminal?' : error.message });
      }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [text]);
  useEffect(() => { document.getElementById('search-option-' + active)?.scrollIntoView({ block: 'nearest' }); }, [active, state.data]);

  const open = result => {
    set({ searchQuery: '', scrollTo: { sessionId: result.id, itemId: result.snippets[0]?.itemId || null } });
    go('s/' + result.id);
    input.current?.blur();
    onOpen?.();
  };
  const onKey = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!results.length) return;
      event.preventDefault();
      setActive((active + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
    } else if (event.key === 'Enter') {
      if (results[active]) { event.preventDefault(); open(results[active]); }
    } else if (event.key === 'Escape') {
      if (q) set({ searchQuery: '' }); else input.current?.blur();
    }
  };
  const listing = results.length > 0;

  return html`<div class="search">
    <div class="search-field">
      <${Icon} name="search" size=${14} />
      <input ref=${input} type="search" class="search-input" placeholder="Search sessions" value=${q} autocomplete="off" spellcheck="false"
        role="combobox" aria-label="Search sessions" aria-expanded=${listing} aria-controls="search-results" aria-activedescendant=${listing ? 'search-option-' + active : undefined}
        onInput=${event => set({ searchQuery: event.target.value })} onKeyDown=${onKey} />
      ${q ? html`<button class="icon-btn search-clear" aria-label="Clear search" onClick=${() => { set({ searchQuery: '' }); input.current?.focus(); }}><${Icon} name="x" size=${13} /></button>`
        : html`<kbd class="search-key" aria-hidden="true">/</kbd>`}
    </div>
    ${text && html`<div class="nav-scroll search-results" id="search-results" role="listbox" aria-label="Search results">
      ${text.length < 2 && html`<p class="nav-empty">Type at least 2 characters.</p>`}
      ${state.error && html`<p class="search-note bad" role="alert">${state.error}</p>`}
      ${state.loading && !state.data && html`<p class="nav-empty">Searching…</p>`}
      ${state.data && !results.length && html`<p class="nav-empty">No sessions match “${state.data.query}”.</p>`}
      ${results.map((result, index) => html`<a key=${result.id} id=${'search-option-' + index} role="option" aria-selected=${index === active}
        class=${'hit' + (index === active ? ' active' : '')} href=${'#/s/' + result.id}
        onClick=${event => { event.preventDefault(); open(result); }} onMouseMove=${() => active !== index && setActive(index)}>
        <span class="hit-title"><${Marked} text=${result.title} marks=${result.titleMarks} /></span>
        <span class="hit-meta">${[result.project, result.agent, ago(result.updatedAt)].filter(Boolean).join(' · ')}${result.archived ? ' · archived' : ''}</span>
        ${result.snippets.map(snippet => html`<span class="hit-snippet"><span class="hit-kind">${KIND[snippet.kind] || ''}</span>
          ${snippet.before ? '…' : ''}<${Marked} text=${snippet.text} marks=${snippet.marks} />${snippet.after ? '…' : ''}</span>`)}
      </a>`)}
      ${notice(state.data) && html`<p class="search-note">${notice(state.data)}</p>`}
    </div>`}
  </div>`;
}

// Downloads a session's Markdown. A failure is shown as a message instead of replacing the page.
export function exportSession(id) {
  return attempt(async () => {
    let response;
    try { response = await fetch('/api/sessions/' + id + '/export'); } catch { throw new Error('AgentSutra is not responding. Is it still running in your terminal?'); }
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'The export failed (' + response.status + ').');
    const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || 'session.md';
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await response.blob());
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    toast('Saved ' + name, 'ok');
  });
}
