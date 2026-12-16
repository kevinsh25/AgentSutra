import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { which } from './util.mjs';

// Agents inherit the user's environment: they need their own credentials,
// PATH and config homes. Variables that would confuse a nested agent are removed.
export function agentEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'NODE_OPTIONS']) delete env[key];
  for (const [key, value] of Object.entries(env)) if (value === undefined || value === null) delete env[key];
  return env;
}

// The environment for a program the person asked the app to run (the terminal, the Commands panel, a check, a setup
// command, an action): their own, with what AgentSutra uses for itself taken out. That is anything named for the app's
// model key, the launch token and a team's capability if they are ever in the environment, and any variable that holds a
// key saved in the app or a key an environment variable named by a connection holds. `extra` is the app's own values for
// this program (PORT, TERM) and is added afterwards. This is the one place the list is kept.
const OWN = /^(AGENTSUTRA_(MODEL_KEY|TOKEN|LAUNCH\w*|KEY\w*|TEAM_(KEY|URL|ID))|SUTRA_(KEY|TOKEN)\w*)$/;
export function cleanEnv(extra = {}, secrets = []) {
  const env = agentEnv();
  const hide = secrets.filter(value => typeof value === 'string' && value.length >= 4);
  for (const [key, value] of Object.entries(env)) {
    if (OWN.test(key) || hide.some(secret => String(value).includes(secret))) delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== null) env[key] = value; else delete env[key];
  return env;
}

// Inside Electron, process.execPath is the Electron binary. A child that starts it
// (the demo agent, the MCP launcher) must run as plain Node, not open a window.
// Only that child gets the flag, so an agent's own Electron projects are untouched.
function forChild(file, env) {
  if (!process.versions.electron || file !== process.execPath) return env;
  return { ...(env || process.env), ELECTRON_RUN_AS_NODE: '1' };
}

// Windows looks for a program named without a path in the working directory before PATH, and the working directory
// here is a folder an agent writes to. So the system's own tools are named by their full path, and a program that is
// not on PATH is never looked for by its bare name.
export const systemTool = (name, env = process.env) => win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', name);
export function commandShell(env = process.env) {
  const comspec = env.ComSpec || env.COMSPEC;
  return typeof comspec === 'string' && win32.isAbsolute(comspec) ? comspec : systemTool('cmd.exe', env);
}
export function programFile(command, env, platform = process.platform) {
  const found = which(command, env);
  if (found || platform !== 'win32' || /[/\\]/.test(command)) return found || command;
  return systemTool(command, env || process.env);   // not there either, so starting it fails with "not found" instead of running a file from the folder
}

