// An optional container for the commands the app runs for a project's sessions: the built-in agent's shell tool,
// the project's check and the commands panel. The container is made by the person's own docker or podman.
// The setting is the person's alone (PATCH /api/projects/:id); nothing else, and nothing in a repository, reads or sets it.
// Every caller goes through `engineArgs`, which builds one argument list that is given to the engine without a shell.
// When the sandbox cannot start, the command is refused. It is never run on the computer instead.
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { agentEnv, killTree, run, spawnProgram } from './proc.mjs';
import { HttpError, record, which } from './util.mjs';

export const ENGINES = ['docker', 'podman'];
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,199}$/;   // no leading "-", no spaces, no control characters
const DEFAULTS = { network: 'none', memoryMb: 2048, cpus: 2, pidsLimit: 512 };
const PREFLIGHT_MS = 20000;
const KILL_MS = 10000;

// The settings as the person typed them, checked strictly. Only the person's PATCH reaches this.
export function parseSandbox(value) {
  if (value === null) return null;
  const bad = message => new HttpError(400, message);
  if (!record(value)) throw bad('The sandbox must be an object, or null to turn it off.');
  for (const key of Object.keys(value)) if (!['engine', 'image', 'network', 'memoryMb', 'cpus', 'pidsLimit', 'runAsRoot'].includes(key)) throw bad('Unknown sandbox setting "' + key.slice(0, 40) + '".');
  const { engine, image, network = DEFAULTS.network, memoryMb = DEFAULTS.memoryMb, cpus = DEFAULTS.cpus, pidsLimit = DEFAULTS.pidsLimit, runAsRoot = false } = value;
  if (!ENGINES.includes(engine)) throw bad('Choose docker or podman.');
  if (typeof image !== 'string' || !IMAGE.test(image) || image.includes('..') || image.includes('//')) throw bad('Enter an image name such as node:22 or ghcr.io/acme/tools:1, with no spaces and not starting with "-".');
  if (network !== 'none' && network !== 'on') throw bad('Network must be "none" or "on".');
  if (!Number.isInteger(memoryMb) || memoryMb < 64 || memoryMb > 262144) throw bad('Memory must be a whole number of megabytes from 64 to 262144.');
  if (typeof cpus !== 'number' || !Number.isFinite(cpus) || cpus < 0.1 || cpus > 128 || Math.round(cpus * 100) !== cpus * 100) throw bad('CPUs must be a number from 0.1 to 128, with at most two decimals.');
  if (!Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 65536) throw bad('The process limit must be a whole number from 16 to 65536.');
  if (typeof runAsRoot !== 'boolean') throw bad('"Run as root in the container" must be true or false.');
  return { engine, image, network, memoryMb, cpus, pidsLimit, ...(runAsRoot ? { runAsRoot } : {}) };
}

export const pullLine = config => config.engine + ' pull ' + config.image;
const dataHash = root => createHash('sha256').update(String(root)).digest('hex').slice(0, 16);

// The engine program: docker or podman on PATH by absolute path. AGENTSUTRA_DOCKER names a replacement, as AGENTSUTRA_GH
// does for gh. Windows never looks a program up in the session folder: `which` reads PATH and nothing else.
export function engineProgram(config, env = process.env) {
  return which(env.AGENTSUTRA_DOCKER || config.engine, env);
}

