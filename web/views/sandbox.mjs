import { html, useState } from '/vendor/preact-htm.mjs';
import { api, attempt } from '/store.mjs';
import { Button, Icon, Modal } from '/ui.mjs';

// The project's sandbox: commands the app runs for its sessions go into a container made with the person's own docker or
// podman. Only this dialog (the person) sets it; an agent, a session or a repository file cannot.
export function SandboxSettings({ project, onClose }) {
  const current = project.sandbox;
  const [engine, setEngine] = useState(current?.engine || 'docker');
  const [image, setImage] = useState(current?.image || '');
  const [network, setNetwork] = useState(current?.network || 'none');
  const [memoryMb, setMemoryMb] = useState(String(current?.memoryMb || 2048));
  const [cpus, setCpus] = useState(String(current?.cpus || 2));
  const [pidsLimit, setPidsLimit] = useState(String(current?.pidsLimit || 512));
  const [runAsRoot, setRunAsRoot] = useState(current?.runAsRoot === true);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState(null);
  const settings = () => ({ engine, image: image.trim(), network, memoryMb: Number(memoryMb), cpus: Number(cpus), pidsLimit: Number(pidsLimit), ...(runAsRoot ? { runAsRoot: true } : {}) });
  const save = async sandbox => {
    setBusy(true);
    const result = await attempt(() => api('PATCH', 'projects/' + project.id, { sandbox }), sandbox ? 'Turned the sandbox on for ' + project.name + '.' : 'Turned the sandbox off for ' + project.name + '.');
    setBusy(false);
    if (result) onClose();
  };
  const check = async () => {
    setBusy(true); setReport(null);
    const result = await attempt(() => api('POST', 'projects/' + project.id + '/sandbox', { sandbox: settings() }));
    setBusy(false);
    if (result) setReport(result);
  };
  const submit = event => { event.preventDefault(); save(settings()); };
  return html`<${Modal} title=${'Sandbox for ' + project.name} onClose=${onClose} wide>
    <form onSubmit=${submit}>
      <div class="modal-body form">
        <div class="notice notice-info check-warn"><${Icon} name="shield" size=${15} /><span>With the sandbox on, this project's checks, its Commands panel and the built-in agent's shell tool run inside a container made with your own ${engine}. It lowers what a command can reach. It is not a guarantee: a flaw in the engine or the kernel can still let a program out.</span></div>
        <div class="notice notice-warn check-warn"><${Icon} name="alert" size=${15} /><span>Still on this computer, as you: external agents (Claude Code, Codex, Gemini CLI, opencode, Goose, Hermes and other ACP agents), the built-in agent's file tools, MCP servers and the per-session terminal. The terminal is not sandboxed.</span></div>
        <label>Engine<select class="input" value=${engine} onChange=${event => { setEngine(event.target.value); setReport(null); }}><option value="docker">docker</option><option value="podman">podman</option></select></label>
        <label>Image<input class="input mono" value=${image} onInput=${event => { setImage(event.target.value); setReport(null); }} placeholder="node:22" required maxlength="200" spellcheck="false" />
          <span class="hint">An image already on this computer. The app never downloads one. The tools your commands need must be in the image, because with the network off nothing can be installed. Nothing in the repository, such as a Dockerfile or devcontainer.json, is read.</span></label>
        <label>Network<select class="input" value=${network} onChange=${event => setNetwork(event.target.value)}><option value="none">Off (recommended)</option><option value="on">On</option></select>
          <span class="hint">${network === 'none' ? 'Off: the container has no network at all. Package installs and downloads fail.' : 'On: the container uses the engine\'s default network. It can reach the internet and other machines on your local network.'}</span></label>
        <div class="row wrap">
          <label>Memory in MB<input class="input mono" type="number" min="64" max="262144" step="1" value=${memoryMb} onInput=${event => setMemoryMb(event.target.value)} /></label>
          <label>CPUs<input class="input mono" type="number" min="0.1" max="128" step="0.1" value=${cpus} onInput=${event => setCpus(event.target.value)} /></label>
          <label>Most processes<input class="input mono" type="number" min="16" max="65536" step="1" value=${pidsLimit} onInput=${event => setPidsLimit(event.target.value)} /></label>
        </div>
        <label class="check"><input type="checkbox" checked=${runAsRoot} onChange=${event => { setRunAsRoot(event.target.checked); setReport(null); }} /> Run as root in the container
          <span class="hint">Only needed when AgentSutra itself runs as root. Commands in the container then run as root too, and files they make in the session's folder belong to root. Without this, the sandbox refuses to start as root.</span></label>
        <span class="hint">Only the session's folder is shared with the container, with write access, plus the repository's Git folder for reading. Commits are made by the app; <code>git commit</code> inside the container fails. If the sandbox cannot start, the command is refused and is not run on this computer.</span>
        ${report && html`<div class=${'notice ' + (report.image?.present ? 'notice-info' : 'notice-warn')} role="status"><span>${report.message}${report.pull && !report.image?.present ? html` <code class="mono">${report.pull}</code>` : ''}</span></div>`}
      </div>
      <footer>
        ${current && html`<${Button} kind="ghost-danger" disabled=${busy} onClick=${() => save(null)}>Turn the sandbox off<//>`}
        <${Button} disabled=${busy || !image.trim()} onClick=${check}>Check<//><span class="spacer" />
        <${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" busy=${busy}>Save<//>
      </footer>
    </form>
  <//>`;
}
