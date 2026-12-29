import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, toast, useStore } from '/store.mjs';
import { Button, Confirm, Empty, Icon, Modal, ProviderMark } from '/ui.mjs';

const placeholdersOf = url => [...new Set(String(url || '').match(/\{[^{}]*\}/g) || [])];
// Scheme, host and port: a saved key is only meant for one of these.
const originOf = url => { try { return new URL(String(url || '').replace(/\{[^{}]*\}/g, 'x')).origin; } catch { return ''; } };
// `text` between backticks is shown as code.
const withCode = text => String(text).split('`').map((part, index) => index % 2 ? html`<code>${part}</code>` : part);
const hostOf = url => { try { return new URL(url.replace(/\{[^{}]*\}/g, 'x')).host.replace(/^x\./, ''); } catch { return ''; } };

function keyLine(connection) {
  if (connection.auth === 'none') return 'No key needed';
  if (connection.keyUnreadable) return 'Saved key could not be read from the keychain';
  if (connection.keySource === 'saved') return 'Key saved in AgentSutra';
  if (connection.keySource === 'env') return 'Using $' + connection.keyVar + ' from the environment';
  if (connection.ambient) return 'Using your Anthropic CLI sign-in';
  return 'No key';
}

// ---- choosing a service ---------------------------------------------------

function Picker({ groups, catalog, onPick, onClose }) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = catalog.filter(entry => !needle || entry.label.toLowerCase().includes(needle) || entry.id.includes(needle));
  return html`<${Modal} title="Add a model" onClose=${onClose} wide>
    <div class="modal-body mdl-picker">
      <label class="mdl-search">
        <span class="mdl-sr">Search services</span>
        <${Icon} name="search" size=${15} />
        <input class="input" type="search" value=${query} onInput=${event => setQuery(event.target.value)} placeholder="Search services, for example DeepSeek" autocomplete="off" />
      </label>
      ${!matches.length && html`<p class="muted pad">No service is called "${query}". Choose <strong>Other OpenAI-compatible service</strong> if it offers a /chat/completions endpoint.
        <button class="mdl-link" onClick=${() => setQuery('other')}>Show it</button></p>`}
      ${groups.map(group => {
        const entries = matches.filter(entry => entry.group === group);
        if (!entries.length) return null;
        return html`<section key=${group} aria-label=${group}>
          <h3 class="mdl-group">${group}</h3>
          <div class="mdl-grid">${entries.map(entry => html`<button key=${entry.id} class="mdl-choice" onClick=${() => onPick(entry)}>
            <${ProviderMark} id=${entry.id} label=${entry.label} size=${24} />
            <span class="mdl-choice-text"><strong>${entry.label}</strong>
              <span class="muted small">${entry.local ? 'Runs on your machine' : entry.baseUrl ? hostOf(entry.baseUrl) : 'You paste the address'}</span></span>
          </button>`)}</div>
        </section>`; })}
    </div>
    <footer><${Button} onClick=${onClose}>Cancel<//></footer>
  <//>`;
}

// ---- the form for one connection -----------------------------------------

