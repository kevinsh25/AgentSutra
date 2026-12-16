#!/usr/bin/env node
// Runs benchmark tasks against agents through AgentSutra's own core and writes one JSON record per run.
//
//   node bench/run.mjs --agents demo,claude --tasks all --mode auto-edit --out DIR [--repeat N]
//
// See docs/benchmarks.md. Nothing here retries a run, hides a failure or skips an agent without a record.
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseCheck } from '../core/checks.mjs';
import { gitSync, placeOf } from '../core/git.mjs';
import { snapshotPatch, sha256 } from '../core/patch.mjs';
import { createSecrets, openKeys, redact } from '../core/secrets.mjs';
import { MODES } from '../core/hub.mjs';
import { VERSION } from '../core/util.mjs';

export const TASKS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'tasks');
export const STATUSES = ['finished', 'failed', 'timed_out', 'needs_approval', 'agent_unavailable', 'interrupted'];
export const KIT_MARKER = 'agentsutra-bench';   // in run.json, so a later run can tell an earlier output folder of this kit from any other folder
const KIT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const STOP_WAIT_MS = 20000;   // how long an agent gets to end its turn after it was told to stop
export const INTERRUPTED = 'INTERRUPTED';   // the code of the error an `ask` function throws when the person pressed Ctrl+C

// ---- tasks ----------------------------------------------------------------
export function loadTasks(dir = TASKS_DIR) {
  const tasks = [];
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, 'task.json');
    if (!existsSync(file)) continue;
    const task = JSON.parse(readFileSync(file, 'utf8'));
    const bad = message => new Error('Task ' + name + ': ' + message);
    if (task.name !== name) throw bad('"name" must be the folder name.');
    for (const key of ['title', 'kind', 'prompt']) if (typeof task[key] !== 'string' || !task[key].trim()) throw bad('"' + key + '" must be text.');
    if (!Array.isArray(task.acceptance) || !task.acceptance.length || task.acceptance.some(line => typeof line !== 'string')) throw bad('"acceptance" must be a list of sentences.');
    if (!Number.isInteger(task.timeLimitSeconds) || task.timeLimitSeconds < 1) throw bad('"timeLimitSeconds" must be a whole number of seconds.');
    const check = parseCheck({ ...task.check, auto: false, timeoutSeconds: task.check?.timeoutSeconds ?? 300 });
    if (!existsSync(join(dir, name, 'project'))) throw bad('there is no project/ folder.');
    // The files that make up the check. The runner restores them from the starting commit before it runs the check.
    if (!Array.isArray(task.protectedPaths) || !task.protectedPaths.length) throw bad('"protectedPaths" must list the files and folders the check depends on.');
    for (const path of task.protectedPaths) {
      if (typeof path !== 'string' || /^[A-Za-z]:|^\/|\\/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw bad('"protectedPaths" entries are paths inside the project with forward slashes, such as "test": ' + JSON.stringify(path) + '.');
      if (!existsSync(join(dir, name, 'project', path))) throw bad('protected path "' + path + '" is not in project/.');
    }
    tasks.push({ ...task, check, dir: join(dir, name), projectDir: join(dir, name, 'project'), solution: join(dir, name, 'solution.patch') });
  }
  return tasks;
}

// ---- hiding keys ------------------------------------------------------------
const KEY_PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi
];
const ASSIGNED = /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi;

