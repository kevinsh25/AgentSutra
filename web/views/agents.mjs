import { html, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Icon, Modal, ProviderMark } from '/ui.mjs';

function CustomForm({ onSave, onClose }) {
  const [label, setLabel] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  return html`<${Modal} title="Add a custom agent" onClose=${onClose}>
    <form onSubmit=${event => { event.preventDefault(); if (command.trim()) onSave({ label: label.trim() || command.trim(), command: command.trim(), args: args.trim() ? args.trim().split(/\s+/) : [] }); }}>
      <div class="modal-body form">
        <p class="muted">Any agent that speaks the <a href="https://agentclientprotocol.com" target="_blank" rel="noopener noreferrer">Agent Client Protocol</a> over stdio works here. Enter the command that starts it in ACP mode.</p>
        <label>Name<input class="input" value=${label} onInput=${event => setLabel(event.target.value)} placeholder="My agent" /></label>
        <label>Command<input class="input mono" value=${command} onInput=${event => setCommand(event.target.value)} placeholder="my-agent" /></label>
        <label>Arguments<input class="input mono" value=${args} onInput=${event => setArgs(event.target.value)} placeholder="acp" /></label>
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" disabled=${!command.trim()}>Add agent<//></footer>
    </form>
  <//>`;
}

function SutraSettings({ settings }) {
  const [draft, setDraft] = useState(settings.sutra || {});
  const [busy, setBusy] = useState(false);
  const field = key => event => setDraft({ ...draft, [key]: event.target.value });
  const anthropic = draft.api !== 'openai';
  const save = async () => { setBusy(true); await attempt(() => api('PUT', 'settings', { sutra: draft }), 'Saved.'); setBusy(false); };
  return html`<div class="sutra-form form">
    <label>Model API
      <select class="input" value=${draft.api || 'anthropic'} onChange=${field('api')}>
        <option value="anthropic">Anthropic (Claude)</option>
        <option value="openai">OpenAI-compatible (OpenAI, OpenRouter, Ollama, LM Studio…)</option>
      </select></label>
    <label>Model<input class="input mono" value=${draft.model || ''} onInput=${field('model')} placeholder=${anthropic ? 'claude-opus-5-5 (default)' : 'model name, required'} /></label>
    <label>Base URL<input class="input mono" value=${draft.baseUrl || ''} onInput=${field('baseUrl')} placeholder=${anthropic ? 'https://api.anthropic.com (default)' : 'https://api.openai.com/v1 (default), or http://localhost:11434/v1'} /></label>
    <label>API key variable<input class="input mono" value=${draft.keyVar || ''} onInput=${field('keyVar')} placeholder=${anthropic ? 'ANTHROPIC_API_KEY (default)' : 'OPENAI_API_KEY (default)'} />
      <span class="hint">The name of an environment variable. The key itself is read from the environment AgentSutra starts in and is never saved.${anthropic ? ' If you use the Anthropic CLI, `ant auth login` works too.' : ''}</span></label>
    <div><${Button} kind="primary" busy=${busy} onClick=${save}>Save<//></div>
  </div>`;
}