function ConnectionForm({ preset, connection, dataDir, tested, onClose, onSaved }) {
  const start = connection || { label: preset.label, baseUrl: preset.baseUrl, keyVar: preset.keyVar || '', api: preset.api, auth: preset.auth || 'bearer', model: '', enabled: true, agentTool: false };
  const [current, setCurrent] = useState(connection || null);   // set once the connection exists, even if a later step fails
  const [label, setLabel] = useState(start.label);
  const [baseUrl, setBaseUrl] = useState(start.baseUrl);
  const [model, setModel] = useState(start.model);
  const [keyVar, setKeyVar] = useState(start.keyVar);
  const [apiFormat, setApiFormat] = useState(start.api);
  const [auth, setAuth] = useState(start.auth);
  const [enabled, setEnabled] = useState(start.enabled !== false);
  const [windowText, setWindowText] = useState(start.contextWindow ? String(start.contextWindow) : '');
  const [agentTool, setAgentTool] = useState(start.agentTool === true);
  const [key, setKey] = useState('');
  const [saved, setSaved] = useState(connection?.keySource === 'saved');
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const keyField = useRef();
  const open = placeholdersOf(baseUrl);
  const regions = preset.regions || [];
  const suggestions = [...new Set([...(tested || []), ...(preset.examples || [])])];
  const listId = 'mdl-models-' + (current?.id || preset.id);
  const toolName = apiFormat === 'anthropic' ? 'Claude Code' : 'Codex';
  // Saving a different address removes the saved key (the server does it), so a new one is asked for.
  const moved = saved && !!originOf(current?.baseUrl) && originOf(baseUrl.trim()) !== originOf(current.baseUrl);
  const showKeyInput = auth !== 'none' && (!saved || replacing || moved);

  const removeKey = async () => {
    setBusy('remove');
    const result = await attempt(() => api('DELETE', 'models/' + current.id + '/key'), 'Key removed.');
    setBusy('');
    if (result) { setSaved(false); setReplacing(false); setKey(''); onSaved(result, false, true); }
  };

  const save = async (andTest, event) => {
    event?.preventDefault();
    if (!label.trim() || busy) return;
    // Checked first, so nothing is saved when this value is refused (the range mirrors core/sutra/compact.mjs).
    const size = windowText.trim() ? Number(windowText) : null;
    if (size !== null && !(Number.isInteger(size) && size >= 4096 && size <= 2000000)) { setError('The context window must be a whole number of tokens from 4096 to 2000000, or empty to use the default.'); return; }
    setBusy(andTest ? 'test' : 'save');
    setError('');
    try {
      const payload = { label: label.trim(), baseUrl: baseUrl.trim(), model: model.trim(), keyVar: keyVar.trim(), api: apiFormat, auth, enabled, agentTool };
      let result = current ? await api('PATCH', 'models/' + current.id, payload) : await api('POST', 'models', { preset: preset.id, ...payload });
      const removed = !!result.keyRemoved;
      setCurrent(result);
      if (removed) setSaved(false);
      if (windowText.trim() !== (result.contextWindow ? String(result.contextWindow) : '')) {
        await api('PUT', 'models/' + result.id + '/context-window', { contextWindow: size });
        result = { ...result, contextWindow: size ?? undefined };
      }
      // The key goes in after the address is saved, so a key typed with a new address is kept.
      if (key.trim() && auth !== 'none') { result = await api('PUT', 'models/' + result.id + '/key', { key: key.trim() }); setKey(''); setSaved(true); }
      onSaved(result, andTest, false, removed && !key.trim());
    } catch (problem) {
      setError(problem.message);
      setBusy('');
    }
  };

  return html`<${Modal} title=${connection ? 'Edit ' + connection.label : 'Add ' + preset.label} onClose=${onClose} wide>
    <form onSubmit=${event => save(false, event)}>
      <div class="modal-body form mdl-form">
        ${preset.note && html`<p class="mdl-note"><${Icon} name="sparkle" size=${14} /><span>${withCode(preset.note)}</span></p>`}
        <label>Name<input class="input" value=${label} maxlength="60" onInput=${event => setLabel(event.target.value)} />
          <span class="hint">Shown in the agent list as "${label.trim() || 'Name'}${model.trim() ? ' · ' + model.trim() : ''}".</span></label>

        ${regions.length > 0 && html`<label>Region
          <select class="input" value=${regions.some(region => region.baseUrl === baseUrl) ? baseUrl : ''} onChange=${event => event.target.value && setBaseUrl(event.target.value)}>
            ${!regions.some(region => region.baseUrl === baseUrl) && html`<option value="">Custom address</option>`}
            ${regions.map(region => html`<option value=${region.baseUrl}>${region.label}</option>`)}
          </select></label>`}
        <label>Base URL<input class="input mono" value=${baseUrl} maxlength="300" onInput=${event => setBaseUrl(event.target.value)} spellcheck="false"
            placeholder=${preset.baseUrl ? '' : apiFormat === 'anthropic' ? 'https://example.com' : 'https://example.com/v1'} aria-describedby="mdl-url-hint" />
          <span class="hint" id="mdl-url-hint">${!baseUrl.trim() ? 'Paste the address the service documents for its ' + (apiFormat === 'anthropic' ? 'Anthropic-compatible' : 'OpenAI-compatible') + ' API.'
            : apiFormat === 'anthropic' ? 'Requests go to this address plus /v1/messages.' : 'Requests go to this address plus /chat/completions.'}</span></label>
        ${open.length > 0 && html`<p class="mdl-warn" role="alert"><${Icon} name="alert" size=${15} /><span>Replace ${open.flatMap((name, index) => [index ? ' and ' : '', html`<code>${name}</code>`])} in the base URL with your own value. This connection cannot start until you do.</span></p>`}
        ${moved && html`<p class="mdl-warn" role="status"><${Icon} name="alert" size=${15} /><span>Saving will remove the saved key, because this address points to a different service. Paste a key for it below, or add one later.</span></p>`}

        ${auth !== 'none' ? html`<div class="mdl-key">
          <div class="mdl-key-head"><strong id="mdl-key-label">Key</strong>
            ${preset.keyUrl && html`<a href=${preset.keyUrl} target="_blank" rel="noopener noreferrer">Get a key<${Icon} name="chevron" size=${12} /></a>`}</div>
          ${showKeyInput ? html`<div class="row">
              <input class="input mono grow" type="password" value=${key} onInput=${event => setKey(event.target.value)} ref=${keyField} aria-labelledby="mdl-key-label"
                autocomplete="new-password" spellcheck="false" placeholder=${saved && !moved ? 'Paste the new key' : 'Paste your key'} />
              ${saved && !moved && html`<${Button} size="sm" onClick=${() => { setReplacing(false); setKey(''); }}>Keep current<//>`}</div>`
            : html`<div class="row wrap"><span class="chip chip-ok"><${Icon} name="check" size=${12} /> Key saved</span>
              <${Button} size="sm" onClick=${() => { setReplacing(true); setTimeout(() => keyField.current?.focus(), 0); }}>Replace<//>
              <${Button} size="sm" kind="ghost-danger" busy=${busy === 'remove'} onClick=${removeKey}>Remove<//></div>`}
          <p class="hint">${saved && !showKeyInput ? 'The saved key is never shown again. ' : ''}Saved keys are stored in a file on this machine (<code>secrets.json</code> in ${dataDir || 'your AgentSutra folder'}), readable only by your user account. They are sent only to this service.</p>
          ${!saved && connection?.keySource === 'env' && !key && html`<p class="hint">Right now <code>$${keyVar}</code> from the environment is used. A key you paste here takes priority.</p>`}
        </div>` : html`<p class="muted">No key is needed. Requests to this service are sent without one.</p>`}

        <label>Model<input class="input mono" value=${model} maxlength="200" list=${listId} onInput=${event => setModel(event.target.value)} spellcheck="false"
            placeholder=${preset.examples?.[0] || 'Model name, as the service spells it'} />
          <datalist id=${listId}>${suggestions.map(name => html`<option value=${name} />`)}</datalist></label>
        ${suggestions.length > 0 && html`<div class="mdl-suggest" role="group" aria-label="Model suggestions">
          <span class="muted small">${tested?.length ? 'From the last test' : 'Suggestions'}:</span>
          ${suggestions.slice(0, 8).map(name => html`<button type="button" class=${'tag mdl-tag' + (name === model.trim() ? ' on' : '')} onClick=${() => setModel(name)}>${name}</button>`)}
          ${suggestions.length > 8 && html`<span class="muted small">and ${suggestions.length - 8} more in the list above</span>`}
        </div>`}

        <div class="mdl-tool">
          <label class="check"><input type="checkbox" checked=${agentTool} onChange=${event => setAgentTool(event.target.checked)} aria-describedby="mdl-tool-hint" />
            <span>Also offer ${toolName} on ${label.trim() || 'this connection'}</span></label>
          <p class="hint" id="mdl-tool-hint">Off by default. Turning it on gives this connection's key to the ${toolName} program on this computer each time such a session starts, and that program, not AgentSutra, then decides where requests go.
            ${toolName === 'Codex' ? 'Codex is told to keep the key out of the commands it runs.' : 'Claude Code reads the key once when it starts, not from its environment, so the commands it runs do not inherit it. On Windows it can only be given the key as an environment variable, which its commands can read.'}
            A command that runs with full access can still read another program's environment on this computer, and ${toolName} keeps its own history files, which AgentSutra cannot clean.
            It appears in the agent list as "${toolName} on ${label.trim() || 'Name'}".${apiFormat === 'openai' ? ' Codex speaks only the OpenAI Responses API to a custom service, so the service must offer /responses, not just /chat/completions.' : ''}
            ${toolName} must be installed on this computer.</p>
        </div>

        <details class="mdl-advanced">
          <summary>Advanced</summary>
          <div class="form">
            <label>API format<select class="input" value=${apiFormat} onChange=${event => setApiFormat(event.target.value)}>
              <option value="openai">OpenAI-compatible (Chat Completions)</option><option value="anthropic">Anthropic-compatible (Messages)</option></select></label>
            <label>How the key is sent<select class="input" value=${auth} onChange=${event => setAuth(event.target.value)}>
              <option value="bearer">Authorization: Bearer header</option><option value="api-key">api-key header (Azure)</option><option value="none">No key</option></select>
              ${apiFormat === 'anthropic' && html`<span class="hint">Anthropic-format services always receive the key in an x-api-key header.</span>`}</label>
            <label>Context window, in tokens<input class="input mono" type="number" min="4096" max="2000000" step="1" value=${windowText} onInput=${event => setWindowText(event.target.value)} placeholder=${apiFormat === 'openai' ? '32000' : '100000'} />
              <span class="hint">How much the model can read at once. Long conversations are summarised before they reach it. Leave empty to use ${apiFormat === 'openai' ? '32,000' : '100,000'}.</span></label>
            <label>Environment variable<input class="input mono" value=${keyVar} maxlength="64" onInput=${event => setKeyVar(event.target.value)} placeholder="optional" spellcheck="false" />
              <span class="hint">Used when no key is saved here. Only the name is stored.</span></label>
            ${connection && html`<label class="check"><input type="checkbox" checked=${enabled} onChange=${event => setEnabled(event.target.checked)} /><span>Show in the agent list</span></label>`}
          </div>
        </details>
        ${error && html`<p class="field-error" role="alert">${error}</p>`}
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//>
        <${Button} busy=${busy === 'test'} disabled=${!label.trim() || !!busy} onClick=${() => save(true)}>Save and test<//>
        <${Button} type="submit" kind="primary" busy=${busy === 'save'} disabled=${!label.trim() || !!busy}>Save<//></footer>
    </form>
  <//>`;
}