// Every way the same folder shows up in text: as it is, with either slash direction, JSON-escaped, and as a file:// URL.
function pathForms(path) {
  const forms = new Set();
  const bases = new Set([path]);
  try { bases.add(realpathSync(path)); } catch { /* it does not exist (any more) */ }
  for (const base of bases) {
    const plain = base.replace(/[\\/]+$/, '');
    if (plain.length < 4) continue;   // a root folder such as / would blank out half of every record
    const variants = new Set([plain, plain.replace(/\\/g, '/'), plain.replace(/\//g, '\\')]);
    for (const variant of [...variants]) if (/^[A-Za-z]:/.test(variant)) variants.add((variant[0] === variant[0].toUpperCase() ? variant[0].toLowerCase() : variant[0].toUpperCase()) + variant.slice(1));
    for (const variant of variants) {
      forms.add(variant);
      forms.add(JSON.stringify(variant).slice(1, -1));
      const slashed = variant.replace(/\\/g, '/');
      forms.add('file://' + (slashed.startsWith('/') ? '' : '/') + slashed);
    }
    try { forms.add(pathToFileURL(plain).href); } catch { /* not a path a URL can hold */ }
  }
  return [...forms];
}

// Saved keys, the values of environment variables whose names say they hold a secret, anything shaped like a key,
// and folders: the OS temp folder, the home folder and this checkout always, and whatever `extra` lists as
// [path, placeholder] pairs (the runner adds each run's temporary folders). A record then names no user and no machine layout.
const defaultHome = () => process.env.AGENTSUTRA_HOME || join(homedir(), '.agentsutra');
// With the keys kept in the system keychain they exist in this process only after `openKeys`; without it `all()`
// throws, so call `await openKeys(home)` first (the runner does).
export function makeRedactor(home = defaultHome(), env = process.env, extra = []) {
  const keys = [...createSecrets(home).all()];
  for (const [name, value] of Object.entries(env)) if (/key|token|secret|password/i.test(name) && typeof value === 'string' && value.length >= 8) keys.push(value);
  const fixed = [[tmpdir(), '<tmp>'], [homedir(), '<home>'], [KIT_DIR, '<kit>']];
  const text = value => {
    const places = [...fixed, ...extra].flatMap(([path, label]) => pathForms(path).map(form => [form, label])).sort((a, b) => b[0].length - a[0].length);
    let out = String(value);
    for (const [form, label] of places) out = out.split(form).join(label);
    out = redact(out, ...keys);
    for (const pattern of KEY_PATTERNS) out = out.replace(pattern, '[key hidden]');
    return out.replace(ASSIGNED, (all, head) => head + '[key hidden]');
  };
  const deep = value => typeof value === 'string' ? text(value) : Array.isArray(value) ? value.map(deep)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, deep(inner)])) : value;
  return deep;
}

// ---- one run ------------------------------------------------------------------
const sleep = ms => new Promise(done => setTimeout(done, ms));
const rm = path => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

// Git goes through core/git.mjs like every other Git call of the app: no hooks, no file watcher, no signing. The benchmark's
// own new repository is the one folder where Git may look for the repository itself (`discover`).
function git(cwd, ...args) {
  return gitSync(cwd, ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'core.autocrlf=false', ...args], { discover: true }).trim();
}

// A fresh Git repository holding only the task's project files.
export function makeRepo(task, dir) {
  mkdirSync(dir, { recursive: true });
  cpSync(task.projectDir, dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Task ' + task.name);
  return dir;
}

// ---- protecting the check ------------------------------------------------------------
// Which of the protected paths differ from the base commit in the worktree: changed, deleted, replaced or added under.
// Compared through a private index with every file added (ignored ones too), so neither the session's own index nor
// flags such as assume-unchanged can hide a change.
export function changedProtected(tree, base, paths, scratch) {
  mkdirSync(scratch, { recursive: true });
  // The worktree is the one the app recorded when it made it, so Git is told which repository it is (see core/git.mjs);
  // outside the app (tests) the folder is one the caller made.
  const env = { GIT_INDEX_FILE: join(scratch, 'index') };
  const run = (...args) => gitSync(tree, ['-c', 'core.quotepath=off', '-c', 'core.autocrlf=false', ...args], { env, discover: !placeOf(tree), maxBuffer: 256 * 1024 * 1024 });
  run('read-tree', base);
  run('add', '-A', '-f', '.');
  const names = run('diff', '--cached', '--name-only', '-z', '--no-renames', base).split('\0').filter(Boolean);
  return paths.filter(path => names.some(name => name === path || name.startsWith(path + '/') || path.startsWith(name + '/'))).sort();
}

// Puts every protected path back as the base commit has it. Nothing is followed through a link: a folder the agent
// replaced by a link is removed as a link, and the path is then restored from Git.
export function restoreProtected(tree, base, paths) {
  const checkout = target => gitSync(tree, ['-c', 'core.autocrlf=false', 'checkout', base, '--', target], { discover: !placeOf(tree) });
  for (const path of paths) {
    const parts = path.split('/');
    let target = path;
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      let stat = null;
      try { stat = lstatSync(join(tree, parent)); } catch { /* missing: Git recreates it */ }
      if (stat && !stat.isDirectory()) { target = parent; break; }
    }
    rm(join(tree, target));
    checkout(target);
  }
}

