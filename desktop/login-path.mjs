import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';

const START = '__AGENTSUTRA_PATH_START__', END = '__AGENTSUTRA_PATH_END__';

// A launcher gives GUI apps a bare PATH, so `claude` and `codex` would not be found.
// Ask the user's login shell for its PATH once. Any failure just keeps the current one.
// It settles as soon as the end marker arrives: a background process started by an rc file
// can hold the pipe open long after the shell is done, and nothing may change PATH later.
export function loginShellPath({ timeout = 4000, shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh') } = {}) {
  if (process.platform === 'win32') return Promise.resolve();
  return new Promise(resolve => {
    let out = '', child, settled = false;
    const finish = apply => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* gone */ }
      if (apply) {
        const found = out.match(new RegExp(START + '\\r?\\n([^\\r\\n]*)\\r?\\n' + END));
        if (found?.[1]) process.env.PATH = [...new Set([...found[1].split(delimiter), ...(process.env.PATH || '').split(delimiter)].filter(Boolean))].join(delimiter);
      }
      resolve();
    };
    const timer = setTimeout(() => finish(false), timeout);
    try {
      child = spawn(shell, ['-l', '-i', '-c', `echo ${START}; printenv PATH; echo ${END}`],
        { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TERM: 'dumb' } });
    } catch { return finish(false); }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out = (out + chunk).slice(-65536); if (out.includes(END)) finish(true); });
    child.once('error', () => finish(false));
    child.once('exit', () => finish(true));
    child.once('close', () => finish(true));
  });
}