// Windows has no signals: ending a process leaves whatever it started, and an agent
// installed through npm is a .cmd file that starts the real program. taskkill ends the whole tree.
export function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const plain = () => { try { child.kill(signal); } catch { /* already gone */ } };
  if (process.platform !== 'win32') return plain();
  try {
    spawn(systemTool('taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .once('error', plain).once('exit', code => { if (code) plain(); });
  } catch { plain(); }
}

// Start a program without a shell. A Windows .cmd or .bat file cannot start without one,
// so it goes through cmd with each argument quoted. Shared by agents and project checks.
// With `group`, the program leads its own process group on Linux and macOS, so `killGroup` can end what it started.
// With `keyPipe`, the program gets a fourth descriptor (3) that carries that text and is then closed: a key
// the program reads from a descriptor is not in its environment, so what the program runs does not inherit it.
export function spawnProgram(command, args, { cwd, env, stdin = 'pipe', group = false, keyPipe }) {
  const file = programFile(command, env);
  env = forChild(file, env);
  const stdio = [stdin, 'pipe', 'pipe', ...(keyPipe === undefined ? [] : ['pipe'])];
  const windowsShim = isCmdShim(file);
  if (windowsShim && keyPipe !== undefined) throw new Error(command + ' is a .cmd or .bat file, which cannot be given an extra descriptor.');
  if (windowsShim && args.some(cmdRefuses)) throw new Error(cmdRefusal(command));
  const child = windowsShim
    ? spawn('"' + file + '"', args.map(quoteForCmd), { cwd, env, shell: commandShell(env || process.env), windowsHide: true, stdio })
    : spawn(file, args, { cwd, env, shell: false, windowsHide: true, stdio, detached: group && process.platform !== 'win32' });
  if (keyPipe !== undefined) { child.stdio[3]?.on('error', () => {}); child.stdio[3]?.end(keyPipe); }
  return child;
}

// End a program started with `group` and everything it started, even after the program itself has ended.
export function killGroup(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  if (process.platform === 'win32') return killTree(child, signal);
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

// Start a child that speaks newline-delimited JSON on stdio. `onMessage`
// receives each parsed line, `onClose` fires exactly once.
export function spawnJsonLines(command, args, { cwd, env, onMessage, onClose, onStderr, keyPipe, maxLine = 32 * 1024 * 1024 }) {
  const child = spawnProgram(command, args, { cwd, env, keyPipe });
  let pending = '', stderr = '', closed = false, exited = null, release;
  const gone = new Promise(resolve => { release = resolve; });
  const finish = (code, signal, error) => {
    if (closed) return;
    closed = true;
    if (pending.trim()) deliver(pending);
    try { onClose?.({ code, signal, error, stderr: stderr.trim() }); } finally { release(); }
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
  child.once('exit', (code, signal) => {
    exited = { code, signal };
    // Something the child started can keep the pipes open after it has ended. Do not wait for that forever.
    setTimeout(() => { if (!closed) { child.stdout.destroy(); child.stderr.destroy(); finish(code, signal); } }, 2000).unref?.();
  });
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
    // Ask politely, then insist. Used on interrupt and shutdown. The promise settles once the
    // process has gone: until then Windows will not let its working folder be removed.
    stop(grace = 1500) {
      if (closed) return gone;
      try { child.stdin.end(); } catch { /* already closed */ }
      killTree(child);
      if (process.platform !== 'win32') {
        const timer = setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, grace);
        timer.unref?.();
      }
      return gone;
    }
  };
}

// A .cmd or .bat file is run by cmd.exe, which reads some characters itself. Inside quotes only % (and ! with
// delayed expansion) still act, but cmd flips "in quotes" at every double quote, including one escaped for the
// program, so text after an embedded quote can be outside quotes and & | < > ^ ( ) there run commands.
// A line break ends the command line. Such an argument cannot be passed as written, so it is refused. A plain quote (the JSON drivers pass) is fine.
export const isCmdShim = (file, platform = process.platform) => platform === 'win32' && /\.(cmd|bat)$/i.test(file || '');
export const cmdRefuses = arg => /[%!\r\n]/.test(arg) || (arg.includes('"') && /[&|<>^()]/.test(arg));
const cmdRefusal = command => command + ' is a .cmd or .bat file here, and Windows cannot pass it an argument containing % or ! or a line break, or a double quote together with & | < > ^ ( or ), exactly as written. Use the program\'s .exe, or change the text.';

export function quoteForCmd(arg) {
  if (!/[\s"&|<>^%!()]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

// Run a short command and collect its output. Never throws.
// With `binary`, stdout is returned as a Buffer, for output that must keep its exact bytes.
// With `group`, the program leads its own process group, and a time limit or size limit ends everything it started.
export function run(command, args, { cwd, env, timeout = 15000, input, maxBuffer = 16 * 1024 * 1024, binary = false, group = false } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, { cwd, env: forChild(command, env), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], detached: group && process.platform !== 'win32' });
    } catch (error) {
      return resolve({ code: null, stdout: '', stderr: String(error.message), error });
    }
    let stdout = binary ? [] : '', stderr = '', size = 0, settled = false;
    const text = () => binary ? Buffer.concat(stdout) : stdout;
    const done = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const stop = () => group ? killGroup(child, 'SIGKILL') : child.kill('SIGKILL');
    const timer = setTimeout(() => { stop(); done({ code: null, stdout: text(), stderr: stderr || 'timed out', timedOut: true }); }, timeout);
    if (!binary) child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxBuffer) { stop(); return done({ code: null, stdout: text(), stderr: 'output too large', truncated: true }); }
      if (binary) stdout.push(chunk); else stdout += chunk;
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000); });
    child.stdin.on('error', () => {});
    child.once('error', error => done({ code: null, stdout: text(), stderr: String(error.message), error }));
    child.once('close', code => done({ code, stdout: text(), stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}