const lastError = items => [...items].reverse().find(item => item.type === 'error')?.text || '';

async function oneRun({ task, agent, probe, mode, repeat, workDir, limitSeconds, allowApprovals, ask, signal, abortAll, clean, startServer, stopWaitMs, places, hide }) {
  let startedAt = new Date();
  const record = {
    schema: 1, task: task.name, repeat, agent: { id: agent, label: probe?.label || agent, version: probe?.version || null, model: null },
    mode, startedAt: startedAt.toISOString(), endedAt: null, durationMs: null, timeLimitSeconds: limitSeconds, status: null,
    check: { status: 'not_run', exitCode: null, outputTail: '' }, protectedFilesChanged: [], stopFailed: false,
    filesChanged: null, linesAdded: null, linesRemoved: null, patchSha256: null,
    inputTokens: null, outputTokens: null, costUsd: null, approvalsRequested: 0, approvalsAnsweredByPerson: 0, waitedOnPersonMs: 0,
    error: null, platform: platform() + ' ' + release(), node: process.version, appVersion: VERSION
  };
  const finish = (status, error) => {
    record.status = status;
    if (error) record.error = String(error).slice(0, 4000);
    if (!record.endedAt) { const ended = new Date(); record.endedAt = ended.toISOString(); record.durationMs = ended - startedAt; }
    return record;
  };
  if (!probe || !probe.available) return finish('agent_unavailable', probe ? (probe.reason || 'Not available on this machine.') : 'This agent id is not known to AgentSutra.');

  const repo = makeRepo(task, join(workDir, 'repo'));
  const home = join(workDir, 'home');
  let app = null;
  try {
    app = await startServer({ port: 0, home, demo: true });
    clean.push(() => app?.close());
    places.push([workDir, '<work>']);
    const { hub } = app;
    const live = app.providers.get(agent);
    record.agent.label = live?.label || record.agent.label;
    record.agent.version = live?.version || record.agent.version;
    const project = await hub.addProject({ path: repo });
    hub.updateProject(project.id, { check: task.check });

    let session;
    // The clock starts when the prompt is sent, after the repository and the app are set up.
    startedAt = new Date();
    record.startedAt = startedAt.toISOString();
    try {
      [session] = await hub.createSessions({ projectId: project.id, agents: [{ provider: agent }], mode, isolate: true, prompt: task.prompt });
    } catch (error) {
      return finish('failed', 'The session could not be started: ' + error.message);
    }
    const id = session.id;
    const view = () => hub.session(id);
    const answered = new Set();
    let waited = 0, status = null;

    watch: for (;;) {
      await sleep(40);
      const { session: meta, items } = view();
      if (signal.aborted) { await hub.interrupt(id); status = 'interrupted'; break; }
      if (meta.status === 'idle' || meta.status === 'error') { status = meta.status === 'error' ? 'failed' : 'finished'; break; }
      if (meta.status === 'waiting') {
        const pending = items.filter(item => item.type === 'permission' && item.status === 'pending' && !answered.has(item.id));
        if (!allowApprovals) { await hub.interrupt(id); status = 'needs_approval'; break; }
        for (const item of pending) {
          answered.add(item.id);
          const before = Date.now();
          let decision = 'deny';
          try { decision = await ask(item, task) ? 'allow' : 'deny'; } catch (error) {
            // Ctrl+C at the prompt is not an answer. It stops this run and the whole benchmark.
            if (error?.code === INTERRUPTED) { waited += Date.now() - before; abortAll(); await hub.interrupt(id); status = 'interrupted'; break watch; }
            decision = 'deny';
          }
          waited += Date.now() - before;
          record.approvalsAnsweredByPerson++;
          try { hub.answer(id, item.id, { decision }); } catch { /* it was settled meanwhile */ }
        }
        continue;
      }
      if ((Date.now() - startedAt.getTime() - waited) / 1000 > limitSeconds) { await hub.interrupt(id); status = 'timed_out'; break; }
    }
    record.waitedOnPersonMs = waited;
    // After a stop the agent needs a moment to end its turn. Measure only once it has. If it has not within the
    // wait, the change would still be moving: the run says so and the check is not run.
    const busy = () => ['running', 'waiting'].includes(view().session.status);
    for (const until = Date.now() + stopWaitMs; busy() && Date.now() < until;) await sleep(40);
    if (busy()) record.stopFailed = true;

    const turnEnded = new Date();
    // The clock stops when the turn has ended, before the check runs.
    record.endedAt = turnEnded.toISOString();
    record.durationMs = turnEnded - startedAt;
    // What the agent changed, measured before the check runs so the check's own files do not count.
    const after = view();
    const meta = after.session;
    record.agent.model = meta.activeModel || meta.model || null;
    record.approvalsRequested = after.items.filter(item => item.type === 'permission').length;
    const usage = meta.usage || {};
    if (usage.turns) {
      if (usage.inputTokens || usage.outputTokens) { record.inputTokens = usage.inputTokens || 0; record.outputTokens = usage.outputTokens || 0; }
      if (usage.costUsd) record.costUsd = usage.costUsd;
    }
    const tree = meta.worktree;
    places.push([tree.path, '<work>']);
    try {
      const patch = await snapshotPatch(tree.path, tree.base);
      record.filesChanged = patch.files; record.linesAdded = patch.additions; record.linesRemoved = patch.deletions;
      record.patchSha256 = patch.bytes.length ? sha256(patch.bytes) : null;
    } catch (error) { record.error = 'Could not measure the change: ' + error.message; }

    if (status === 'failed') record.error = [record.error, meta.lastError, lastError(after.items)].filter(Boolean).sort((a, b) => b.length - a.length)[0] || 'The agent reported an error.';
    if (status === 'timed_out') record.error = 'The agent was still working after the time limit of ' + limitSeconds + ' seconds and was stopped.';
    if (status === 'needs_approval') record.error = 'The agent asked for approval and no one was there to answer. Pass --allow-approvals to answer at the terminal.';

    if (record.stopFailed) {
      record.error = [record.error, 'The agent had not stopped ' + Math.round(stopWaitMs / 1000) + ' seconds after it was told to, so the change was not checked and the check was not run.'].filter(Boolean).join(' ');
    } else if (status !== 'interrupted') {
      // The check that runs is always the original one: whatever the agent did to the files it is made of is undone first.
      try {
        record.protectedFilesChanged = changedProtected(tree.path, tree.base, task.protectedPaths, join(workDir, 'protect'));
        restoreProtected(tree.path, tree.base, task.protectedPaths);
        await runCheck({ hub, id, record, task, view, hide });
      } catch (error) {
        record.check = { status: 'error', exitCode: null, outputTail: 'The check files could not be compared with the starting commit and restored, so the check was not run: ' + (error.stderr?.toString().trim().split('\n')[0] || error.message) };
      }
    }
    return finish(status);
  } catch (error) {
    return finish('failed', error?.message || error);
  } finally {
    try { await app?.close(); } catch (error) { record.error ??= 'Closing the app failed: ' + error.message; }
    clean.length = 0;
    try { rm(workDir); } catch (error) { record.error ??= 'Could not remove ' + workDir + ': ' + error.message; }
  }
}

