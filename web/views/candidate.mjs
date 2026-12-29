import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, go, toast, useStore } from '/store.mjs';
import { Button, Icon, Modal, ModeSelect, copyText } from '/ui.mjs';

// Parts shared by the compare view, the session view and the dashboard: the check result,
// the pick, and the actions that hand a candidate on (hand off, patch, review brief).

const LABEL = { passed: 'Check passed', failed: 'Check failed', running: 'Checking…', stopped: 'Check stopped', error: 'Check did not finish' };
const KIND = { passed: 'chip-ok', failed: 'chip-bad', error: 'chip-bad', stopped: 'chip-warn' };
const working = session => session.status === 'running' || session.status === 'waiting';
const hasTree = session => !!session.worktree && !session.worktree.removed && !session.closed;
export const useProject = id => useStore(s => s.projects.find(project => project.id === id));
export const commandLine = check => [check.command, ...check.args].join(' ');

export function CheckChip({ session, onClick }) {
  const project = useProject(session.projectId);
  const check = session.check;
  const text = check ? LABEL[check.status] : project?.check ? 'Not checked yet' : 'No check';
  const detail = !check ? (project?.check ? 'The check has not run for this candidate.' : 'This project has no check. Set one from the project card on the dashboard.')
    : check.status === 'failed' ? 'The program ended with exit code ' + check.exitCode + '.' : check.status === 'passed' ? 'The program ended with exit code 0.' : '';
  const inner = html`${check?.status === 'running' && html`<span class="spinner" />`}${text}`;
  const cls = 'chip chip-check ' + (check ? KIND[check.status] || '' : 'muted');
  return onClick ? html`<button type="button" class=${cls} title=${(detail + ' Show the output.').trim()} onClick=${onClick}>${inner}</button>`
    : html`<span class=${cls} title=${detail}>${inner}</span>`;
}

export function PickedChip({ session }) {
  return session.picked ? html`<span class="chip chip-pick" title="You marked this one as the one you prefer."><${Icon} name="check" size=${12} /> Picked</span>` : null;
}

export function PickButton({ session }) {
  if (!session.groupId || session.teamRole === 'lead') return null;   // the lead of a team is not a result to pick
  const toggle = () => attempt(() => api('POST', 'sessions/' + session.id + '/pick', { picked: !session.picked }));
  return html`<div class="pick">
    <${Button} size="sm" kind=${session.picked ? 'active' : 'default'} icon="check" aria-pressed=${!!session.picked} onClick=${toggle}>${session.picked ? 'Picked' : 'Pick this one'}<//>
    ${session.picked && html`<span class="muted small">Nothing has been applied. Merge it, or hand it off, when you decide.</span>`}
  </div>`;
}

export function ParentLine({ session }) {
  const parent = useStore(s => s.sessions.find(entry => entry.id === session.parentId));
  const providers = useStore(s => s.providers);
  if (!session.parentId) return null;
  const label = parent ? (providers.find(entry => entry.id === parent.provider)?.label || parent.provider) : null;
  return html`<span class="small muted">Continues from ${parent ? html`<a href=${'#/s/' + parent.id}>${label}'s candidate</a>` : 'a session that was deleted'}</span>`;
}