// ---- one connection -------------------------------------------------------

function TestResult({ result }) {
  if (result.busy) return html`<p class="muted small" role="status"><span class="spinner" /> Asking the service for its models…</p>`;
  if (result.ok) {
    return html`<div class="mdl-result ok" role="status"><${Icon} name="check" size=${15} />
      <div><strong>Connected.</strong> ${result.models.length} ${result.models.length === 1 ? 'model' : 'models'} found.
        ${result.models.length > 0 && html`<div class="tags">${result.models.slice(0, 6).map(name => html`<span class="tag mono">${name}</span>`)}${result.models.length > 6 && html`<span class="tag">+${result.models.length - 6} more</span>`}</div>`}</div></div>`;
  }
  return html`<div class=${'mdl-result ' + (result.kind === 'no-list' ? 'soft' : 'bad')} role="status"><${Icon} name="alert" size=${15} /><div>${result.error}</div></div>`;
}

function Card({ connection, result, onEdit, onTest, onRemove }) {
  const ready = connection.available;
  return html`<article class=${'card mdl-card' + (connection.enabled === false ? ' off' : '')}>
    <div class="card-main">
      <div class="card-title"><${ProviderMark} id=${connection.id} label=${connection.label} size=${22} /><strong>${connection.label}</strong>
        ${connection.enabled === false ? html`<span class="chip">off</span>` : ready ? html`<span class="chip chip-ok">Ready</span>` : html`<span class="chip chip-warn">${connection.reason}</span>`}</div>
      <div class="mdl-facts">
        <span class="mono">${connection.model || 'No model chosen'}</span>
        <span class="muted">${hostOf(connection.baseUrl) || 'No address yet'}</span>
        ${connection.agentTool && html`<span class="muted">Also runs ${connection.api === 'anthropic' ? 'Claude Code' : 'Codex'}</span>`}
        <span class=${'mdl-keyline' + (connection.keySource === 'none' && connection.auth !== 'none' && !connection.ambient ? ' none' : '')}>${keyLine(connection)}</span>
      </div>
      ${result && html`<${TestResult} result=${result} />`}
    </div>
    <div class="card-actions">
      <${Button} size="sm" busy=${result?.busy} onClick=${onTest}>Test<//>
      <${Button} size="sm" onClick=${onEdit} aria-label=${'Edit ' + connection.label}>Edit<//>
      <button class="icon-btn" onClick=${onRemove} aria-label=${'Remove ' + connection.label}><${Icon} name="trash" /></button>
    </div>
  </article>`;
}

