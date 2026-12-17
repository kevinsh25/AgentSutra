import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, loadSession, useStore } from '/store.mjs';
import { disablePush, enablePush, pushState } from '/push.mjs';
import { Button, Confirm, Empty, Icon, Modal, ProviderMark, ago } from '/ui.mjs';

const EVENTS = { 'code-created': 'Pairing code created', paired: 'Paired', 'pair-failed': 'Wrong pairing code', removed: 'Removed', 'push-on': 'Notifications turned on', 'push-off': 'Notifications turned off', 'push-expired': 'Notifications ended by the push service', 'push-refused': 'Notifications address refused', 'push-limited': 'Push skipped: hourly limit reached', 'push-broken': 'Push service stopped accepting this device', 'push-key-changed': 'Notifications ended: the notification key changed', 'push-key-unreadable': 'Notification key file cannot be read', 'push-failed': 'Push failed', 'removed-all': 'Removed all devices', expired: 'Expired' };
const when = ts => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

function PairDialog({ onClose }) {
  const [pairing, setPairing] = useState(null);
  const [left, setLeft] = useState(0);
  const create = async () => {
    const result = await attempt(() => api('POST', 'devices/pairing', {}));
    if (result) { setPairing(result); setLeft(result.seconds); }
  };
  useEffect(() => { create(); }, []);
  useEffect(() => {
    if (!pairing) return;
    const timer = setInterval(() => setLeft(seconds => Math.max(0, seconds - 1)), 1000);
    return () => clearInterval(timer);
  }, [pairing]);
  return html`<${Modal} title="Pair a device" onClose=${onClose}>
    <div class="modal-body pair-dialog">
      <ol class="pair-steps">
        <li>On the phone or tablet, open <strong class="mono">${pairing?.url || 'the https address of this computer, ending in /pair'}</strong></li>
        <li>Type this code and a name for the device.</li>
      </ol>
      <div class="pair-code" aria-live="polite">${pairing ? pairing.code : '…'}</div>
      <p class="muted small">${!pairing ? 'Making a code…' : left > 0 ? 'Works once. Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') + '.' : 'This code has expired.'}${' '}
        Anyone who has it and the address can control your agents, so share it with nobody.</p>
    </div>
    <footer><${Button} onClick=${create}>New code<//><${Button} kind="primary" onClick=${onClose}>Done<//></footer>
  <//>`;
}

