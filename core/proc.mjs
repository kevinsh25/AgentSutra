import { spawn } from 'node:child_process';
import { which } from './util.mjs';

// Agents inherit the user's environment: they need their own credentials,
// PATH and config homes. Variables that would confuse a nested agent are removed.
export function agentEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'NODE_OPTIONS']) delete env[key];
  for (const [key, value] of Object.entries(env)) if (value === undefined || value === null) delete env[key];
  return env;
}

// Inside Electron, process.execPath is the Electron binary. A child that starts it
// (the demo agent, the MCP launcher) must run as plain Node, not open a window.
// Only that child gets the flag, so an agent's own Electron projects are untouched.
function forChild(file, env) {
  if (!process.versions.electron || file !== process.execPath) return env;
  return { ...(env || process.env), ELECTRON_RUN_AS_NODE: '1' };
}

// Start a child that speaks newline-delimited JSON on stdio. `onMessage`
// receives each parsed line, `onClose` fires exactly once.
export function spawnJsonLines(command, args, { cwd, env, onMessage, onClose, onStderr, maxLine = 32 * 1024 * 1024 }) {
  const file = which(command, env) || command;
  env = forChild(file, env);
  const windowsShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
  const child = windowsShim
    ? spawn('"' + file + '"', args.map(quoteForCmd), { cwd, env, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(file, args, { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let pending = '', stderr = '', closed = false, exited = null;
  const finish = (code, signal, error) => {
    if (closed) return;
    closed = true;
    if (pending.trim()) deliver(pending);
    onClose?.({ code, signal, error, stderr: stderr.trim() });
  };
  const deliver = line => {
    let message;
    try { message = JSON.parse(line); } catch { stderr = (stderr + '\n' + line).slice(-4000); return; }
    try { onMessage(message); } catch (error) { stderr = (stderr + '\n' + (error?.stack || error)).slice(-4000); }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    pending += chunk;
    if (pending.length > maxLine) { pending = ''; child.kill(); return; }
    let index;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (line.trim()) deliver(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); onStderr?.(chunk); });
  child.stdin.on('error', () => {});
  child.once('error', error => finish(null, null, error));
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  child.once('close', (code, signal) => finish(code ?? exited?.code ?? null, signal ?? exited?.signal ?? null));
  return {
    child,
    get closed() { return closed; },
    write(message) {
      if (closed || child.stdin.destroyed || !child.stdin.writable) return false;
      child.stdin.write(JSON.stringify(message) + '\n');
      return true;
    },
    end() { if (!child.stdin.destroyed) child.stdin.end(); },
    // Ask politely, then insist. Used on interrupt and shutdown.
    stop(grace = 1500) {
      if (closed) return;
      try { child.stdin.end(); } catch { /* already closed */ }
      child.kill('SIGTERM');
      const timer = setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, grace);
      timer.unref?.();
    }
  };
}

function quoteForCmd(arg) {
  if (!/[\s"&|<>^%!()]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

// Run a short command and collect its output. Never throws.
export function run(command, args, { cwd, env, timeout = 15000, input, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, { cwd, env: forChild(command, env), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      return resolve({ code: null, stdout: '', stderr: String(error.message), error });
    }
    let stdout = '', stderr = '', size = 0, settled = false;
    const done = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done({ code: null, stdout, stderr: stderr || 'timed out', timedOut: true }); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxBuffer) { child.kill('SIGKILL'); return done({ code: null, stdout, stderr: 'output too large', truncated: true }); }
      stdout += chunk;
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000); });
    child.stdin.on('error', () => {});
    child.once('error', error => done({ code: null, stdout, stderr: String(error.message), error }));
    child.once('close', code => done({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}
