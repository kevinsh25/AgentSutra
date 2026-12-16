#!/usr/bin/env node
// Runs benchmark tasks against agents through AgentSutra's own core and writes one JSON record per run.
//
//   node bench/run.mjs --agents demo,claude --tasks all --mode auto-edit --out DIR [--repeat N]
//
// See docs/benchmarks.md. Nothing here retries a run, hides a failure or skips an agent without a record.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseCheck } from '../core/checks.mjs';
import { snapshotPatch, sha256 } from '../core/patch.mjs';
import { createSecrets, redact } from '../core/secrets.mjs';
import { MODES } from '../core/hub.mjs';
import { VERSION } from '../core/util.mjs';

export const TASKS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'tasks');
export const STATUSES = ['finished', 'failed', 'timed_out', 'needs_approval', 'agent_unavailable', 'interrupted'];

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

// Saved keys, the values of environment variables whose names say they hold a secret, and anything shaped like a key.
export function makeRedactor(home = process.env.AGENTSUTRA_HOME || join(homedir(), '.agentsutra'), env = process.env) {
  const keys = [...createSecrets(home).all()];
  for (const [name, value] of Object.entries(env)) if (/key|token|secret|password/i.test(name) && typeof value === 'string' && value.length >= 8) keys.push(value);
  const text = value => {
    let out = redact(value, ...keys);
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

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

const lastError = items => [...items].reverse().find(item => item.type === 'error')?.text || '';

async function oneRun({ task, agent, probe, mode, repeat, workDir, limitSeconds, allowApprovals, ask, signal, clean, startServer }) {
  let startedAt = new Date();
  const record = {
    schema: 1, task: task.name, repeat, agent: { id: agent, label: probe?.label || agent, version: probe?.version || null, model: null },
    mode, startedAt: startedAt.toISOString(), endedAt: null, durationMs: null, timeLimitSeconds: limitSeconds, status: null,
    check: { status: 'not_run', exitCode: null, outputTail: '' },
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

    for (;;) {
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
          try { decision = await ask(item, task) ? 'allow' : 'deny'; } catch { decision = 'deny'; }
          waited += Date.now() - before;
          record.approvalsAnsweredByPerson++;
          try { hub.answer(id, item.id, { decision }); } catch { /* it was settled meanwhile */ }
        }
        continue;
      }
      if ((Date.now() - startedAt.getTime() - waited) / 1000 > limitSeconds) { await hub.interrupt(id); status = 'timed_out'; break; }
    }
    record.waitedOnPersonMs = waited;
    // After a stop the agent needs a moment to end its turn. Measure only once it has, or after 20 seconds.
    for (let i = 0; i < 500 && ['running', 'waiting'].includes(view().session.status); i++) await sleep(40);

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
    try {
      const patch = await snapshotPatch(tree.path, tree.base);
      record.filesChanged = patch.files; record.linesAdded = patch.additions; record.linesRemoved = patch.deletions;
      record.patchSha256 = patch.bytes.length ? sha256(patch.bytes) : null;
    } catch (error) { record.error = 'Could not measure the change: ' + error.message; }

    if (status === 'failed') record.error = [record.error, meta.lastError, lastError(after.items)].filter(Boolean).sort((a, b) => b.length - a.length)[0] || 'The agent reported an error.';
    if (status === 'timed_out') record.error = 'The agent was still working after the time limit of ' + limitSeconds + ' seconds and was stopped.';
    if (status === 'needs_approval') record.error = 'The agent asked for approval and no one was there to answer. Pass --allow-approvals to answer at the terminal.';

    if (status !== 'interrupted') await runCheck({ hub, id, record, task, view });
    return finish(status);
  } catch (error) {
    return finish('failed', error?.stack || error);
  } finally {
    try { await app?.close(); } catch (error) { record.error ??= 'Closing the app failed: ' + error.message; }
    clean.length = 0;
    try { rm(workDir); } catch (error) { record.error ??= 'Could not remove ' + workDir + ': ' + error.message; }
  }
}