async function runCheck({ hub, id, record, task, view, hide }) {
  try {
    await hub.startCheck(id);
    const guard = Date.now() + (task.check.timeoutSeconds + 30) * 1000;
    while (view().session.check?.status === 'running' && Date.now() < guard) await sleep(40);
    const { check } = hub.checkOutput(id);
    if (!check || check.status === 'running') { await hub.stopCheck(id); record.check = { status: 'error', exitCode: null, outputTail: 'The check did not finish.' }; return; }
    record.check = { status: check.status, exitCode: check.exitCode, outputTail: hide(hub.checkOutput(id).output).slice(-3000) };   // hidden before it is cut, so no half a folder name is left
  } catch (error) {
    record.check = { status: 'error', exitCode: null, outputTail: 'The check could not be started: ' + error.message };
  }
}

// ---- the whole benchmark -------------------------------------------------------------
export async function defaultAsk(item, task, { input = process.stdin, output = process.stderr, terminal } = {}) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input, output, terminal });
  // Ctrl+C reaches the prompt as an event on the interface, not as a signal to the process. It is not "deny".
  const interrupted = new Promise((resolve, reject) => rl.once('SIGINT', () => reject(Object.assign(new Error('Interrupted at an approval prompt.'), { code: INTERRUPTED }))));
  const closed = new Promise(resolve => rl.once('close', () => resolve(false)));   // end of input: no answer, so deny
  interrupted.catch(() => {});
  try {
    output.write('\n[' + task.name + '] The agent asks: ' + (item.title || item.toolName || 'permission') + '\n');
    if (item.input) output.write(JSON.stringify(item.input).slice(0, 500) + '\n');
    const answer = await Promise.race([rl.question('Allow? [y/N] '), interrupted, closed]);
    return answer === false ? false : /^y/i.test(answer);
  } finally { rl.close(); }
}

