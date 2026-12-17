import { go } from '/store.mjs';
import { gitAction } from '/diff.mjs';
import { exportSession } from '/views/search.mjs';
import { interruptSession, setSessionMode } from '/views/session.mjs';

// Runs a palette action by calling the code the matching button calls. Nothing here talks to the server on its own.
// Loaded the first time an action is chosen, so the palette does not pull in the session view at start.
export function runAction(run) {
  switch (run.type) {
    case 'go': return go(run.path);
    case 'stop': return interruptSession(run.id);
    case 'mode': return setSessionMode(run.id, run.mode);
    case 'export': return exportSession(run.id);
    case 'panel': return dispatchEvent(new CustomEvent('sutra-panel', { detail: run.panel }));
    case 'commit': return gitAction(run.id, 'commit').then(ok => { if (ok) dispatchEvent(new CustomEvent('sutra-panel', { detail: 'changes' })); });
    default: return undefined;
  }
}