async function runCheck({ hub, id, record, task, view }) {
  try {
    await hub.startCheck(id);
    const guard = Date.now() + (task.check.timeoutSeconds + 30) * 1000;
    while (view().session.check?.status === 'running' && Date.now() < guard) await sleep(40);
    const { check } = hub.checkOutput(id);
    if (!check || check.status === 'running') { await hub.stopCheck(id); record.check = { status: 'error', exitCode: null, outputTail: 'The check did not finish.' }; return; }
    record.check = { status: check.status, exitCode: check.exitCode, outputTail: hub.checkOutput(id).output.slice(-3000) };
  } catch (error) {
    record.check = { status: 'error', exitCode: null, outputTail: 'The check could not be started: ' + error.message };
  }
}

// ---- the whole benchmark -------------------------------------------------------------
async function defaultAsk(item, task) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write('\n[' + task.name + '] The agent asks: ' + (item.title || item.toolName || 'permission') + '\n');
    if (item.input) process.stderr.write(JSON.stringify(item.input).slice(0, 500) + '\n');
    return /^y/i.test(await rl.question('Allow? [y/N] '));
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
  --out DIR           where the JSON records go; must be new or empty
  --repeat N          run every task/agent pair N times (1 to 20, default 1)
  --time-limit SEC    lower every task's time limit to at most SEC seconds
  --allow-approvals   needed for ask mode; approval requests are put to you at the terminal
`;

export async function runBenchmark(options, hooks = {}) {
  const { agents, mode, out, repeat = 1, allowApprovals = false, timeLimit = null } = options;
  const tasks = options.taskList || loadTasks();
  const signal = hooks.signal || new AbortController().signal;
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
  if (existsSync(runsDir) && readdirSync(runsDir).length) throw new Error(dir + ' already holds records. Use a new folder so runs are not mixed.');
  mkdirSync(runsDir, { recursive: true });
  delete process.env.NODE_TEST_CONTEXT;   // a check that starts `node --test` must not think it is inside another test run

  const root = mkdtempSync(join(tmpdir(), 'agentsutra-bench-'));
  const clean = [];
  const backstop = () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* the finally block below tries again */ } };
  process.on('exit', backstop);
  const redactor = makeRedactor();
  const info = { schema: 1, startedAt: new Date().toISOString(), endedAt: null, appVersion: VERSION, platform: platform() + ' ' + release(), node: process.version,
    agents, tasks: chosen.map(task => task.name), mode, repeat, allowApprovals, timeLimit, complete: false };
  const saveInfo = () => writeFileSync(join(dir, 'run.json'), JSON.stringify(info, null, 2) + '\n');
  saveInfo();
  const records = [];
  try {
    // One look at what is installed, so an agent that is missing is recorded for every task instead of being skipped.
    const probeApp = await startServer({ port: 0, home: join(root, 'probe'), demo: true });
    const probes = new Map();
    try { for (const id of agents) probes.set(id, probeApp.providers.get(id) || null); } finally { await probeApp.close(); }
    let n = 0;
    for (let round = 1; round <= repeat && !signal.aborted; round++) {
      for (const task of chosen) {
        for (const agent of agents) {
          if (signal.aborted) break;
          n++;
          const limit = Math.min(task.timeLimitSeconds, timeLimit ?? Infinity);
          log('run ' + n + ': ' + task.name + ' / ' + agent + (repeat > 1 ? ' (#' + round + ')' : ''));
          const record = redactor(await oneRun({ task, agent, probe: probes.get(agent), mode, repeat: round, workDir: join(root, 'run-' + n), limitSeconds: limit,
            allowApprovals, ask, signal, clean, startServer }));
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

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(2); }
  if (options.help) { console.log(USAGE); return; }
  const controller = new AbortController();
  let presses = 0;
  const stop = () => {
    if (++presses > 1) process.exit(130);   // the exit handler removes the temporary folders
    console.error('\nStopping: the current run is recorded as interrupted, then everything is cleaned up. Press Ctrl+C again to quit at once.');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const result = await runBenchmark(options, { signal: controller.signal, log: line => console.error(line) });
    console.error((result.complete ? 'Done. ' : 'Stopped early. ') + result.records.length + ' runs recorded in ' + result.dir + '. Make the report with: node bench/report.mjs ' + options.out);
    process.exitCode = controller.signal.aborted ? 130 : 0;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
