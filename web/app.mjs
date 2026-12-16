import { html, render, useEffect, useMemo, useState } from '/vendor/preact-htm.mjs';
import { connect, refresh, set, useRoute, useStore } from '/store.mjs';
import { Icon, ProviderMark, StatusDot, Toasts, ago } from '/ui.mjs';
import { AgentsView } from '/views/agents.mjs';
import { AutomationsView } from '/views/automations.mjs';
import { CompareView } from '/views/compare.mjs';
import { DashboardView } from '/views/dashboard.mjs';
import { PhoneHome } from '/views/devices.mjs';
import { ModelsView } from '/views/models.mjs';
import { initNotifications } from '/notify.mjs';
import { McpView } from '/views/mcp.mjs';
import { NewSession } from '/views/new.mjs';
import { SearchBox, useSearchKeys } from '/views/search.mjs';
import { SessionView } from '/views/session.mjs';
import { SettingsView } from '/views/settings.mjs';
import { TeamView } from '/views/team.mjs';

function SessionLink({ session, active, providers }) {
  const provider = providers.find(entry => entry.id === session.provider);
  return html`<a class=${'nav-session' + (active ? ' active' : '')} href=${'#/s/' + session.id} aria-current=${active ? 'page' : undefined}>
    <${StatusDot} status=${session.status} unread=${session.unread && !active} />
    <span class="nav-title">${session.title}</span>
    <${ProviderMark} id=${session.provider} label=${provider?.label} size=${16} />
    <span class="nav-time">${ago(session.updatedAt)}</span>
  </a>`;
}

function Sidebar({ route }) {
  const projects = useStore(s => s.projects);
  const sessions = useStore(s => s.sessions);
  const providers = useStore(s => s.providers);
  const [showArchived, setShowArchived] = useState(false);
  const searching = useStore(s => !!(s.searchQuery || '').trim() || !!s.searchOpen);   // the palette's list replaces the session list while it is open
  const [, tick] = useState(0);
  useEffect(() => { const timer = setInterval(() => tick(n => n + 1), 60000); return () => clearInterval(timer); }, []);

  const groups = useMemo(() => {
    const visible = sessions.filter(session => showArchived || !session.archived);
    return projects.map(project => {
      const own = visible.filter(session => session.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt);
      // Sessions started together are shown as one comparison with its members beneath.
      const rows = [], seen = new Set();
      for (const session of own) {
        if (!session.groupId) { rows.push({ session }); continue; }
        if (seen.has(session.groupId)) continue;
        seen.add(session.groupId);
        rows.push({ group: session.groupId, members: own.filter(entry => entry.groupId === session.groupId).sort((a, b) => a.createdAt - b.createdAt) });
      }
      return { project, rows };
    }).filter(group => group.rows.length || projects.length <= 6);
  }, [projects, sessions, showArchived]);
  const archived = sessions.filter(session => session.archived).length;
  const waiting = sessions.filter(session => session.status === 'waiting' && !session.archived).length;
  const device = useStore(s => s.remote?.device);   // a paired phone or tablet sees fewer places
  const link = (view, icon, label, badge) => html`<a class=${'nav-link' + (route.view === view ? ' active' : '')} href=${'#/' + view} aria-current=${route.view === view ? 'page' : undefined}>
    <${Icon} name=${icon} /> <span>${label}</span>${badge ? html`<span class="count">${badge}</span>` : null}</a>`;

  return html`<nav class="sidebar" aria-label="Sessions">
    <a class="brand" href="#/new"><img src="/icon.svg" width="24" height="24" alt="" /><span>AgentSutra</span></a>
    ${!device && html`<a class="btn btn-primary new-btn" href="#/new"><${Icon} name="plus" /> New session</a>`}
    <${SearchBox} />
    <div class=${'nav-scroll' + (searching ? ' hidden' : '')}>
      ${waiting > 0 && html`<div class="nav-alert"><${Icon} name="shield" size=${14} /> ${waiting} ${waiting === 1 ? 'session needs' : 'sessions need'} your approval</div>`}
      ${groups.map(({ project, rows }) => html`<section key=${project.id}>
        <h2 title=${project.path}><${Icon} name="folder" size=${13} /> ${project.name}</h2>
        ${!rows.length && html`<p class="nav-empty">No sessions yet</p>`}
        ${rows.map(row => row.session
          ? html`<${SessionLink} key=${row.session.id} session=${row.session} active=${route.view === 's' && route.id === row.session.id} providers=${providers} />`
          : html`<div class="nav-group" key=${row.group}>
              <a class=${'nav-session group-head' + (route.view === (row.group.startsWith('t_') ? 't' : 'g') && route.id === row.group ? ' active' : '')} href=${(row.group.startsWith('t_') ? '#/t/' : '#/g/') + row.group}>
                <${Icon} name=${row.group.startsWith('t_') ? 'branch' : 'columns'} size=${14} /><span class="nav-title">${row.members[0].title}</span><span class="nav-time">${row.group.startsWith('t_') ? 'team of ' + row.members.length : row.members.length + ' agents'}</span></a>
              ${row.members.map(member => html`<${SessionLink} key=${member.id} session=${{ ...member, title: member.teamRole === 'worker' ? member.title : (member.teamRole === 'lead' ? 'Lead · ' : '') + (providers.find(p => p.id === member.provider)?.label || member.provider) }}
                active=${route.view === 's' && route.id === member.id} providers=${providers} />`)}
            </div>`)}
      </section>`)}
      ${!projects.length && html`<p class="nav-empty pad">Add a project folder to get started.</p>`}
      ${archived > 0 && html`<button class="nav-toggle" onClick=${() => setShowArchived(!showArchived)}>${showArchived ? 'Hide' : 'Show'} ${archived} archived</button>`}
    </div>
    <div class="nav-foot">
      ${link('home', 'grid', device ? 'Needs you' : 'Dashboard', waiting || null)}
      ${!device && html`${link('mcp', 'plug', 'MCP servers')}
      ${link('agents', 'bot', 'Agents', providers.filter(provider => provider.available).length)}
      ${link('models', 'sparkle', 'Models')}
      ${link('automations', 'clock', 'Automations')}
      ${link('settings', 'gear', 'Settings')}`}
    </div>
  </nav>`;
}