const real = path => { try { return realpathSync.native(path); } catch { return null; } };   // native: Windows spells a folder one way (not RUNNER~1), so two spellings cannot slip past a containment check
const inside = (parent, child) => { const rel = relative(parent, child); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };
const kind = path => { try { const stat = lstatSync(path); return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other'; } catch { return null; } };
// The engines read `--mount` as one line of comma-separated `key=value` fields, CSV style: a comma starts a new field, a
// double quote starts a quoted one and a line break ends the line, so a folder name with one of them could add or change
// a field (another source folder, no `readonly`). `=` and `:` are safe there: each field is split at its first `=` only, and
// `--mount` does not split at colons. A leading `-` could be taken for an option. Such a folder is refused, not escaped.
export const unmountable = path => /[,"\r\n]/.test(path) || path.startsWith('-');
const UNMOUNTABLE = 'The sandbox cannot use this folder because its path contains a comma, a double quote or a line break, which the container engine cannot mount safely. Rename the folder, or a folder above it, then try again.';
const runningAsRoot = (platform = process.platform, uid = process.getuid?.()) => platform !== 'win32' && uid === 0;
export const ROOT_REFUSED = 'AgentSutra is running as root, so commands in the container would run as root too. To allow that, tick "Run as root in the container" in this project\'s sandbox settings. Otherwise start AgentSutra as your own user.';

// The folders the container may see. Returns { root, workdir, gitDir, dotGit } or { refused }.
// `root` is the session's folder (its worktree, or the project folder), `gitDir` the main repository's Git folder (worktrees).
export function mounts({ meta, dataRoot, home = homedir(), worktreesDir }) {
  const tree = meta.worktree && !meta.worktree.removed ? meta.worktree : null;
  const root = real(tree ? tree.path : meta.cwd);
  const cwd = real(meta.cwd);
  if (!root || !cwd || !inside(root, cwd)) return { refused: 'The session\'s folder is missing, so there is nothing to mount.' };
  const data = real(dataRoot) || dataRoot, user = real(home) || home;
  const anchor = dirname(root) === root;   // "/" or a drive's top folder
  const wide = path => inside(root, path);   // the folder is, or contains, this path
  const worktrees = worktreesDir ? (real(worktreesDir) || worktreesDir) : join(data, 'worktrees');
  if (anchor || root === user || wide(user) || wide(data) || (inside(data, root) && !inside(worktrees, root))) {
    return { refused: 'The sandbox will not mount this folder because it is, or holds, your home folder or the app\'s data folder. Use a project folder of its own.' };
  }
  const out = { root, workdir: '/work' + (cwd === root ? '' : '/' + relative(root, cwd).split(sep).join('/')) };
  // The session's own .git (a file in a worktree, a folder in a project) is laid read-only over the writable folder:
  // a container that could change it could point Git at hooks or settings. When the folder has no .git at all (a project
  // folder that is not a repository, or a subfolder of one), an empty folder of the app's is laid there read-only, so no
  // repository can be made at the top of /work. The app's own Git never uses a .git that a container could write anyway
  // (core/git.mjs names the repository on every call); this is a second line, and Git folders in subfolders stay possible.
  const dotGit = join(root, '.git'), found = kind(dotGit);
  if (found === 'dir' || found === 'file') out.dotGit = dotGit;
  else if (found === 'other') return { refused: 'The .git entry at the top of this session\'s folder is a link, which the sandbox will not mount over. Remove it, then try again.' };
  else out.emptyGit = join(data, 'sandbox', 'empty');
  if (tree && tree.repo) {
    const common = real(join(tree.repo, '.git'));
    if (common && kind(common) === 'dir' && !inside(root, common)) out.gitDir = common;
  }
  if ([out.root, out.dotGit, out.gitDir, out.emptyGit].some(path => path && unmountable(path))) return { refused: UNMOUNTABLE };
  return out;
}

// The one place the argument list for the engine is built. `shell` is a command line the person or the agent wrote: it goes in
// as one argument after -c. `argv` is a program with its own arguments, run without any shell (the project's check, setup command and actions).
export function engineArgs({ config, name, sessionId, dataRoot, folders, shell, argv, port, platform = process.platform, uid = process.getuid?.(), gid = process.getgid?.() }) {
  const args = ['run', '--rm', '-i', '--init', '--name', name, '--pull', 'never',
    '--label', 'agentsutra.session=' + sessionId, '--label', 'agentsutra.home=' + dataHash(dataRoot),
    '--workdir', folders.workdir, '--mount', 'type=bind,src=' + folders.root + ',dst=/work'];
  if (folders.dotGit) args.push('--mount', 'type=bind,src=' + folders.dotGit + ',dst=/work/.git,readonly');
  else if (folders.emptyGit) args.push('--mount', 'type=bind,src=' + folders.emptyGit + ',dst=/work/.git,readonly');
  if (folders.gitDir) args.push('--mount', 'type=bind,src=' + folders.gitDir + ',dst=' + folders.gitDir + ',readonly');
  args.push('--network', config.network === 'on' ? 'bridge' : 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', String(config.pidsLimit), '--memory', config.memoryMb + 'm', '--cpus', String(config.cpus));
  // As root, launch refuses unless the person allowed root (ROOT_REFUSED); then the container runs as root and says so.
  if (platform !== 'win32' && uid !== undefined && gid !== undefined) {
    if (config.engine === 'podman') args.push('--userns', 'keep-id');
    args.push('--user', uid + ':' + gid);
  }
  // The container gets no environment from this computer: no keys, no AGENTSUTRA_ variables, nothing else.
  args.push('--env', 'HOME=/tmp', '--env', 'TERM=dumb', '--env', 'LANG=C.UTF-8');
  // A project's long-running action (a dev server) is told its port, which is the app's own number and nothing from this computer's
  // environment. The port is published for the computer's loopback address only, and only when the sandbox's network is on: with the
  // network off nothing can reach into the container, so the person is told the link is not available. See docs/actions.md.
  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('The port is not a valid port number.');
    args.push('--env', 'PORT=' + port, '--env', 'AGENTSUTRA_PORT=' + port);
    if (config.network === 'on') args.push('--publish', '127.0.0.1:' + port + ':' + port);
  }
  args.push(config.image);
  if (argv) args.push(...argv); else args.push('/bin/sh', '-c', shell);
  return args;
}

// Says what is wrong in the words a person can act on.
const refusal = (what, config) => what + ' Nothing was run on this computer. To run without the sandbox, turn it off for the project (Sandbox… on the dashboard).';
const missingEngine = config => refusal('The sandbox for this project uses ' + config.engine + ', but no program named ' + (process.env.AGENTSUTRA_DOCKER || config.engine) + ' was found on this computer.', config);

export function createSandbox({ store }) {
  const dataRoot = () => store.root;
  const projectOf = meta => store.state.projects.find(project => project.id === meta?.projectId);
  const active = new Map();   // container name -> box

  // What the engine says about itself and about an image: `version` and `image inspect`, nothing that changes anything.
  async function inspect(config) {
    const program = engineProgram(config);
    if (!program) return { engine: { found: false }, message: 'No program named ' + (process.env.AGENTSUTRA_DOCKER || config.engine) + ' was found on this computer.', pull: pullLine(config) };
    const env = agentEnv(), cwd = tmpdir();
    const version = await run(program, ['version', '--format', '{{.Server.Version}}'], { cwd, env, timeout: PREFLIGHT_MS });
    const engine = { found: true, running: version.code === 0, version: version.code === 0 ? version.stdout.trim().slice(0, 100) : null, error: version.code === 0 ? null : (version.stderr || 'did not answer').trim().slice(-400) };
    if (!engine.running) return { engine, message: config.engine + ' is installed but did not answer. Start it, then check again. ' + engine.error, pull: pullLine(config) };
    const image = await run(program, ['image', 'inspect', '--format', '{{.Id}}', config.image], { cwd, env, timeout: PREFLIGHT_MS });
    if (image.code !== 0) return { engine, image: { present: false }, message: 'The image ' + config.image + ' is not on this computer. The app never pulls images itself. Run this line in a terminal, then check again:', pull: pullLine(config) };
    if (runningAsRoot() && !config.runAsRoot) return { engine, image: { present: true, id: image.stdout.trim().slice(0, 80) }, message: ROOT_REFUSED };
    return { engine, image: { present: true, id: image.stdout.trim().slice(0, 80) }, message: 'Ready: ' + config.engine + (engine.version ? ' ' + engine.version : '') + ' is running and ' + config.image + ' is on this computer.' + (runningAsRoot() ? ' Commands will run as root in the container, because AgentSutra runs as root and you allowed it.' : '') };
  }

  // Starts a command in a container. Returns at once with an object that acts like a child process: `stdout`, `stderr`,
  // 'error', 'exit' and 'close' events, and `stop()`. A refusal arrives as an 'error' event; nothing runs on the computer.
  function launch(meta, { shell, argv, port, onStarted } = {}) {
    const config = projectOf(meta)?.sandbox;
    if (!config) throw new Error('This project has no sandbox.');
    const name = 'agentsutra-' + randomBytes(8).toString('hex');
    const box = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, name, image: config.image, pid: undefined });
    let client = null, program = null, over = false, stopped = false, closed;
    const done = new Promise(resolve => { closed = resolve; });
    const end = (code, signal = null) => {
      if (over) return;
      over = true;
      box.exitCode = code; box.signalCode = signal;
      active.delete(name);
      box.stdout.end(); box.stderr.end();
      box.emit('exit', code, signal); box.emit('close', code, signal);
      closed();
    };
    const refuse = message => { if (over) return; box.emit('error', Object.assign(new Error(message), { refused: true })); end(null); };
    active.set(name, box);

    box.stop = async () => {
      stopped = true;
      if (over) return;
      if (!client) return done;   // still checking: it will not start
      // The container is ended by name, then the client. Killing only the client would leave the container running.
      for (let tries = 0; tries < 25 && !over; tries++) {
        await run(program, ['kill', name], { cwd: tmpdir(), env: agentEnv(), timeout: KILL_MS });
        if (over) break;
        await Promise.race([done, new Promise(resolve => setTimeout(resolve, 200))]);
      }
      if (!over) { killTree(client, 'SIGKILL'); await Promise.race([done, new Promise(resolve => setTimeout(resolve, 2000))]); }
      end(null, 'SIGKILL');
      return done;
    };

    Promise.resolve().then(async () => {   // after the caller has attached its listeners
      program = engineProgram(config);
      if (!program) return refuse(missingEngine(config));
      if (runningAsRoot() && !config.runAsRoot) return refuse(refusal(ROOT_REFUSED, config));
      const folders = mounts({ meta, dataRoot: dataRoot(), worktreesDir: store.worktreesDir });
      if (folders.refused) return refuse(refusal(folders.refused, config));
      if (folders.emptyGit) {
        try { mkdirSync(folders.emptyGit, { recursive: true }); if (readdirSync(folders.emptyGit).length) throw new Error('the folder ' + folders.emptyGit + ' should be empty; remove what is in it'); }
        catch (error) { return refuse(refusal('The sandbox could not prepare its empty folder: ' + error.message, config)); }
        // The engine makes an empty .git folder in the session's folder to mount over; it is removed when the container ends.
        box.once('close', () => { try { rmdirSync(join(folders.root, '.git')); } catch { /* not empty, in use or gone: left alone */ } });
      }
      const env = agentEnv(), cwd = tmpdir();
      const state = await inspect(config);
      if (stopped) return end(null, 'SIGTERM');
      if (!state.engine.found) return refuse(missingEngine(config));
      if (!state.engine.running) return refuse(refusal(config.engine + ' did not answer (is it running?): ' + state.engine.error, config));
      if (!state.image?.present) return refuse(refusal('The image ' + config.image + ' is not on this computer, and the app never pulls images itself. Run `' + pullLine(config) + '` yourself, then try again.', config));
      const args = engineArgs({ config, name, sessionId: meta.id, dataRoot: dataRoot(), folders, shell, argv, ...(port ? { port } : {}) });
      try { client = spawnProgram(program, args, { cwd, env, stdin: 'ignore', group: true }); }
      catch (error) { return refuse(refusal('Could not start ' + config.engine + ': ' + error.message, config)); }
      box.pid = client.pid;
      client.stdout.on('data', chunk => box.stdout.write(chunk));
      client.stderr.on('data', chunk => box.stderr.write(chunk));
      client.once('error', error => refuse(refusal('Could not start ' + config.engine + ': ' + error.message, config)));
      client.once('close', (code, signal) => end(code, signal));
      onStarted?.(box);
    }).catch(error => refuse(refusal('The sandbox could not start: ' + error.message, config)));
    return box;
  }

  // Containers that an earlier run of this app left behind (it was killed): found by the labels this app puts on its own, never by name.
  async function cleanup() {
    const hash = dataHash(dataRoot());
    const seen = new Set();
    for (const project of store.state.projects) {
      const config = project.sandbox;
      if (!config || seen.has(config.engine)) continue;
      seen.add(config.engine);
      const program = engineProgram(config);
      if (!program) continue;
      const options = { cwd: tmpdir(), env: agentEnv(), timeout: PREFLIGHT_MS };
      const listed = await run(program, ['ps', '-q', '--filter', 'label=agentsutra.home=' + hash, '--filter', 'label=agentsutra.session'], options);
      if (listed.code !== 0) continue;
      const ids = listed.stdout.split(/\s+/).filter(id => /^[A-Za-z0-9]{6,80}$/.test(id));
      if (ids.length) await run(program, ['kill', ...ids], options);
    }
  }

  return {
    // The project's settings when this session's project has a sandbox, else null.
    configFor: meta => projectOf(meta)?.sandbox || null,
    launch, inspect, cleanup, parse: parseSandbox,
    stopAll: () => Promise.all([...active.values()].map(box => box.stop()))
  };
}