// ---- the check's output ---------------------------------------------------------
export function CheckOutput({ session, onClose }) {
  const project = useProject(session.projectId);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const pre = useRef();
  const status = session.check?.status, finished = session.check?.finishedAt;
  useEffect(() => {
    let live = true;
    const load = () => api('GET', 'sessions/' + session.id + '/check').then(next => { if (live) setData(next); }, () => {});
    load();
    const timer = status === 'running' ? setInterval(load, 1500) : null;
    return () => { live = false; clearInterval(timer); };
  }, [session.id, status, finished]);
  useEffect(() => { if (pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [data?.output]);
  const act = async (method) => { setBusy(true); await attempt(() => api(method, 'sessions/' + session.id + '/check', method === 'POST' ? {} : undefined)); setBusy(false); };
  const check = project?.check;
  const blocked = working(session) ? 'Wait for the agent to finish before running the check.' : session.closed ? 'This session is closed.' : !check ? 'This project has no check.' : '';
  return html`<${Modal} title="Check output" onClose=${onClose} wide>
    <div class="modal-body">
      <p class="row wrap"><${CheckChip} session=${session} />
        ${check && html`<span class="muted small">Runs <code>${commandLine(check)}</code> in this session's folder.</span>`}
        ${session.check?.image && html`<span class="muted small">Ran in ${session.check.image}.</span>`}</p>
      <pre class="check-output mono" ref=${pre} tabindex="0" aria-label="Check output">${data ? (data.output || (session.check ? 'The check printed nothing.' : 'The check has not run yet.')) : 'Loading…'}</pre>
      ${data && data.output.length >= 48000 && html`<p class="muted small">Only the last 48,000 characters are kept.</p>`}
    </div>
    <footer><${Button} onClick=${onClose}>Close<//>
      ${status === 'running' ? html`<${Button} icon="stop" busy=${busy} onClick=${() => act('DELETE')}>Stop the check<//>`
        : html`<${Button} kind="primary" icon="play" busy=${busy} disabled=${!!blocked} title=${blocked} onClick=${() => act('POST')}>${session.check ? 'Run the check again' : 'Run the check'}<//>`}
    </footer>
  <//>`;
}

// ---- hand off, patch, brief ---------------------------------------------------------
async function downloadPatch(session) {
  try {
    const response = await fetch('/api/sessions/' + session.id + '/patch');
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not make the patch (' + response.status + ').');
    const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || 'changes.patch';
    const url = URL.createObjectURL(await response.blob());
    const link = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Saved ' + name + '.', 'ok');
  } catch (error) { toast(error.message, 'error'); }
}

function HandoffDialog({ session, onClose }) {
  const hasSetup = !!useStore(s => s.projects.find(project => project.id === session.projectId)?.setup);
  const providers = useStore(s => s.providers).filter(provider => provider.available);
  const [provider, setProvider] = useState(providers.some(entry => entry.id === session.provider) ? session.provider : providers[0]?.id || '');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState(session.mode);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async event => {
    event.preventDefault();
    setBusy(true);
    const result = await attempt(() => api('POST', 'sessions/' + session.id + '/handoff', { provider, model: model.trim(), mode, prompt }));
    setBusy(false);
    if (result) { onClose(); go(result.session.groupId ? 'g/' + result.session.groupId : 's/' + result.session.id); }
  };
  return html`<${Modal} title="Hand off to another agent" onClose=${onClose}>
    <form onSubmit=${submit}>
      <div class="modal-body form">
        <p class="muted">This starts a new session in a new worktree, at the same starting point as this one, with this candidate's changes applied but not committed. The new agent is told to review and build on them. The conversation is not copied, and this session is not changed.</p>
        ${hasSetup && html`<p class="notice notice-info">This project has a setup command. It will run in the new worktree with this candidate's changes applied, so it runs whatever those changes added to the repository's install scripts.</p>`}
        <div class="field"><span>Agent</span><label class="select"><${Icon} name="bot" size=${14} /><select value=${provider} onChange=${event => setProvider(event.target.value)} aria-label="Agent">
          ${providers.map(entry => html`<option value=${entry.id}>${entry.label}</option>`)}</select></label></div>
        <label>Model<input class="input mono" value=${model} onInput=${event => setModel(event.target.value)} placeholder="Default" /></label>
        <div class="field"><span>Permissions</span><${ModeSelect} value=${mode} onChange=${setMode} /></div>
        <label>What should it do?<textarea class="input" rows="3" value=${prompt} onInput=${event => setPrompt(event.target.value)}
          placeholder="Optional. If you leave this empty, the agent is asked to review the changes and fix any problems it finds."></textarea></label>
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" busy=${busy} disabled=${!provider}>Hand off<//></footer>
    </form>
  <//>`;
}

export function briefText(brief, goal) {
  const check = brief.check?.status === 'outdated' ? 'The check was run on different changes and has not been run on this patch'
    : brief.check ? (LABEL[brief.check.status] || brief.check.status) + (brief.check.status === 'failed' ? ' (exit code ' + brief.check.exitCode + ')' : '') : 'No check was run';
  return ['Please review this change.', '',
    'Goal: ' + (goal.trim() || '(not written yet)'), '',
    'Patch file: ' + brief.filename,
    'Starting commit: ' + brief.base,
    'Size: ' + brief.bytes + ' bytes, ' + brief.files + (brief.files === 1 ? ' file' : ' files') + ', +' + brief.additions + ' −' + brief.deletions,
    'SHA-256: ' + brief.sha256,
    'Check: ' + check, '',
    'Attach the patch file to this message. Before you open it, compute its SHA-256 (sha256sum or shasum -a 256) and confirm it matches the digest above. That shows the file arrived unchanged. It does not show the change is safe, so read it before you apply it.',
    'To try it, check out the starting commit and run: git apply --check ' + brief.filename].join('\n');
}

function BriefDialog({ session, onClose }) {
  const [brief, setBrief] = useState(null);
  const [error, setError] = useState('');
  const [goal, setGoal] = useState('');
  useEffect(() => { api('GET', 'sessions/' + session.id + '/brief').then(setBrief, problem => setError(problem.message)); }, [session.id]);
  const text = brief ? briefText(brief, goal) : '';
  return html`<${Modal} title="Review brief" onClose=${onClose} wide>
    <div class="modal-body form">
      <p class="muted">A short note to send with the patch file. It has the size, the starting commit and a digest of the patch. It leaves out your prompt, file names, the conversation and the changes themselves.</p>
      ${error && html`<div class="notice notice-error" role="alert"><${Icon} name="alert" /><span>${error}</span></div>`}
      <label>Goal<textarea class="input" rows="2" value=${goal} onInput=${event => setGoal(event.target.value)} placeholder="What should the reviewer look for?"></textarea></label>
      ${brief && html`<label>Text to copy<textarea class="input mono brief-text" rows="12" readOnly value=${text} onFocus=${event => event.target.select()}></textarea></label>`}
    </div>
    <footer><${Button} onClick=${onClose}>Close<//>
      <${Button} kind="primary" icon="copy" disabled=${!brief} onClick=${async () => toast((await copyText(text)) ? 'Copied the review brief.' : 'Could not copy. Select the text and copy it by hand.', 'ok')}>Copy<//></footer>
  <//>`;
}

export function CandidateActions({ session, up }) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(null);
  const ref = useRef();
  useEffect(() => {
    if (!open) return;
    const close = event => { if (!ref.current?.contains(event.target)) setOpen(false); };
    addEventListener('mousedown', close);
    return () => removeEventListener('mousedown', close);
  }, [open]);
  const tree = hasTree(session);
  const why = !tree ? 'This session has no worktree, so there is nothing to hand over.' : '';
  return html`<div class="menu-wrap" ref=${ref}>
    <${Button} size="sm" icon="send" aria-haspopup="menu" aria-expanded=${open} onClick=${() => setOpen(!open)}>Share<//>
    ${open && html`<div class=${'menu' + (up ? ' menu-up' : '')} role="menu" onClick=${() => setOpen(false)}>
      <button role="menuitem" disabled=${!tree || working(session)} title=${why || (working(session) ? 'Wait for the agent to finish.' : '')} onClick=${() => setDialog('handoff')}><${Icon} name="branch" size=${14} /> Hand off…</button>
      <button role="menuitem" disabled=${!tree} title=${why} onClick=${() => downloadPatch(session)}><${Icon} name="file" size=${14} /> Download patch</button>
      <button role="menuitem" disabled=${!tree} title=${why} onClick=${() => setDialog('brief')}><${Icon} name="list" size=${14} /> Review brief…</button>
    </div>`}
    ${dialog === 'handoff' && html`<${HandoffDialog} session=${session} onClose=${() => setDialog(null)} />`}
    ${dialog === 'brief' && html`<${BriefDialog} session=${session} onClose=${() => setDialog(null)} />`}
  </div>`;
}

// ---- the project's check and its setup command ------------------------------------------
// Both are one program with fixed arguments and a time limit, so they share a form. Only the wording differs.
const SETTINGS = {
  check: {
    title: 'Check for ', saved: 'Saved the check for ', removed: 'Removed the check from ', remove: 'Remove the check', args: 'test\n--silent',
    warn: 'The check runs a program on this computer, in each session\'s folder, with your user\'s permissions, unless the project has a sandbox turned on (Sandbox… on the dashboard); then it runs in the container. It is the same for every candidate, and an agent cannot change it.',
    limit: 'The check is stopped after this long. Between 1 and 7200.'
  },
  setup: {
    title: 'Setup for ', saved: 'Saved the setup command for ', removed: 'Removed the setup command from ', remove: 'Remove the setup command', args: 'ci',
    warn: 'The setup command runs a program on this computer, in each new worktree, with your user\'s permissions, unless the project has a sandbox turned on (Sandbox… on the dashboard); then it runs in the container. It runs before the agent is sent anything. Only you can set it, and only here. An agent cannot change it. It runs whatever the repository\'s install scripts say, so it is as trusted as the repository\'s content at that moment.',
    limit: 'Setup is stopped after this long, and you are asked whether to run it again or continue without it. Between 1 and 7200.'
  }
};

export function ProgramSettings({ project, kind, onClose }) {
  const copy = SETTINGS[kind], current = project[kind];
  const [command, setCommand] = useState(current?.command || '');
  const [args, setArgs] = useState((current?.args || []).join('\n'));
  const [auto, setAuto] = useState(current?.auto || false);
  const [seconds, setSeconds] = useState(String(current?.timeoutSeconds || 900));
  const [busy, setBusy] = useState(false);
  const save = async value => {
    setBusy(true);
    const result = await attempt(() => api('PATCH', 'projects/' + project.id, { [kind]: value }), (value ? copy.saved : copy.removed) + project.name + '.');
    setBusy(false);
    if (result) onClose();
  };
  const submit = event => {
    event.preventDefault();
    save({ command: command.trim(), args: args.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== ''), ...(kind === 'check' ? { auto } : {}), timeoutSeconds: Number(seconds) });
  };
  return html`<${Modal} title=${copy.title + project.name} onClose=${onClose} wide>
    <form onSubmit=${submit}>
      <div class="modal-body form">
        <div class="notice notice-info check-warn"><${Icon} name="shield" size=${15} /><span>${copy.warn}</span></div>
        <label>Program<input class="input mono" value=${command} onInput=${event => setCommand(event.target.value)} placeholder="npm" required maxlength="500" />
          <span class="hint">A program name such as <code>npm</code> or <code>node</code>, or a full path. Do not put arguments here.</span></label>
        <label>Arguments, one per line<textarea class="input mono" rows="4" value=${args} onInput=${event => setArgs(event.target.value)} placeholder=${copy.args} spellcheck="false"></textarea>
          <span class="hint">Each line is passed as one argument, exactly as written. There is no shell, so quotes, <code>&&</code> and <code>|</code> have no special meaning. Blank lines are ignored. On Windows, a <code>.cmd</code> or <code>.bat</code> program cannot take an argument containing <code>${'" % ! ^ & | < >'}</code>.</span></label>
        ${kind === 'check' ? html`<label class="check"><input type="checkbox" checked=${auto} onChange=${event => setAuto(event.target.checked)} />
            <span>Run it automatically when an agent finishes a turn without errors</span></label>
          <span class="hint">Off, you start the check yourself for each candidate. On, the check runs code the agent has just written without asking you first, in every permission mode.</span>`
          : html`<span class="hint">It runs once for each new session that gets its own worktree, hand-offs included, and the first message waits for it. If it fails or runs out of time, the session says so and waits for you. Sessions that work in the project folder directly are not set up.</span>`}
        <label>Time limit in seconds<input class="input mono" type="number" min="1" max="7200" step="1" value=${seconds} onInput=${event => setSeconds(event.target.value)} />
          <span class="hint">${copy.limit}</span></label>
      </div>
      <footer>
        ${current && html`<${Button} kind="ghost-danger" disabled=${busy} onClick=${() => save(null)}>${copy.remove}<//>`}<span class="spacer" />
        <${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" busy=${busy}>Save<//>
      </footer>
    </form>
  <//>`;
}
export const CheckSettings = props => html`<${ProgramSettings} kind="check" ...${props} />`;
export const SetupSettings = props => html`<${ProgramSettings} kind="setup" ...${props} />`;
