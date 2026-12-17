import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { setupUnsettled } from '/views/setup.mjs';
import { Button, Icon, Modal } from '/ui.mjs';
import { serverOrigin } from '/preview-host.mjs';

// A project's actions: named programs the person runs in a session's folder with one click. The program is the one saved
// in the project (only the person sets it, in the dialog below); a button only asks the app to run it. Output is shown as text.
if (typeof document !== 'undefined' && !document.querySelector('link[href="/actions.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/actions.css' }));

const POLL_MS = 1500;
const stateText = action => {
  switch (action.status) {
    case 'running': return 'Running';
    case 'passed': return 'Exit 0';
    case 'failed': return action.exitCode === null || action.exitCode === undefined ? 'Failed' : 'Exit ' + action.exitCode;
    case 'stopped': return 'Stopped';
    case 'error': return action.timedOut ? 'Timed out' : 'Did not start';
    default: return 'Not run';
  }
};
const KIND = { running: 'chip-info', passed: 'chip-ok', failed: 'chip-bad', error: 'chip-bad', stopped: 'chip-warn' };

// Where a running program's link goes: the port is a number the app picked, and nothing else is put in the address.
function PortLink({ action }) {
  if (!action.port || action.status !== 'running') return null;
  if (action.reach === 'none') return html`<span class="muted small">No link: this project's sandbox has no network, so the port cannot be reached from this computer. Turn the sandbox's network on to publish it.</span>`;
  // Never on the name the app itself is served from: the app's cookie belongs to that name and would be sent to the program (docs/preview.md).
  const url = serverOrigin(location.hostname, action.port);
  if (!url) return html`<span class="muted small">No link: open the app at http://127.0.0.1, so the program's page can be shown under a name that holds none of its cookies. The program listens on port ${Number(action.port)}.</span>`;
  return html`<a class="small mono" href=${url} target="_blank" rel="noopener noreferrer" title="Opens the program's port on this computer. It works only if the program listens on the PORT it was given.">${url}</a>`;
}