export function parseArgs(argv) {
  const out = { agents: [], tasks: 'all', mode: 'auto-edit', out: '', repeat: 1, allowApprovals: false, timeLimit: null };
  const need = (i, flag) => { if (i + 1 >= argv.length) throw new Error(flag + ' needs a value.'); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--agents') out.agents = need(i++, flag).split(',').map(part => part.trim()).filter(Boolean);
    else if (flag === '--tasks') out.tasks = need(i++, flag);
    else if (flag === '--mode') out.mode = need(i++, flag);
    else if (flag === '--out') out.out = need(i++, flag);
    else if (flag === '--repeat') out.repeat = Number(need(i++, flag));
    else if (flag === '--time-limit') out.timeLimit = Number(need(i++, flag));
    else if (flag === '--allow-approvals') out.allowApprovals = true;
    else if (flag === '--help' || flag === '-h') out.help = true;
    else throw new Error('Unknown option ' + flag + '. Use --help.');
  }
  return out;
}

export const USAGE = `Usage: node bench/run.mjs --agents demo,claude --tasks all --mode auto-edit --out DIR [--repeat N]

  --agents ID,ID      agent ids as the app lists them (claude, codex, gemini, demo, ...)
  --tasks all|a,b     task folders under bench/tasks (default all)
  --mode MODE         ask, auto-edit, plan or full (default auto-edit)
  --out DIR           where the JSON records go. The folder must not exist or be empty, or be an earlier
                      output folder of this kit that holds no records; any other folder is refused
  --repeat N          run every task/agent pair N times (1 to 20, default 1)
  --time-limit SEC    lower every task's time limit to at most SEC seconds
  --allow-approvals   needed for ask mode; approval requests are put to you at the terminal
`;