export function DevicesPanel() {
  const [data, setData] = useState(null);
  const [dialog, setDialog] = useState(null);
  const load = () => api('GET', 'devices').then(setData, () => {});
  useEffect(() => { load(); const timer = setInterval(load, 8000); return () => clearInterval(timer); }, []);
  const stopPush = id => attempt(async () => { await api('DELETE', 'devices/' + id + '/push'); await load(); });
  const remove = id => attempt(async () => { await api('DELETE', 'devices/' + id); await load(); });
  return html`<section class="block form" id="devices">
    <h2>Devices</h2>
    <p class="muted small">A phone or tablet can see sessions, answer approvals, send messages and stop agents. It cannot change settings, connections, projects or paired devices, and it cannot delete anything.
      A device stays signed in for ${data?.days || 30} days after it was last used.</p>
    <div><${Button} kind="primary" icon="plus" onClick=${() => setDialog('pair')}>Pair a device<//></div>
    ${data?.pushKey === 'unreadable' && html`<p class="hint warn">The notification key file (push-vapid.json) in the data folder cannot be read, so no notification is sent. Fix its permissions or remove it, then turn notifications on again on each device.</p>`}
    ${data && !data.devices.length && html`<p class="muted">No device is paired.</p>`}
    ${data?.devices.length > 0 && html`<ul class="plain device-list">${data.devices.map(device => html`<li class="row" key=${device.id}>
      <${Icon} name="shield" size=${15} />
      <div class="grow"><strong>${device.name}</strong>
        <div class="muted small">Paired ${when(device.createdAt)} · last seen ${ago(device.lastSeen) === 'now' ? 'just now' : ago(device.lastSeen) + ' ago'}${device.lastAddr ? ' · ' + device.lastAddr : ''}</div>
        ${device.notificationsBroken && html`<div class="small warn">Notifications stopped working: the push service no longer accepts this device. Open the page on the device and turn them on again.</div>`}
        ${device.notifications && html`<div class="small">Notifications on: this device is told only that a session needs it, never which one.</div>`}</div>
      ${(device.notifications || device.notificationsBroken) && html`<${Button} size="sm" onClick=${() => stopPush(device.id)} aria-label=${'Turn off notifications for ' + device.name}>Turn off notifications<//>`}
      <${Button} size="sm" onClick=${() => setDialog({ remove: device })} aria-label=${'Remove ' + device.name}>Remove<//></li>`)}</ul>
      <div><${Button} size="sm" kind="danger" onClick=${() => setDialog('all')}>Remove all<//></div>`}
    ${data?.log.length > 0 && html`<details><summary class="small">Recent activity</summary>
      <ul class="plain small device-log">${data.log.slice(0, 30).map(entry => html`<li><span class="muted">${when(entry.t)}</span> ${EVENTS[entry.event] || entry.event}${entry.name ? ': ' + entry.name : ''}${entry.addr ? html` <span class="muted">from ${entry.addr}</span>` : ''}</li>`)}</ul></details>`}
    ${dialog === 'pair' && html`<${PairDialog} onClose=${() => { setDialog(null); load(); }} />`}
    ${dialog === 'all' && html`<${Confirm} title="Remove all devices?" danger action="Remove all" body="Every paired device is signed out at once and must pair again."
      onConfirm=${() => attempt(async () => { await api('DELETE', 'devices'); await load(); })} onClose=${() => setDialog(null)} />`}
    ${dialog?.remove && html`<${Confirm} title=${'Remove ' + dialog.remove.name + '?'} danger action="Remove" body="It is signed out at once and must pair again to come back."
      onConfirm=${() => remove(dialog.remove.id)} onClose=${() => setDialog(null)} />`}
  </section>`;
}

// What a paired device opens on: the sessions that are waiting for an answer, with
// buttons big enough for a thumb.
function Ask({ session }) {
  const items = useStore(s => s.items[session.id]);
  const providers = useStore(s => s.providers);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (items === undefined) loadSession(session.id).catch(() => {}); }, [session.id]);
  const asks = (items || []).filter(item => item.type === 'permission' && item.status === 'pending');
  const answer = async (item, decision) => {
    setBusy(true);
    await attempt(() => api('POST', 'sessions/' + session.id + '/permissions/' + item.id, { decision }));
    setBusy(false);
  };
  return html`<li class="phone-ask">
    <a class="phone-ask-head" href=${'#/s/' + session.id}><${ProviderMark} id=${session.provider} label=${providers.find(p => p.id === session.provider)?.label} size=${18} />
      <strong>${session.title}</strong><span class="muted small">${ago(session.updatedAt)}</span></a>
    ${asks.map(item => html`<div key=${item.id}>
      <pre class="code cmd"><code>${item.kind === 'bash' ? '$ ' : ''}${String(item.title || item.toolName || 'Asking for permission').slice(0, 600)}</code></pre>
      ${item.kind === 'question' || item.kind === 'plan'
        ? html`<a class="btn btn-primary phone-btn" href=${'#/s/' + session.id}>${item.kind === 'plan' ? 'Read the plan' : 'Answer the question'}</a>`
        : html`<div class="phone-actions">
            <${Button} kind="primary" class="phone-btn" icon="check" busy=${busy} onClick=${() => answer(item, 'allow')}>Allow<//>
            <${Button} class="phone-btn" disabled=${busy} icon="x" onClick=${() => answer(item, 'deny')}>Decline<//></div>`}
    </div>`)}
    ${!asks.length && html`<span class="muted small">Loading the request…</span>`}
  </li>`;
}

// On the paired device's own page. Off until the person turns it on here.
function PushControl() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const refresh = () => pushState().then(setState);
  useEffect(() => { refresh(); }, []);
  const toggle = async () => {
    setBusy(true);
    await attempt(() => state === 'on' ? disablePush() : enablePush());   // 'broken' and 'off' both turn on
    await refresh();
    setBusy(false);
  };
  if (!state) return null;
  return html`<section class="push-control">
    <h2 class="phone-h">Notifications</h2>
    ${state === 'unsupported' ? html`<p class="muted small">This browser cannot show notifications while the page is closed. On an iPhone or iPad, add this page to the Home Screen and open it from there.</p>`
      : state === 'blocked' ? html`<p class="muted small">Notifications are blocked for this site. Allow them in the browser's site settings, then come back.</p>`
      : html`<p class="muted small">${state === 'broken' ? 'Notifications stopped working: the push service no longer accepts this device. Turn notifications on again.' : state === 'on' ? 'On. This device is told only that a session needs you, never which one or what it says, and then loads the details here.' : 'Off. Turn on to be told when a session needs you while this page is closed.'}</p>
        <${Button} busy=${busy} onClick=${toggle}>${state === 'on' ? 'Turn off notifications' : state === 'broken' ? 'Turn notifications on again' : 'Turn on notifications'}<//>`}
  </section>`;
}

export function PhoneHome() {
  const sessions = useStore(s => s.sessions);
  const device = useStore(s => s.remote?.device);
  const waiting = sessions.filter(session => session.status === 'waiting' && !session.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const others = sessions.filter(session => session.status !== 'waiting' && !session.archived).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
  return html`<main class="page phone-home"><div class="page-inner narrow">
    <header class="page-head"><div><h1>Needs you</h1><p class="lede muted small">Signed in as ${device}. This device can answer approvals, send messages and stop agents.</p></div></header>
    ${waiting.length ? html`<ul class="plain phone-asks">${waiting.map(session => html`<${Ask} key=${session.id} session=${session} />`)}</ul>`
      : html`<${Empty} icon="check" title="Nothing is waiting">Agents that need an answer will appear here.<//>`}
    <${PushControl} />
    ${others.length > 0 && html`<h2 class="phone-h">Other sessions</h2>
      <ul class="plain">${others.map(session => html`<li><a class="phone-row" href=${'#/s/' + session.id}><span class="grow">${session.title}</span><span class="muted small">${session.status} · ${ago(session.updatedAt)}</span></a></li>`)}</ul>`}
  </div></main>`;
}