// ---- memory and skills ----------------------------------------------------

function MemoryAndSkills() {
  const [memory, setMemory] = useState(null);
  const [text, setText] = useState('');
  const [skills, setSkills] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => {
    setError('');
    Promise.all([api('GET', 'sutra/memory'), api('GET', 'sutra/skills')]).then(([notes, found]) => {
      setMemory(notes); setText(notes.text); setSkills(found);
    }, problem => setError(problem.message));
  };
  useEffect(load, []);
  const save = async () => {
    setBusy(true);
    const result = await attempt(() => api('PUT', 'sutra/memory', { text }), 'Memory saved.');
    setBusy(false);
    if (result) setMemory({ ...memory, text });
  };
  const dirty = memory && text !== memory.text;
  const limit = memory?.limit || 8000;
  return html`<section class="block mdl-notes" aria-labelledby="mdl-notes-h">
    <h2 id="mdl-notes-h">Memory and skills</h2>
    <p class="muted">For the built-in agent, Sutra, whichever service it runs on. Both are plain files you can also edit yourself.</p>
    ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" size=${15} /><span>${error} <button class="mdl-link" onClick=${load}>Try again</button></span></div>`}
    ${!error && !memory && html`<p class="muted">Loading…</p>`}
    ${memory && html`<div class="form">
      <label>Memory
        <textarea class="input mono" rows="7" value=${text} onInput=${event => setText(event.target.value)} spellcheck="false" aria-describedby="mdl-memory-hint"
          placeholder="Notes Sutra should know in every session, for example: We use tabs. Tests run with npm test." />
        <span class="hint" id="mdl-memory-hint">Shown to Sutra at the start of every session; it can add notes here itself. Kept in <code>${memory.path}</code>.</span></label>
      <div class="row"><${Button} kind="primary" busy=${busy} disabled=${!dirty || text.length > limit} onClick=${save}>Save<//>
        <span class=${'small ' + (text.length > limit ? 'bad' : 'muted')}>${text.length.toLocaleString()} of ${limit.toLocaleString()} characters</span></div>
    </div>`}
    ${skills && html`<div class="mdl-skills">
      <h3>Skills</h3>
      ${!skills.skills.length ? html`<p class="muted">No skills yet.</p>` : html`<ul class="plain">${skills.skills.map(skill => html`<li key=${skill.path}>
        <strong>${skill.name}</strong>${skill.description && html`<div class="muted">${skill.description}</div>`}<code class="mdl-path">${skill.path}</code></li>`)}</ul>`}
      <p class="hint">To add a skill, make a folder containing a <code>SKILL.md</code> file in <code>${skills.dir}</code>, for example <code>release/SKILL.md</code>. Sutra also reads <code>.agentsutra/skills</code> and <code>.claude/skills</code> inside a project.</p>
    </div>`}
  </section>`;
}

// ---- the page -------------------------------------------------------------

export function ModelsView() {
  const providers = useStore(s => s.providers);
  const dataDir = useStore(s => s.dataDir);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [results, setResults] = useState({});
  const [dialog, setDialog] = useState(null);
  const trigger = useRef(null);

  const load = () => api('GET', 'models').then(next => { setData(next); setError(''); }, problem => setError(problem.message));
  // The agent list changes whenever a connection or key does, so reload with it.
  useEffect(() => { load(); }, [providers]);

  // Dialogs hand focus back to the button that opened them.
  const show = next => { if (!dialog) trigger.current = document.activeElement; setDialog(next); };
  const hide = () => {
    setDialog(null);
    setTimeout(() => { const target = trigger.current?.isConnected ? trigger.current : document.querySelector('.mdl-add'); target?.focus(); }, 0);
  };

  const test = async connection => {
    setResults(current => ({ ...current, [connection.id]: { busy: true } }));
    let result;
    try { result = await api('POST', 'models/' + connection.id + '/test', {}); } catch (problem) { result = { ok: false, error: problem.message }; }
    setResults(current => ({ ...current, [connection.id]: result }));
  };

  const connections = data?.connections || [];
  const presetOf = connection => data.catalog.find(entry => entry.id === connection.preset) || { id: connection.preset, label: connection.label, api: connection.api };

  return html`<main class="page">
    <div class="page-inner">
      <header class="page-head">
        <div><h1>Models</h1>
          <p class="lede">Connect a model service with your own key, then run it from New session like any other agent. Every connection is its own agent, so you can put several side by side on one task.</p></div>
        <${Button} kind="primary" icon="plus" disabled=${!data} class="mdl-add" onClick=${() => show({ type: 'pick' })}>Add a model<//>
      </header>

      ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" size=${15} /><span>${error} <button class="mdl-link" onClick=${load}>Try again</button></span></div>`}
      ${!data && !error && html`<p class="muted">Loading…</p>`}
      ${data && !connections.length && html`<${Empty} icon="sparkle" title="No model connections yet">
        Add OpenRouter, OpenAI, Gemini, DeepSeek, a local Ollama server or any other service. Your key is saved on this machine and used only for that service.
        <div><${Button} kind="primary" icon="plus" onClick=${() => show({ type: 'pick' })}>Add a model<//></div><//>`}
      ${connections.length > 0 && html`<div class="cards">${connections.map(connection => html`<${Card} key=${connection.id} connection=${connection} result=${results[connection.id]}
        onTest=${() => test(connection)} onEdit=${() => show({ type: 'form', connection, preset: presetOf(connection) })} onRemove=${() => show({ type: 'remove', connection })} />`)}</div>`}
      ${data && html`<p class="hint">The built-in agent called Sutra, configured on the <a href="#/agents">Agents</a> page, keeps working as before.</p>`}

      <${MemoryAndSkills} />
    </div>

    ${dialog?.type === 'pick' && html`<${Picker} groups=${data.groups} catalog=${data.catalog} onClose=${hide} onPick=${preset => setDialog({ type: 'form', preset })} />`}
    ${dialog?.type === 'form' && html`<${ConnectionForm} key=${dialog.connection?.id || dialog.preset.id} preset=${dialog.preset} connection=${dialog.connection} dataDir=${dataDir}
      tested=${dialog.connection && results[dialog.connection.id]?.ok ? results[dialog.connection.id].models : null} onClose=${hide}
      onSaved=${(saved, andTest, stay, keyRemoved) => { load(); if (stay) return; hide(); if (andTest) test(saved); else toast(keyRemoved ? 'Saved. The saved key was removed because the address changed.' : 'Saved.', 'ok'); }} />`}
    ${dialog?.type === 'remove' && html`<${Confirm} title=${'Remove ' + dialog.connection.label + '?'} danger action="Remove"
      body=${'This removes the connection' + (dialog.connection.keySource === 'saved' ? ' and the key saved for it' : '') + '. Sessions already started with it keep their history.'}
      onConfirm=${async () => { if (await attempt(() => api('DELETE', 'models/' + dialog.connection.id), 'Removed.')) load(); }} onClose=${hide} />`}
  </main>`;
}