// ---- the output folder ---------------------------------------------------------------
// Only a new or empty folder, or an earlier output folder of this kit that holds no records, may be written into:
// a folder with other content would have its run.json (and later report.md) overwritten.
export function checkOutFolder(dir) {
  let stat;
  try { stat = lstatSync(dir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const refuse = why => new Error(dir + ' ' + why + ' Use a new folder, an empty one, or an earlier output folder of this kit that holds no records.');
  if (!stat.isDirectory()) throw refuse('is not a folder.');
  const names = readdirSync(dir);
  if (!names.length) return;
  const regular = path => { try { return lstatSync(path).isFile(); } catch { return false; } };
  let info = null;
  if (regular(join(dir, 'run.json'))) { try { info = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')); } catch { /* not ours */ } }
  if (info?.kit !== KIT_MARKER || names.some(name => name !== 'run.json' && name !== 'runs')) throw refuse('already holds other files.');
  if (names.includes('runs')) {
    const runs = join(dir, 'runs');
    if (!lstatSync(runs).isDirectory() || readdirSync(runs).length) throw refuse('already holds records.');
  }
}

// ---- temporary folders left by a runner that was killed ---------------------------------------
export const TEMP_PREFIX = 'agentsutra-bench-';
const OWNER_FILE = 'owner.json';

// When a process started, in milliseconds. Known on Linux (for any process) and for this process; null elsewhere.
function startTimeMs(pid) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const boot = Number(/^btime (\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))[1]);
    if (Number.isFinite(ticks) && Number.isFinite(boot)) return Math.round((boot + ticks / 100) * 1000);   // 100 clock ticks a second
  } catch { /* no /proc here */ }
  return pid === process.pid ? Math.round(Date.now() - process.uptime() * 1000) : null;
}

export function writeOwner(root) {
  writeFileSync(join(root, OWNER_FILE), JSON.stringify({ pid: process.pid, startedAt: startTimeMs(process.pid) }) + '\n');
}

function ownerIsAlive(owner) {
  try { process.kill(owner.pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; }
  const now = startTimeMs(owner.pid);
  return !(now !== null && typeof owner.startedAt === 'number' && Math.abs(now - owner.startedAt) > 5000);   // the pid now belongs to another process
}

// Removes agentsutra-bench-* folders in the temp folder whose owner file names a process that is gone. A folder
// without a readable owner file is never touched, and nothing is followed through a link.
export function sweepStale({ tmp = tmpdir(), log = () => {}, remove = rm } = {}) {
  const removed = [];
  let names = [];
  try { names = readdirSync(tmp); } catch { return removed; }
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(tmp, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) continue;
      const file = lstatSync(join(path, OWNER_FILE));
      if (!file.isFile() || file.size > 1024) continue;
      const owner = JSON.parse(readFileSync(join(path, OWNER_FILE), 'utf8'));
      if (!Number.isInteger(owner?.pid) || owner.pid < 1 || owner.pid === process.pid) continue;
      if (ownerIsAlive(owner)) { log('kept ' + name + ': process ' + owner.pid + ', which made it, is still running'); continue; }
      // The owner file goes last. If something else cannot be removed yet (a program the killed runner started
      // may still be writing), the folder keeps the file that lets the next sweep find it again.
      for (const entry of readdirSync(path)) if (entry !== OWNER_FILE) remove(join(path, entry));
      remove(path);
      removed.push(name);
      log('removed ' + name + ', left behind by a benchmark that was killed');
    } catch (error) {
      // No owner file, or one that cannot be read: the folder is left alone. Say so, or it stays without a word.
      if (error?.code !== 'ENOENT') log('kept ' + name + ': ' + (error?.code || error?.message || 'it could not be read'));
    }
  }
  return removed;
}

