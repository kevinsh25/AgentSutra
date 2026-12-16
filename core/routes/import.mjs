// Routes for bringing a Claude Code or Codex conversation into AgentSutra; see core/import.mjs. The token, Host and Origin
// checks happen before any route runs, and a paired device is refused (these routes are not in DEVICE_ROUTES in core/remote.mjs).
import { savedKeys } from '../export.mjs';
import { agentLabel, listSessions, loadSession, projectFor } from '../import.mjs';
import { MODES } from '../hub.mjs';
import { HttpError, isDirectory } from '../util.mjs';

const WORD = { 'lines that could not be read': 'lines that could not be read' };

export async function importRoutes({ route, body, url, store, hub, providers }) {
  switch (route) {
    case 'GET import/sessions': {
      const agent = url.searchParams.get('agent') || '';
      const wanted = url.searchParams.get('project') || undefined;
      if (wanted && !store.state.projects.some(project => project.id === wanted)) throw new HttpError(404, 'That project no longer exists.');
      const found = listSessions({ agent, projects: store.state.projects, project: wanted, keys: savedKeys(store) });
      const target = wanted ? store.state.projects.find(project => project.id === wanted) : null;
      const available = !!providers.get(agent)?.available;
      return { body: { ...found, available, sessions: found.sessions.map(({ encodedOk, ...entry }) => ({ ...entry, resumes: available && encodedOk && isDirectory(entry.folder) && (target ? projectFor([target], entry.folder) !== null : !!entry.project) })) } };
    }
    case 'POST import': {
      const { agent, id, key, projectId } = body;
      const mode = body.mode === undefined ? 'ask' : body.mode;   // never taken from the file: the person picks it here
      if (!MODES.includes(mode)) throw new HttpError(400, 'Unknown permission mode.');
      const project = typeof projectId === 'string' ? store.state.projects.find(entry => entry.id === projectId) : null;
      if (!project) throw new HttpError(404, 'Choose a project to import into.');
      const loaded = loadSession({ agent, id, key, keys: savedKeys(store) });
      const label = agentLabel(agent);
      const provider = providers.get(agent);
      const here = !!loaded.cwd && isDirectory(loaded.cwd) && projectFor([project], loaded.cwd) !== null;
      // Resuming needs the agent's program, the folder the conversation was made in (it keys them by folder) inside this project, and the file in its place.
      let why = '';
      if (!provider?.available) why = label + ' is not installed or not set up on this machine.';
      else if (!here) why = 'The conversation was made in a folder that is not inside this project.';
      else if (!loaded.encodedOk) why = label + ' stores this conversation under a folder name that does not match its folder.';
      const resumable = !why;
      const note = resumable
        ? 'Imported from ' + label + '. New messages continue the same ' + label + ' conversation, in the project folder itself (not in a worktree).'
        : 'Imported from ' + label + ': history only — a new message starts a new conversation with this history not sent. ' + why;
      const parts = [];
      if (loaded.notShown) parts.push(loaded.notShown + (loaded.notShown === 1 ? ' record was' : ' records were') + ' not shown (' + loaded.reasons.map(entry => entry.count + ' ' + (WORD[entry.reason] || entry.reason)).join(', ') + ').');
      parts.push(...loaded.notes);
      const header = { id: 'imp_0', type: 'info', text: [note, ...parts].join(' ') };
      const meta = await hub.importSession({
        projectId: project.id, provider: agent, mode, title: loaded.title, cwd: resumable || here ? loaded.cwd : project.path,
        items: [header, ...loaded.items], providerSessionId: resumable ? loaded.id : undefined, model: loaded.model,
        // The cost the conversation already had counts only for the Claude Code conversation it was recorded for, and only when that
        // conversation is resumed: never for a history-only import (see the Claude driver).
        imported: { agent, at: Date.now(), shown: loaded.items.length, notShown: loaded.notShown, resumable, ...(resumable && agent === 'claude' && loaded.cost ? { costUsd: loaded.cost, costSessionId: loaded.id } : {}) }
      });
      return { status: 201, body: { session: meta, resumable, notShown: loaded.notShown, notes: loaded.notes } };
    }
    default: return undefined;
  }
}
