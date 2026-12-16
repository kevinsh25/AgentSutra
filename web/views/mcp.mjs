import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, toast, useStore } from '/store.mjs';
import { Button, Confirm, Empty, Icon, Modal, copyText } from '/ui.mjs';

// Split a command line into arguments, honouring quotes.
function splitArgs(text) {
  const out = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const match of text.matchAll(pattern)) out.push(match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2] ?? match[3]);
  return out;
}
const joinArgs = args => args.map(arg => /[\s"']/.test(arg) || arg === '' ? JSON.stringify(arg) : arg).join(' ');

function ServerForm({ server, names, onSave, onClose }) {
  const [name, setName] = useState(server?.name || '');
  const [command, setCommand] = useState(server?.command || '');
  const [args, setArgs] = useState(server ? joinArgs(server.args) : '');
  const [env, setEnv] = useState(server ? server.envVars.join(' ') : '');
  const [busy, setBusy] = useState(false);
  const problem = !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) ? 'The name must start with a letter and use only letters, digits, - and _.'
    : names.includes(name) && name !== server?.name ? 'Another server already has this name.'
    : !command.trim() ? 'Enter the command that starts the server.'
    : env.trim() && !env.trim().split(/[\s,]+/).every(v => /^[A-Za-z_][A-Za-z_0-9]*$/.test(v)) ? 'Environment variables are names only, such as GITHUB_TOKEN.' : '';
  const save = async event => {
    event.preventDefault();
    if (problem) return;
    setBusy(true);
    await onSave({ name, command: command.trim(), args: splitArgs(args), envVars: env.trim() ? env.trim().split(/[\s,]+/) : [], enabled: server?.enabled ?? true });
    setBusy(false);
  };
  return html`<${Modal} title=${server ? 'Edit ' + server.name : 'Add an MCP server'} onClose=${onClose}>
    <form onSubmit=${save}>
      <div class="modal-body form">
        <label>Name<input class="input mono" value=${name} onInput=${event => setName(event.target.value)} placeholder="github" /></label>
        <label>Command<input class="input mono" value=${command} onInput=${event => setCommand(event.target.value)} placeholder="npx" /></label>
        <label>Arguments<input class="input mono" value=${args} onInput=${event => setArgs(event.target.value)} placeholder="-y @modelcontextprotocol/server-github" /></label>
        <label>Environment variables to pass through
          <input class="input mono" value=${env} onInput=${event => setEnv(event.target.value)} placeholder="GITHUB_TOKEN" />
          <span class="hint">Names only. Values are read from the environment AgentSutra was started in and are never written to disk.</span></label>
        ${problem && (name || command) && html`<p class="field-error">${problem}</p>`}
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" busy=${busy} disabled=${!!problem}>Save<//></footer>
    </form>
  <//>`;
}

export function McpView() {
  const settings = useStore(s => s.settings);
  const [manifest, setManifest] = useState(null);
  const [reports, setReports] = useState({});
  const [checking, setChecking] = useState('');
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [client, setClient] = useState('claude');
  const [snippet, setSnippet] = useState('');
  const load = () => api('GET', 'mcp').then(setManifest);
  useEffect(() => { load(); }, []);
  const servers = manifest?.servers || [];
  const enabled = servers.filter(server => server.enabled && !server.error);
  useEffect(() => {
    if (!enabled.length) { setSnippet(''); return; }
    api('GET', 'mcp/export?client=' + client).then(data => setSnippet(data.text), () => setSnippet(''));
  }, [client, JSON.stringify(servers)]);

  const save = async list => {
    const result = await attempt(() => api('PUT', 'mcp', { servers: list.map(({ error, ...rest }) => rest) }));
    if (result) setManifest(result);
    return result;
  };
  const check = async name => {
    setChecking(name || 'all');
    const result = await attempt(() => api('POST', 'mcp/probe', name ? { name } : {}));
    if (result) setReports(current => ({ ...current, ...Object.fromEntries(result.reports.map(report => [report.server, report])) }));
    setChecking('');
  };

  return html`<main class="page">
    <div class="page-inner">
      <header class="page-head">
        <div><h1>MCP servers</h1>
          <p class="lede">Define each tool server once. Every agent session gets the same servers, and secrets stay in your environment instead of in each client's settings.</p></div>
        <div class="row"><${Button} icon="refresh" busy=${checking === 'all'} disabled=${!enabled.length} onClick=${() => check()}>Check all<//>
          <${Button} kind="primary" icon="plus" onClick=${() => setEditing({})}>Add server<//></div>
      </header>

      <label class="check setting">
        <input type="checkbox" checked=${settings.shareMcp !== false} onChange=${event => attempt(() => api('PUT', 'settings', { shareMcp: event.target.checked }))} />
        <span>Give these servers to every new agent session</span></label>
      ${manifest?.error && html`<div class="notice notice-error"><${Icon} name="alert" size=${15} /><span>${manifest.error} Fix <code>${manifest.path}</code> by hand, or add a server to replace it.</span></div>`}

      ${!manifest ? html`<p class="muted">Loading…</p>` : !servers.length ? html`<${Empty} icon="plug" title="No servers yet">
          Add a Model Context Protocol server to give your agents extra tools, such as a database, an issue tracker or a browser.<//>`
        : html`<div class="cards">${servers.map(server => {
            const report = reports[server.name];
            return html`<article class=${'card' + (server.enabled ? '' : ' off')} key=${server.name}>
              <div class="card-main">
                <div class="card-title"><${Icon} name="plug" size=${16} /><strong>${server.name}</strong>
                  ${server.error ? html`<span class="chip chip-bad">invalid</span>` : !server.enabled ? html`<span class="chip">off</span>`
                    : report?.ok ? html`<span class="chip chip-ok">ready · ${report.tools.length} ${report.tools.length === 1 ? 'tool' : 'tools'}</span>`
                    : report ? html`<span class="chip chip-bad">failed</span>` : null}</div>
                <code class="card-cmd">${server.command} ${joinArgs(server.args)}</code>
                ${server.envVars.length > 0 && html`<div class="muted small">Passes ${server.envVars.join(', ')}</div>`}
                ${server.error && html`<div class="field-error">${server.error}</div>`}
                ${report && !report.ok && html`<div class="field-error">${report.error}</div>`}
                ${report?.ok && report.tools.length > 0 && html`<div class="tags">${report.tools.map(tool => html`<span class="tag mono">${tool}</span>`)}</div>`}
              </div>
              <div class="card-actions">
                <label class="switch" title=${server.enabled ? 'Turn off' : 'Turn on'}><input type="checkbox" checked=${server.enabled} disabled=${!!server.error}
                  onChange=${event => save(servers.map(entry => entry.name === server.name ? { ...entry, enabled: event.target.checked } : entry))} /><span /></label>
                <${Button} size="sm" busy=${checking === server.name} disabled=${!server.enabled || !!server.error} onClick=${() => check(server.name)}>Check<//>
                <button class="icon-btn" onClick=${() => setEditing(server)} aria-label=${'Edit ' + server.name}><${Icon} name="edit" /></button>
                <button class="icon-btn" onClick=${() => setRemoving(server)} aria-label=${'Remove ' + server.name}><${Icon} name="trash" /></button>
              </div>
            </article>`; })}</div>`}

      ${enabled.length > 0 && html`<section class="block">
        <h2>Use the same servers in another client</h2>
        <p class="muted">Paste this into the client's settings. Each entry starts the AgentSutra launcher, so the manifest stays the single source of truth.</p>
        <div class="tabs" role="tablist">${[['claude', 'Claude Desktop'], ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['vscode', 'VS Code'], ['gemini', 'Gemini CLI'], ['antigravity', 'Antigravity'],
          ['opencode', 'OpenCode'], ['hermes', 'Hermes'], ['kiro', 'Kiro'], ['zed', 'Zed']].map(([id, label]) =>
          html`<button role="tab" aria-selected=${client === id} class=${client === id ? 'on' : ''} onClick=${() => setClient(id)}>${label}</button>`)}
          <span class="spacer" /><${Button} size="sm" icon="copy" onClick=${async () => toast(await copyText(snippet) ? 'Copied.' : 'Copy failed. Select the text instead.', 'ok')}>Copy<//></div>
        <pre class="code"><code>${snippet}</code></pre>
      </section>`}
      <p class="hint">Checking a server starts its command with your permissions and lists its tools without calling them. Only add servers you trust.</p>
    </div>
    ${editing && html`<${ServerForm} server=${editing.name ? editing : null} names=${servers.map(server => server.name)} onClose=${() => setEditing(null)}
      onSave=${async next => { const list = editing.name ? servers.map(entry => entry.name === editing.name ? next : entry) : [...servers, next];
        if (await save(list)) { setEditing(null); setReports(({ [editing.name]: gone, ...rest }) => rest); } }} />`}
    ${removing && html`<${Confirm} title=${'Remove ' + removing.name + '?'} danger action="Remove" body="The server is removed from the manifest. Sessions that are already running keep it until they restart."
      onConfirm=${() => save(servers.filter(entry => entry.name !== removing.name))} onClose=${() => setRemoving(null)} />`}
  </main>`;
}