function Action({ session, action, open, onToggle }) {
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState('');
  const pre = useRef();
  const running = action.status === 'running';
  useEffect(() => {
    if (!open) return;
    let live = true;
    const load = () => api('GET', 'sessions/' + session.id + '/actions/' + encodeURIComponent(action.id)).then(data => { if (live) setOutput(data.output); }, () => {});
    load();
    const timer = running ? setInterval(load, POLL_MS) : null;
    return () => { live = false; clearInterval(timer); };
  }, [open, running, action.startedAt, action.finishedAt, session.id, action.id]);
  useEffect(() => { if (pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [output, open]);
  const act = async method => {
    setBusy(true);
    const result = await attempt(() => api(method, 'sessions/' + session.id + '/actions/' + encodeURIComponent(action.id), {}));
    setBusy(false);
    if (result && method === 'POST') onToggle(true);
  };
  return html`<li class="action">
    <div class="action-row">
      ${running ? html`<${Button} size="sm" icon="stop" busy=${busy} onClick=${() => act('DELETE')} title=${'Stop ' + action.name}>Stop ${action.name}<//>`
        : html`<${Button} size="sm" icon="play" busy=${busy} disabled=${setupUnsettled(session)} onClick=${() => act('POST')} title=${setupUnsettled(session) ? 'Not while setup is running or waiting for your answer' : 'Run ' + action.name + ' in this session\'s folder'}>${action.name}<//>`}
      <span class=${'chip ' + (KIND[action.status] || '')}>${running && html`<span class="spinner" />`}${stateText(action)}</span>
      ${action.longRunning && !running && html`<span class="muted small">keeps running</span>`}
      <${PortLink} action=${action} />
      ${action.portHeld && !running && html`<span class="muted small">Port ${Number(action.port)} is still in use. Stop ends the program and what it started in its process group, not a program that detached itself (for example docker compose up -d).</span>`}
      <button type="button" class="btn btn-sm" aria-expanded=${open} onClick=${() => onToggle(!open)}>${open ? 'Hide output' : 'Output'}</button>
    </div>
    ${open && html`<pre class="action-out mono" ref=${pre} tabindex="0" aria-label=${'Output of ' + action.name}>${output || (running ? 'Nothing printed yet.' : action.status === 'idle' ? 'Not run in this session yet.' : 'It printed nothing.')}</pre>`}
  </li>`;
}

// The strip in the session view. Nothing shows for a project without actions, or on a paired device (the server refuses both).
export function ActionsStrip({ session }) {
  const device = useStore(s => s.remote?.device);
  const defined = useStore(s => s.projects.find(project => project.id === session.projectId)?.actions);
  const [list, setList] = useState([]);
  const [opened, setOpened] = useState({});
  const sig = JSON.stringify([session.actions || null, (defined || []).map(action => action.id + action.name)]);
  useEffect(() => {
    if (device || !defined?.length || session.closed) { setList([]); return; }
    let live = true;
    api('GET', 'sessions/' + session.id + '/actions').then(data => { if (live) setList(data.actions); }, () => {});
    return () => { live = false; };
  }, [session.id, sig, device, session.closed]);
  if (device || !defined?.length || !list.length || session.closed) return null;
  return html`<section class="actions-strip" aria-label="Actions">
    <span class="muted small actions-label">Actions</span>
    <ul class="actions-list">${list.map(action => html`<${Action} key=${action.id} session=${session} action=${action}
      open=${!!opened[action.id]} onToggle=${value => setOpened(current => ({ ...current, [action.id]: value }))} />`)}</ul>
  </section>`;
}

// ---- the project's actions dialog ----------------------------------------------------------------
const blank = () => ({ id: '', name: '', command: '', args: '', limit: '900', longRunning: false });
const draftOf = action => ({ id: action.id, name: action.name, command: action.command, args: (action.args || []).join('\n'), limit: String(action.timeoutSeconds || 900), longRunning: !!action.longRunning });

export function ActionsSettings({ project, onClose }) {
  const [rows, setRows] = useState(() => (project.actions || []).map(draftOf));
  const [busy, setBusy] = useState(false);
  const set = (index, patch) => setRows(current => current.map((row, at) => at === index ? { ...row, ...patch } : row));
  const move = (index, by) => setRows(current => { const next = [...current]; const [row] = next.splice(index, 1); next.splice(index + by, 0, row); return next; });
  const save = async value => {
    setBusy(true);
    const result = await attempt(() => api('PATCH', 'projects/' + project.id, { actions: value }), value ? 'Saved the actions for ' + project.name + '.' : 'Removed the actions from ' + project.name + '.');
    setBusy(false);
    if (result) onClose();
  };
  const submit = event => {
    event.preventDefault();
    save(rows.length ? rows.map(row => ({
      ...(row.id ? { id: row.id } : {}), name: row.name.trim(), command: row.command.trim(),
      args: row.args.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== ''),
      longRunning: row.longRunning, timeoutSeconds: row.longRunning ? null : Number(row.limit)
    })) : null);
  };
  return html`<${Modal} title=${'Actions for ' + project.name} onClose=${onClose} wide>
    <form onSubmit=${submit}>
      <div class="modal-body form">
        <div class="notice notice-info check-warn"><${Icon} name="shield" size=${15} /><span>Each action runs a program on this computer, in the folder of the session you run it in, with your user's permissions, unless the project has a sandbox turned on (Sandbox… on the dashboard); then it runs in the container. Only you can set them, and only here. Nothing in a repository is read for them, and agents are not told about them.</span></div>
        ${rows.length === 0 && html`<p class="muted">No actions yet. Add one, for example Test with the program <code>npm</code> and the argument <code>test</code>.</p>`}
        ${rows.map((row, index) => html`<fieldset class="action-form" key=${row.id || 'new-' + index}>
          <legend>${row.name.trim() || 'Action ' + (index + 1)}</legend>
          <label>Name<input class="input" value=${row.name} onInput=${event => set(index, { name: event.target.value })} placeholder="Test" required maxlength="40" /></label>
          <label>Program<input class="input mono" value=${row.command} onInput=${event => set(index, { command: event.target.value })} placeholder="npm" required maxlength="500" />
            <span class="hint">A program name such as <code>npm</code> or <code>node</code>, or a full path. Do not put arguments here.</span></label>
          <label>Arguments, one per line<textarea class="input mono" rows="3" value=${row.args} onInput=${event => set(index, { args: event.target.value })} placeholder=${'test\n--silent'} spellcheck="false"></textarea>
            <span class="hint">Each line is passed as one argument, exactly as written. There is no shell, so quotes, <code>&&</code> and <code>|</code> have no special meaning.</span></label>
          <label class="check"><input type="checkbox" checked=${row.longRunning} onChange=${event => set(index, { longRunning: event.target.checked })} />
            <span>Keeps running, such as a dev server</span></label>
          ${row.longRunning ? html`<span class="hint">No time limit. It is given a free port in the environment variable <code>PORT</code> (and <code>AGENTSUTRA_PORT</code>) and is stopped with its Stop button, when the session is deleted or discarded, or when the app closes. The program must read <code>PORT</code> itself.</span>`
            : html`<label>Time limit in seconds<input class="input mono" type="number" min="1" max="7200" step="1" value=${row.limit} onInput=${event => set(index, { limit: event.target.value })} /></label>`}
          <div class="row wrap">
            <${Button} size="sm" disabled=${index === 0} onClick=${() => move(index, -1)} title="Move up">Move up<//>
            <${Button} size="sm" disabled=${index === rows.length - 1} onClick=${() => move(index, 1)} title="Move down">Move down<//>
            <span class="spacer" />
            <${Button} size="sm" kind="ghost-danger" onClick=${() => setRows(current => current.filter((_, at) => at !== index))}>Remove<//>
          </div>
        </fieldset>`)}
        <div><${Button} icon="plus" disabled=${rows.length >= 12} onClick=${() => setRows(current => [...current, blank()])}>Add an action<//> <span class="muted small">${rows.length} of 12</span></div>
      </div>
      <footer>
        ${(project.actions?.length || 0) > 0 && html`<${Button} kind="ghost-danger" disabled=${busy} onClick=${() => save(null)}>Remove all actions<//>`}<span class="spacer" />
        <${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" busy=${busy}>Save<//>
      </footer>
    </form>
  <//>`;
}