export function AgentsView() {
  const providers = useStore(s => s.providers);
  const settings = useStore(s => s.settings);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState('');
  const refresh = async () => { setBusy(true); await attempt(async () => { await api('POST', 'providers/refresh', {}); await api('PUT', 'settings', {}); }); setBusy(false); };
  const setAgent = (id, patch) => attempt(() => api('PUT', 'settings', { agents: { [id]: patch } }));
  const custom = settings.customAgents || [];
  const saveCustom = list => attempt(() => api('PUT', 'settings', { customAgents: list }));

  return html`<main class="page">
    <div class="page-inner">
      <header class="page-head">
        <div><h1>Agents</h1>
          <p class="lede">AgentSutra drives the agent CLIs already on your machine, with their own logins and settings. Install one and it shows up here.</p></div>
        <div class="row"><${Button} icon="refresh" busy=${busy} onClick=${refresh}>Detect again<//>
          <${Button} kind="primary" icon="plus" onClick=${() => setAdding(true)}>Custom agent<//></div>
      </header>
      <div class="cards">${[...providers].sort((a, b) => Number(b.available) - Number(a.available)).map(provider => {
        const override = settings.agents?.[provider.id] || {};
        const isCustom = provider.custom;
        return html`<article class=${'card' + (provider.available ? '' : ' off')} key=${provider.id}>
          <div class="card-main">
            <div class="card-title"><${ProviderMark} id=${provider.id} label=${provider.label} size=${22} /><strong>${provider.label}</strong>
              ${provider.available ? html`<span class="chip chip-ok">ready${provider.version ? ' · ' + provider.version : ''}</span>` : html`<span class="chip">${provider.enabled === false ? 'off' : 'not set up'}</span>`}
              ${settings.defaultProvider === provider.id && html`<span class="chip">default</span>`}</div>
            <p class="muted">${provider.note}</p>
            ${provider.kind === 'sutra' && !provider.connectionId && html`<p class="small muted">Connect more model services under <a href="#/models">Models</a>.</p>`}
            ${!provider.available && provider.enabled !== false && html`<p class="small">${provider.reason}${provider.install ? html` Install with <code>${provider.install}</code>, sign in once in a terminal, then choose Detect again.`
              : provider.guide ? html` Follow <a href=${provider.guide} target="_blank" rel="noopener noreferrer">its install guide</a>, sign in once in a terminal, then choose Detect again.` : ''}</p>`}
            ${provider.path && html`<code class="card-cmd">${provider.path} ${(provider.args || []).join(' ')}</code>`}
            ${provider.kind === 'sutra' && open === 'sutra' && html`<${SutraSettings} settings=${settings} />`}
            ${open === provider.id && provider.kind !== 'sutra' && !provider.demo && !isCustom && html`<form class="row" onSubmit=${event => { event.preventDefault(); setAgent(provider.id, { command: event.target.command.value.trim() }); }}>
              <input class="input mono" name="command" defaultValue=${override.command || ''} placeholder=${'Path to the ' + provider.command + ' executable (leave empty to search PATH)'} />
              <${Button} type="submit">Save<//></form>`}
          </div>
          <div class="card-actions">
            ${provider.connectionId && html`<a class="btn btn-sm" href="#/models">Manage</a>`}
            ${!provider.demo && !isCustom && !provider.connectionId && html`<label class="switch" title=${provider.enabled === false ? 'Turn on' : 'Turn off'}>
              <input type="checkbox" checked=${provider.enabled !== false} onChange=${event => setAgent(provider.id, { enabled: event.target.checked })} /><span /></label>`}
            ${provider.available && settings.defaultProvider !== provider.id && html`<${Button} size="sm" onClick=${() => attempt(() => api('PUT', 'settings', { defaultProvider: provider.id }))}>Make default<//>`}
            ${!provider.demo && !isCustom && !provider.connectionId && html`<button class="icon-btn" onClick=${() => setOpen(open === provider.id ? '' : provider.id)} aria-label=${'Configure ' + provider.label} aria-expanded=${open === provider.id}><${Icon} name="gear" /></button>`}
            ${isCustom && html`<button class="icon-btn" onClick=${() => saveCustom(custom.filter(agent => agent.id !== provider.id))} aria-label=${'Remove ' + provider.label}><${Icon} name="trash" /></button>`}
          </div>
        </article>`; })}</div>
      <p class="hint">Agents run with your user account's permissions. The permission mode you pick for a session decides what they may do without asking.</p>
    </div>
    ${adding && html`<${CustomForm} onClose=${() => setAdding(false)} onSave=${async agent => { if (await saveCustom([...custom, agent])) setAdding(false); }} />`}
  </main>`;
}
