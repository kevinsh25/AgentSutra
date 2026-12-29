import { html, useEffect, useMemo, useRef, useState } from '/vendor/preact-htm.mjs';
import { attempt, go, set, toast, useRoute, useStore } from '/store.mjs';
import { arrange, buildActions, filterActions, wantsSearch } from '/palette-logic.mjs';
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

// The box in the sidebar is also a command palette. With the box focused and empty, or with words that match, the
// navigation actions are listed below the search results; "> " first lists every action, those that change something
// (stop, commit, change the mode) included. Each action calls the code the matching
// button calls (web/views/palette-run.mjs). A paired device sees only the actions it may use, and no search.
export function SearchBox({ onOpen }) {
  const q = useStore(s => s.searchQuery || '');
  const device = useStore(s => !!s.remote?.device);
  const route = useRoute();
  const session = useStore(s => route.view === 's' ? s.sessions.find(entry => entry.id === route.id) || null : null);
  const [state, setState] = useState({ loading: false, data: null, error: '' });
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const input = useRef(), box = useRef();
  const text = q.trim();
  const searching = wantsSearch(q, device);
  const { actions, only } = useMemo(() => filterActions(buildActions({ session, device }), q), [session, device, q]);
  const results = searching ? state.data?.results || [] : [];
  const items = arrange({ actions, results, only });
  // Until the results for what is typed have arrived, Enter must not run the action that happens to be first.
  const waiting = searching && !state.error && (state.loading || state.query !== text);
  const shown = focused || !!text;
  useEffect(() => { set({ searchOpen: shown }); return () => set({ searchOpen: false }); }, [shown]);

  useEffect(() => {
    const focus = () => { input.current?.focus(); input.current?.select(); };
    addEventListener('sutra-search', focus);
    return () => removeEventListener('sutra-search', focus);
  }, []);
  useEffect(() => {
    if (!searching) { setState({ loading: false, data: null, error: '' }); return; }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setState(previous => ({ ...previous, loading: true, error: '' }));
      try {
        const response = await fetch('/api/search?q=' + encodeURIComponent(text), { signal: controller.signal });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'The search failed (' + response.status + ').');
        setState({ loading: false, data, error: '', query: text });
        setActive(0);
      } catch (error) {
        if (error.name !== 'AbortError') setState({ loading: false, data: null, error: error instanceof TypeError ? 'AgentSutra is not responding. Is it still running in your terminal?' : error.message });
      }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [text, searching]);
  useEffect(() => { setActive(0); }, [session?.id]);
  useEffect(() => { document.getElementById('search-option-' + active)?.scrollIntoView({ block: 'nearest' }); }, [active, state.data]);

  const close = () => { set({ searchQuery: '' }); input.current?.blur(); setFocused(false); onOpen?.(); };
  const open = result => {
    set({ searchQuery: '', scrollTo: { sessionId: result.id, itemId: result.snippets[0]?.itemId || null } });
    go('s/' + result.id);
    close();
  };
  const choose = item => {
    if (item.kind === 'result') return open(item.result);
    close();
    import('/views/palette-run.mjs').then(module => module.runAction(item.action.run));
  };
  const onKey = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!items.length) return;
      event.preventDefault();
      setActive((active + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    } else if (event.key === 'Enter') {
      if (waiting) { event.preventDefault(); return; }
      if (items[active]) { event.preventDefault(); choose(items[active]); }
    } else if (event.key === 'Escape') {
      if (q) set({ searchQuery: '' }); else { input.current?.blur(); setFocused(false); }
    }
  };
  const listing = shown && items.length > 0;

  return html`<div class="search" ref=${box}
      onFocusCapture=${() => setFocused(true)} onBlurCapture=${event => { if (!box.current?.contains(event.relatedTarget)) setFocused(false); }}>
    <div class="search-field">
      <${Icon} name="search" size=${14} />
      <input ref=${input} type="search" class="search-input" placeholder=${device ? 'Actions' : 'Search, or type > for actions'} value=${q} autocomplete="off" spellcheck="false"
        role="combobox" aria-label=${device ? 'Actions' : 'Search sessions and run actions'} aria-expanded=${shown} aria-controls="search-results" aria-autocomplete="list"
        aria-activedescendant=${listing ? 'search-option-' + active : undefined}
        onInput=${event => { setActive(0); set({ searchQuery: event.target.value }); }} onKeyDown=${onKey} />
      ${q ? html`<button class="icon-btn search-clear" aria-label="Clear search" onClick=${() => { set({ searchQuery: '' }); input.current?.focus(); }}><${Icon} name="x" size=${13} /></button>`
        : html`<kbd class="search-key" aria-hidden="true">/</kbd>`}
    </div>
    ${shown && html`<div class="nav-scroll search-results" id="search-results" role="listbox" aria-label=${device ? 'Actions' : 'Actions and search results'} onMouseDown=${event => { if (event.target !== input.current) event.preventDefault(); }}>
      ${items.map((item, index) => item.kind === 'action'
        ? html`<div key=${item.action.id} id=${'search-option-' + index} role="option" aria-selected=${index === active} class=${'palette-action' + (index === active ? ' active' : '')}
            onClick=${() => choose(item)} onMouseMove=${() => active !== index && setActive(index)}>
            <span class="palette-label">${item.action.label}</span><span class="palette-section">${item.action.section}</span></div>`
        : html`<a key=${item.result.id} id=${'search-option-' + index} role="option" aria-selected=${index === active}
            class=${'hit' + (index === active ? ' active' : '')} href=${'#/s/' + item.result.id}
            onClick=${event => { event.preventDefault(); open(item.result); }} onMouseMove=${() => active !== index && setActive(index)}>
            <span class="hit-title"><${Marked} text=${item.result.title} marks=${item.result.titleMarks} /></span>
            <span class="hit-meta">${[item.result.project, item.result.agent, ago(item.result.updatedAt)].filter(Boolean).join(' · ')}${item.result.archived ? ' · archived' : ''}</span>
            ${item.result.snippets.map(snippet => html`<span class="hit-snippet"><span class="hit-kind">${KIND[snippet.kind] || ''}</span>
              ${snippet.before ? '…' : ''}<${Marked} text=${snippet.text} marks=${snippet.marks} />${snippet.after ? '…' : ''}</span>`)}
          </a>`)}
      ${!actions.length && only && html`<p class="nav-empty">No action matches “${q.trim().replace(/^>\s*/, '')}”.</p>`}
      ${searching && text.length < 2 && html`<p class="nav-empty">Type at least 2 characters.</p>`}
      ${state.error && html`<p class="search-note bad" role="alert">${state.error}</p>`}
      ${searching && state.loading && !state.data && html`<p class="nav-empty">Searching…</p>`}
      ${searching && state.data && !results.length && html`<p class="nav-empty">No sessions match “${state.data.query}”.</p>`}
      ${searching && notice(state.data) && html`<p class="search-note">${notice(state.data)}</p>`}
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
