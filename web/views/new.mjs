import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, go, useStore } from '/store.mjs';
import { Composer } from '/transcript.mjs';
import { ActionsSettings } from '/views/actions.mjs';
import { CheckSettings, SetupSettings } from '/views/candidate.mjs';
import { ImportDialog } from '/views/import.mjs';
import { IssuePicker } from '/views/issues.mjs';
import { Button, FolderPicker, Icon, ModeSelect, ProviderMark } from '/ui.mjs';
import { TeamSetup } from '/views/team.mjs';

const remembered = key => { try { return JSON.parse(localStorage.getItem('sutra.' + key)); } catch { return null; } };
const remember = (key, value) => { try { localStorage.setItem('sutra.' + key, JSON.stringify(value)); } catch { /* private mode */ } };

export function NewSession() {
  const projects = useStore(s => s.projects);
  const providers = useStore(s => s.providers);
  const settings = useStore(s => s.settings);
  const home = useStore(s => s.home);
  const available = providers.filter(provider => provider.available);
  const [projectId, setProjectId] = useState(() => remembered('project'));
  const [picked, setPicked] = useState(() => remembered('agents') || []);
  const [mode, setMode] = useState(settings.defaultMode || 'ask');
  const [isolate, setIsolate] = useState(settings.isolateByDefault !== false);
  const [model, setModel] = useState('');
  const [picker, setPicker] = useState(false);
  const [checking, setChecking] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [actioning, setActioning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fill, setFill] = useState(null);
  const [issue, setIssue] = useState(null);   // the issue picked under "From an issue": the session remembers where it came from
  const [importing, setImporting] = useState(false);
  const [team, setTeam] = useState(() => remembered('team') === true);   // a lead agent that starts and directs workers, see views/team.mjs

  const project = projects.find(entry => entry.id === projectId) || projects[0];
  const agents = picked.filter(id => available.some(provider => provider.id === id));
  const chosen = agents.length ? agents : available.some(p => p.id === settings.defaultProvider) ? [settings.defaultProvider] : available.slice(0, 1).map(p => p.id);
  const several = chosen.length > 1;
  const canIsolate = project?.git !== false;
  useEffect(() => { if (project) remember('project', project.id); setIssue(null); }, [project?.id]);
  // A worktree starts from the last commit, so say when the project has work that the agent would not see.
  const [dirty, setDirty] = useState(0);
  useEffect(() => {
    setDirty(0);
    if (!project || !canIsolate) return;
    let current = true;
    api('GET', 'projects/' + project.id + '/git').then(info => { if (current) setDirty(info.dirty || 0); }, () => {});
    return () => { current = false; };
  }, [project?.id]);

  const toggle = id => {
    const next = chosen.includes(id) ? chosen.filter(entry => entry !== id) : [...chosen, id];
    setPicked(next);
    remember('agents', next);
  };
  const addProject = async path => {
    const created = await attempt(() => api('POST', 'projects', { path }));
    if (created) { setProjectId(created.id); setPicker(false); }
  };
  const start = async prompt => {
    if (!project) { setPicker(true); return false; }
    if (!chosen.length) return false;
    setBusy(true);
    const result = await attempt(() => api('POST', 'sessions', {
      projectId: project.id, mode, isolate: several || (isolate && canIsolate), prompt, ...(issue ? { issue } : {}),
      agents: chosen.map(provider => ({ provider, model: several ? '' : model.trim() }))
    }));
    setBusy(false);
    if (!result) return false;
    go(several ? 'g/' + result.sessions[0].groupId : 's/' + result.sessions[0].id);
  };
  const single = !several && providers.find(provider => provider.id === chosen[0]);

  return html`<main class="page new">
    <div class="new-inner">
      <h1>What should we build?</h1>
      <p class="lede">Give one agent a task, or pick several and compare their work side by side. Each agent can run in its own Git worktree, so nothing touches your checkout until you merge.</p>
      <div class="mode-switch" role="group" aria-label="Kind of run">
        <button aria-pressed=${!team} onClick=${() => { setTeam(false); remember('team', false); }}><${Icon} name="columns" size=${14} /> Single or compare</button>
        <button aria-pressed=${team} onClick=${() => { setTeam(true); remember('team', true); }}><${Icon} name="branch" size=${14} /> Team</button>
      </div>

      <div class="field-row">
        <span class="field-label">Project</span>
        ${projects.length ? html`<label class="select grow"><${Icon} name="folder" size=${14} />
            <select value=${project?.id} onChange=${event => setProjectId(event.target.value)} aria-label="Project">
              ${projects.map(entry => html`<option value=${entry.id}>${entry.name} — ${entry.path}</option>`)}</select></label>`
          : html`<span class="muted grow">No project yet.</span>`}
        <${Button} icon="plus" onClick=${() => setPicker(true)}>Add folder<//>
        ${project && html`<${Button} icon="shield" onClick=${() => setChecking(true)} title="Set a program that runs in each session's folder to check its work">${project.check ? 'Check…' : 'Set a check…'}<//>
          <${Button} icon="terminal" onClick=${() => setSettingUp(true)} title="Set a program that prepares each new worktree before the agent starts, for example an install">${project.setup ? 'Setup…' : 'Add setup…'}<//>
          <${Button} icon="play" onClick=${() => setActioning(true)} title="Programs you run in a session's folder with one click, such as Test or Dev server">${project.actions?.length ? 'Actions…' : 'Add actions…'}<//>`}
      </div>

      ${team ? html`<${TeamSetup} project=${project} onNeedProject=${() => setPicker(true)} />` : html`<div class="field-row top">
        <span class="field-label">Agents</span>
        <div class="agents">
          ${providers.map(provider => html`<button key=${provider.id} class=${'agent-chip' + (chosen.includes(provider.id) ? ' on' : '')}
              disabled=${!provider.available} aria-pressed=${chosen.includes(provider.id)} onClick=${() => toggle(provider.id)}
              title=${provider.available ? provider.note : (provider.reason || 'Not available') + (provider.install ? ' Install: ' + provider.install : '') + ' See Agents for details.'}>
            <${ProviderMark} id=${provider.id} label=${provider.label} size=${20} />
            <span>${provider.label}</span>
            ${chosen.includes(provider.id) && html`<${Icon} name="check" size=${14} />`}
            ${!provider.available && html`<span class="muted small">not set up</span>`}
          </button>`)}
          <a class="agent-chip link" href="#/agents"><${Icon} name="gear" size=${14} /> Manage</a>
        </div>
      </div>
      ${!available.length && html`<div class="notice notice-error"><${Icon} name="alert" size=${15} /><span>No agent is ready on this machine. Open <a href="#/agents">Agents</a> to see how to install one, or restart with <code>--demo</code> to try the offline demo agent.</span></div>`}

      ${project && html`<${IssuePicker} project=${project} onPick=${(text, picked) => { setFill({ text, append: true }); setIssue(picked); }} />`}
      ${issue && html`<p class="hint"><${Icon} name="branch" size=${13} /> The session will remember that it came from ${issue.ref}. <button type="button" class="link-btn" onClick=${() => setIssue(null)}>Forget it</button></p>`}

      <${Composer} autofocus fill=${fill} placeholder=${project ? 'Describe the task for ' + (several ? chosen.length + ' agents' : single?.label || 'the agent') + '…' : 'Add a project folder first, then describe the task…'}
        sendLabel=${several ? 'Start ' + chosen.length + ' agents' : 'Start'} disabled=${busy || !available.length} onSend=${start}>
        <${ModeSelect} value=${mode} onChange=${setMode} />
        <label class=${'check' + (several || !canIsolate ? ' locked' : '')} title=${!canIsolate ? 'Needs a Git repository with a commit' : several ? 'Always on when several agents run together' : 'Work on a private branch and folder, merge when you are happy'}>
          <input type="checkbox" checked=${several || (isolate && canIsolate)} disabled=${several || !canIsolate} onChange=${event => setIsolate(event.target.checked)} />
          <${Icon} name="branch" size=${14} /> Worktree</label>
        ${!several && html`<input class="input input-sm mono" list="models" placeholder="Model (default)" value=${model} onInput=${event => setModel(event.target.value)} aria-label="Model" />
          <datalist id="models">${(single?.models || []).map(name => html`<option value=${name} />`)}</datalist>`}
      <//>
      ${project && !team && html`<p class="hint import-link"><button type="button" class="link-btn" onClick=${() => setImporting(true)}>Import a session…</button> from Claude Code or Codex, and carry on where you left off.</p>`}
      ${dirty > 0 && (several || (isolate && canIsolate)) && html`<p class="hint">${project.name} has ${dirty} uncommitted ${dirty === 1 ? 'change' : 'changes'}. A worktree starts from the last commit, so the agent will not see ${dirty === 1 ? 'it' : 'them'}. Commit first${several ? '' : ', or turn Worktree off to work in the folder directly'}.</p>`}
      ${single?.id === 'codex' && html`<p class="hint">Codex runs in its own sandbox here and cannot ask for approval, so “Ask first” and “Auto-edit” both mean it may write inside the workspace only.</p>`}
      ${mode === 'full' && html`<p class="hint warn"><${Icon} name="alert" size=${13} /> Full access lets the agent edit files and run any command without asking.</p>`}`}
    </div>
    ${importing && project && html`<${ImportDialog} project=${project} onClose=${() => setImporting(false)} />`}
    ${checking && project && html`<${CheckSettings} project=${project} onClose=${() => setChecking(false)} />`}
    ${settingUp && project && html`<${SetupSettings} project=${project} onClose=${() => setSettingUp(false)} />`}
    ${actioning && project && html`<${ActionsSettings} project=${project} onClose=${() => setActioning(false)} />`}
    ${picker && html`<${FolderPicker} start=${project?.path || home} onPick=${addProject} onClose=${() => setPicker(false)} />`}
  </main>`;
}