export async function runBenchmark(options, hooks = {}) {
  const { agents, mode, out, repeat = 1, allowApprovals = false, timeLimit = null } = options;
  const tasks = options.taskList || loadTasks();
  const stopper = new AbortController();   // pressed from inside: Ctrl+C at an approval prompt
  const signal = hooks.signal ? AbortSignal.any([hooks.signal, stopper.signal]) : stopper.signal;
  const stopWaitMs = hooks.stopWaitMs ?? STOP_WAIT_MS;
  const log = hooks.log || (() => {});
  const ask = hooks.ask || defaultAsk;
  const startServer = hooks.startServer || (await import('../core/server.mjs')).startServer;
  if (!agents?.length) throw new Error('Name at least one agent with --agents.');
  if (!MODES.includes(mode)) throw new Error('Unknown mode "' + mode + '". Use one of: ' + MODES.join(', ') + '.');
  if (mode === 'ask' && !allowApprovals) throw new Error('Ask mode makes the agent stop for approval, and a benchmark run has no one to answer. Use --mode auto-edit, or pass --allow-approvals to answer at the terminal (the record then says a person answered).');
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('--repeat must be a whole number from 1 to 20.');
  if (timeLimit !== null && (!Number.isFinite(timeLimit) || timeLimit < 1)) throw new Error('--time-limit must be a number of seconds, 1 or more.');
  if (!out) throw new Error('Give a folder for the records with --out.');
  const chosen = options.tasks === 'all' || !options.tasks ? tasks : String(options.tasks).split(',').map(name => {
    const found = tasks.find(task => task.name === name.trim());
    if (!found) throw new Error('No task named "' + name + '". Tasks: ' + tasks.map(task => task.name).join(', ') + '.');
    return found;
  });
  const dir = resolve(out), runsDir = join(dir, 'runs');
  checkOutFolder(dir);
  mkdirSync(runsDir, { recursive: true });
  delete process.env.NODE_TEST_CONTEXT;   // a check that starts `node --test` must not think it is inside another test run

  sweepStale({ log });
  const root = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  writeOwner(root);
  const clean = hooks.closers || [];
  const backstop = () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* the finally block below tries again */ } };
  process.on('exit', backstop);
  const places = [[root, '<work>']];
  await openKeys(defaultHome());
  const redactor = makeRedactor(undefined, undefined, places);
  const info = { kit: KIT_MARKER, schema: 1, startedAt: new Date().toISOString(), endedAt: null, appVersion: VERSION, platform: platform() + ' ' + release(), node: process.version,
    agents, tasks: chosen.map(task => task.name), mode, repeat, allowApprovals, timeLimit, complete: false };
  const saveInfo = () => writeFileSync(join(dir, 'run.json'), JSON.stringify(redactor(info), null, 2) + '\n');
  saveInfo();
  const records = [];
  try {
    // One look at what is installed, so an agent that is missing is recorded for every task instead of being skipped.
    const probeApp = await startServer({ port: 0, home: join(root, 'probe'), demo: true });
    clean.push(() => probeApp.close());
    const probes = new Map();
    try { for (const id of agents) probes.set(id, probeApp.providers.get(id) || null); } finally { await probeApp.close(); clean.length = 0; }
    let n = 0;
    for (let round = 1; round <= repeat && !signal.aborted; round++) {
      for (const task of chosen) {
        for (const agent of agents) {
          if (signal.aborted) break;
          n++;
          const limit = Math.min(task.timeLimitSeconds, timeLimit ?? Infinity);
          log('run ' + n + ': ' + task.name + ' / ' + agent + (repeat > 1 ? ' (#' + round + ')' : ''));
          const record = redactor(await oneRun({ task, agent, probe: probes.get(agent), mode, repeat: round, workDir: join(root, 'run-' + n), limitSeconds: limit,
            allowApprovals, ask, signal, abortAll: () => stopper.abort(), clean, startServer, stopWaitMs, places, hide: redactor }));
          const file = join(runsDir, task.name + '__' + agent.replace(/[^A-Za-z0-9._-]/g, '_') + '__' + round + '.json');
          writeFileSync(file + '.tmp', JSON.stringify(record, null, 2) + '\n');
          renameSync(file + '.tmp', file);
          records.push(record);
          log('  ' + record.status + (record.check.status !== 'not_run' ? ', check ' + record.check.status : ''));
        }
      }
    }
    info.complete = !signal.aborted;
    return { dir, records, complete: info.complete };
  } finally {
    info.endedAt = new Date().toISOString();
    try { saveInfo(); } catch { /* the output folder is gone */ }
    for (const step of clean.splice(0)) { try { await step(); } catch { /* already closed */ } }
    try { rm(root); } finally { process.off('exit', backstop); }
  }
}

// The second Ctrl+C: close the app first, so commands an agent started in their own process group go with it,
// but give up after the deadline. Then exit.
export async function quitNow(closers, { deadlineMs = 2000, exit = code => process.exit(code) } = {}) {
  let timer;
  const closing = Promise.allSettled([...closers].map(async close => close()));
  await Promise.race([closing, new Promise(done => { timer = setTimeout(done, deadlineMs); })]);
  clearTimeout(timer);
  exit(130);   // the exit handler removes the temporary folders
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(2); }
  if (options.help) { console.log(USAGE); return; }
  const controller = new AbortController();
  const closers = [];
  let presses = 0;
  const stop = () => {
    if (++presses > 2) process.exit(130);
    if (presses === 2) { console.error('\nQuitting: closing the app first (2 seconds at most).'); quitNow(closers); return; }
    console.error('\nStopping: the current run is recorded as interrupted, then everything is cleaned up. Press Ctrl+C again to quit at once.');
    controller.abort();
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, stop);
  try {
    const result = await runBenchmark(options, { signal: controller.signal, closers, log: line => console.error(line) });
    console.error((result.complete ? 'Done. ' : 'Stopped early. ') + result.records.length + ' runs recorded in ' + result.dir + '. Make the report with: node bench/report.mjs ' + options.out);
    process.exitCode = result.complete ? 0 : 130;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