function App() {
  const ready = useStore(s => s.ready);
  const error = useStore(s => s.error);
  const connection = useStore(s => s.connection);
  const theme = useStore(s => s.settings.theme);
  const device = useStore(s => s.remote?.device);
  const waiting = useStore(s => s.sessions.filter(session => session.status === 'waiting' && !session.archived).length);
  const route = useRoute();
  const [menu, setMenu] = useState(false);
  useEffect(() => { setMenu(false); }, [route.view, route.id]);
  useEffect(() => { document.documentElement.dataset.theme = theme && theme !== 'system' ? theme : ''; }, [theme]);
  useEffect(() => {
    document.documentElement.toggleAttribute('data-device', !!device);
    // On a narrow screen the changes panel covers the conversation, so a phone starts on the conversation and opens Changes when asked.
    try { if (device && localStorage.getItem('sutra.changes') === null) localStorage.setItem('sutra.changes', '0'); } catch { /* private mode */ }
  }, [device]);
  useEffect(() => { document.title = (waiting ? '(' + waiting + ') ' : '') + 'AgentSutra'; }, [waiting]);
  useSearchKeys();
  useEffect(() => { const open = () => setMenu(true); addEventListener('sutra-search', open); return () => removeEventListener('sutra-search', open); }, []);
  if (error) return html`<div class="boot"><h1>AgentSutra could not load</h1><p>${error}</p><button class="btn btn-primary" onClick=${() => location.reload()}>Try again</button></div>`;
  if (!ready) return html`<div class="boot">Starting AgentSutra…</div>`;
  // A paired device opens on the approvals and sees only sessions; the server refuses everything else anyway.
  const phone = device && !['s', 'g', 'home'].includes(route.view);
  const view = device && (phone || route.view === 'home') ? html`<${PhoneHome} />` : { new: html`<${NewSession} />`, s: html`<${SessionView} key=${route.id} id=${route.id} />`, g: html`<${CompareView} key=${route.id} id=${route.id} />`, t: html`<${TeamView} key=${route.id} id=${route.id} />`,
    home: html`<${DashboardView} />`, models: html`<${ModelsView} />`,
    mcp: html`<${McpView} />`, agents: html`<${AgentsView} />`, automations: html`<${AutomationsView} />`, settings: html`<${SettingsView} />` }[route.view] || html`<${NewSession} />`;
  return html`<div class=${'shell' + (menu ? ' menu-open' : '')}>
    <${Sidebar} route=${route} />
    ${menu && html`<button class="scrim" aria-label="Close menu" onClick=${() => setMenu(false)}></button>`}
    <div class="content">
      <div class="topbar">
        <button class="icon-btn" aria-label="Open menu" aria-expanded=${menu} onClick=${() => setMenu(true)}><${Icon} name="menu" /></button>
        <a class="brand" href="#/new"><img src="/icon.svg" width="20" height="20" alt="" /><span>AgentSutra</span></a>
        ${waiting > 0 && html`<span class="chip chip-warn">${waiting} waiting</span>`}
      </div>
      ${connection === 'lost' && html`<div class="banner" role="alert">Lost the connection to AgentSutra. Check that it is still running in your terminal; this page reconnects by itself.</div>`}
      ${view}
    </div>
    <${Toasts} />
  </div>`;
}

refresh().then(() => { connect(); initNotifications(); }, error => set({ error: error.message }));
const root = document.getElementById('app');
root.textContent = '';
render(html`<${App} />`, root);
