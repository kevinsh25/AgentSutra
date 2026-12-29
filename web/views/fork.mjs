// Fork from a message, and continue a session with another agent. Logic is in core/fork.mjs; neither is offered on a paired device.
import { html, useMemo, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, go, useStore } from '/store.mjs';
import { Button, Icon, Modal, ModeSelect } from '/ui.mjs';

// Agent, model and permission mode for the new conversation. The mode starts at the default from Settings, not at the session's own.
function AgentDialog({ title, intro, action, session, other, onClose, onSubmit }) {
  const settings = useStore(s => s.settings);
  const providers = useStore(s => s.providers).filter(provider => provider.available && (!other || provider.id !== session.provider));
  const [provider, setProvider] = useState(providers.find(entry => entry.id === session.provider)?.id || providers[0]?.id || '');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState(settings?.defaultMode || 'ask');
  const [busy, setBusy] = useState(false);
  const same = provider === session.provider;
  const submit = async event => {
    event.preventDefault();
    setBusy(true);
    const done = await onSubmit({ provider, mode, ...(model.trim() || !same ? { model: model.trim() } : {}) });
    setBusy(false);
    if (done) onClose();
  };
  return html`<${Modal} title=${title} onClose=${onClose}>
    <form onSubmit=${submit}>
      <div class="modal-body form">
        <p class="muted">${intro}</p>
        <div class="field"><span>Agent</span><label class="select"><${Icon} name="bot" size=${14} /><select value=${provider} onChange=${event => setProvider(event.target.value)} aria-label="Agent">
          ${providers.map(entry => html`<option value=${entry.id}>${entry.label}</option>`)}</select></label></div>
        <label>Model<input class="input mono" value=${model} onInput=${event => setModel(event.target.value)} placeholder=${same && session.model ? session.model : 'Default'} /></label>
        <div class="field"><span>Permissions</span><${ModeSelect} value=${mode} onChange=${setMode} /></div>
        <p class="muted small">The permission mode starts at your default from Settings, not at this session's mode.</p>
      </div>
      <footer><${Button} onClick=${onClose}>Cancel<//><${Button} type="submit" kind="primary" busy=${busy} disabled=${!provider}>${action}<//></footer>
    </form>
  <//>`;
}

// Under one of the person's messages that has a checkpoint.
export function ForkButton({ item, sessionId }) {
  const device = useStore(s => s.remote?.device);
  const session = useStore(s => s.sessions.find(entry => entry.id === sessionId));
  const [open, setOpen] = useState(false);
  if (device || !session || session.teamRole || session.closed) return null;
  const submit = async body => {
    const result = await attempt(() => api('POST', 'sessions/' + sessionId + '/fork', { messageId: item.id, ...body }));
    if (result) go('s/' + result.session.id);
    return !!result;
  };
  return html`<button class="link-btn small" onClick=${() => setOpen(true)} title="Start a new session from the files as they were before this message">Fork from here</button>
    ${open && html`<${AgentDialog} title="Fork from this message" action="Fork" session=${session} onClose=${() => setOpen(false)} onSubmit=${submit}
      intro="This makes a new session in a new worktree with the files as they were before this message and the conversation above it as read-only history. Your message is put in the message box, not sent: you can change it, and the agent, before starting. The agent has no memory of the earlier conversation, so it gets it quoted with your first message. This session is not changed." />`}`;
}

// In the session menu: continue this session with another agent.
export function ContinueDialog({ session, onClose }) {
  const submit = async body => !!await attempt(() => api('POST', 'sessions/' + session.id + '/continue', body));
  return html`<${AgentDialog} title="Continue with another agent" action="Continue" session=${session} other onClose=${onClose} onSubmit=${submit}
    intro="The session keeps its worktree, branch and transcript. The earlier agent's conversation is closed, and your next message goes to the agent you choose, together with the earlier conversation quoted, because it has no memory of it. Cost is kept for each agent." />`;
}

// The message a fork starts with, for the message box: until the person has sent something of their own.
export function useForkDraft(session, items) {
  const draft = session?.fork?.draft;
  const started = (items || []).some(item => item.type === 'user' && !item.forked);
  return useMemo(() => draft && !started ? { text: draft } : null, [session?.id, !!draft, started]);
}

// Chips in the header: where a fork came from, and what each agent has cost once the agent has changed.
export function ForkLine({ session }) {
  const providers = useStore(s => s.providers);
  const label = id => providers.find(entry => entry.id === id)?.label || id;
  const money = usd => usd ? ' · $' + usd.toFixed(usd < 1 ? 3 : 2) : '';
  const earlier = session.agents || [];
  return html`${session.fork && html`<a class="chip link" href=${'#/s/' + session.fork.from} title="This session was forked from a message of another one. That session is unchanged."><${Icon} name="branch" size=${13} /> Forked from ${session.fork.title}</a>`}
    ${earlier.length > 0 && html`<span class="chip muted" title=${[...earlier, { provider: session.provider, model: session.activeModel || session.model, usage: null }].map(entry => label(entry.provider) + (entry.model ? ' (' + entry.model + ')' : '')).join(' → ')}>
      ${earlier.map(entry => label(entry.provider) + (entry.usage?.turns ? ' ' + entry.usage.turns + (entry.usage.turns === 1 ? ' turn' : ' turns') + money(entry.usage.costUsd) : '')).join(', ')} before</span>`}`;
}
