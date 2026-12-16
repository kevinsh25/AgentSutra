import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Icon } from '/ui.mjs';

// A project's setup command prepares a new worktree before the agent's first turn. This block sits at the
// top of the session's transcript: what ran, how it ended and what it printed. When it did not finish, the
// person chooses here whether to run it again or let the agent start without it.

// True while setup is running, and afterwards until it has passed or the person has answered.
export const setupUnsettled = session => !!session.setup && session.setup.status !== 'passed' && !session.setup.continued;

export function setupSummary(setup) {
  const seconds = setup.finishedAt ? Math.max(1, Math.round((setup.finishedAt - setup.startedAt) / 1000)) : 0;
  switch (setup.status) {
    case 'running': return 'Setting up this worktree…';
    case 'passed': return 'Setup finished in ' + (seconds < 120 ? seconds + ' s' : Math.round(seconds / 60) + ' min');
    case 'failed': return 'Setup failed: the program ended with exit code ' + setup.exitCode;
    case 'stopped': return 'Setup was stopped before it finished';
    case 'held': return 'Setup has not run: this worktree contains changes made by another agent';
    default: return setup.timedOut ? 'Setup ran past its time limit and was stopped' : 'Setup could not be started';
  }
}

export function SetupBlock({ session }) {
  const setup = session.setup;
  const device = useStore(s => s.remote?.device);   // a paired phone sees how setup is going; its output, retry and continue stay on the computer
  const running = setup.status === 'running';
  const unsettled = setupUnsettled(session);
  const [chosen, setChosen] = useState(null);   // the person's own open or closed; until then it follows the state
  const open = chosen ?? unsettled;
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const pre = useRef();
  useEffect(() => {
    if (!open || device) return;
    let live = true;
    const load = () => api('GET', 'sessions/' + session.id + '/setup').then(next => { if (live) setData(next); }, () => {});
    load();
    const timer = running ? setInterval(load, 1500) : null;
    return () => { live = false; clearInterval(timer); };
  }, [session.id, open, setup.status, setup.startedAt, setup.finishedAt]);
  useEffect(() => { if (pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [data?.output, open]);
  const act = async (name, method, body) => { setBusy(name); await attempt(() => api(method, 'sessions/' + session.id + '/setup', body)); setBusy(''); };
  const hasFolder = !!session.worktree && !session.worktree.removed && !session.closed;
  const tone = running ? 'running' : setup.status === 'passed' ? 'ok' : 'bad';
  return html`<section class=${'setup setup-' + tone} aria-label="Worktree setup">
    <button type="button" class="setup-head" aria-expanded=${open} onClick=${() => setChosen(!open)} title=${open ? 'Hide the output' : 'Show the output'}>
      ${running ? html`<span class="spinner" />` : html`<${Icon} name=${setup.status === 'passed' ? 'check' : 'alert'} size=${15} />`}
      <strong>${setupSummary(setup)}</strong>
      <code class="setup-command" title=${[setup.command, ...(setup.args || [])].join(' ')}>${[setup.command, ...(setup.args || [])].join(' ')}</code>
      <${Icon} name="chevron" size=${14} class=${'muted ' + (open ? 'turn' : '')} />
    </button>
    ${open && device && html`<p class="muted small">The output is shown on the computer.</p>`}
    ${open && !device && html`<pre class="check-output mono" ref=${pre} tabindex="0" aria-label="Setup output">${data ? (data.output || (running ? 'Nothing printed yet.' : 'Setup printed nothing.')) : 'Loading…'}</pre>`}
    ${open && data && data.output.length >= 48000 && html`<p class="muted small">Only the last 48,000 characters are kept.</p>`}
    ${running && !device && html`<div class="row wrap">
      <${Button} size="sm" icon="stop" busy=${busy === 'stop'} onClick=${() => act('stop', 'DELETE')}>Stop setup<//>
      <span class="muted small">Messages wait here until setup has finished.</span></div>`}
    ${!running && unsettled && html`<div class="setup-choice" role="group" aria-label="Setup did not finish">
      ${setup.status === 'held' && html`<p>${setup.reason || 'This worktree contains changes made by another agent; setup would run them.'} Look at the changes first if you want to be sure.</p>`}
      <p>${hasFolder ? (setup.status === 'held' ? 'Nothing is sent to the agent until you choose. Run setup, or continue without it.' : 'Nothing is sent to the agent until you choose. Run setup again, or continue without it.') : 'This session\'s worktree is gone, so setup cannot run again.'}</p>
      ${device && html`<p class="muted small">Run it again or continue on the computer.</p>`}
      ${hasFolder && !device && html`<div class="row wrap">
        <${Button} kind="primary" icon="refresh" busy=${busy === 'retry'} disabled=${!!busy} onClick=${() => act('retry', 'POST', { action: 'retry' })}>${setup.status === 'held' ? 'Run setup' : 'Run setup again'}<//>
        <${Button} icon="play" busy=${busy === 'continue'} disabled=${!!busy} onClick=${() => act('continue', 'POST', { action: 'continue' })}>Continue without setup<//></div>`}
    </div>`}
    ${setup.continued && setup.status !== 'passed' && html`<p class="muted small">You chose to continue without it.</p>`}
  </section>`;
}
