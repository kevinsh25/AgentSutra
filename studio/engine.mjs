import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join, resolve, relative, isAbsolute } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { configure, environment } from './providers.mjs';
import { addTree, git, revision, seedDemo, snapshot } from './git.mjs';

const active = ['queued', 'starting', 'running', 'checking'];
const maxLog = 48000;
const demoTask = 'Keep the checkout total at zero when a discount exceeds the item price.';
const jobId = /^[a-f0-9]{12}$/;
const newId = () => randomUUID().replaceAll('-', '').slice(0, 12);

function put(file, value) {
  const stage = file + '.' + randomUUID();
  writeFileSync(stage, JSON.stringify(value), { mode: 0o600 });
  renameSync(stage, file);
}
function read(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw Error('Cannot read local Studio data. Check ' + basename(file));
  }
}
function validateText(text, length) {
  if (typeof text !== 'string' || text.includes('\0') || text.length > length) throw Error('Invalid text or length.');
  return text.trim();
}
function redact(text, spec) {
  let clean = stripVTControlCharacters(text).replace(/\r/g, '');
  for (const key of spec.envVars) {
    const value = process.env[key];
    if (value && value.length >= 6) clean = clean.split(value).join('[redacted]');
  }
  return clean.replace(/(Bearer\s+|(?:api[_-]?key|token|password)\s*[=:]\s*)[^\s]+/gi, '$1[redacted]');
}

function invoke(profile, path, input, timeout, slot, append) {
  const inArgs = profile.args.includes('{prompt}');
  const args = profile.args.map(x => x === '{prompt}' ? input : x);
  return new Promise((done, fail) => {
    const child = spawn(profile.path, args, { cwd: path, env: environment(profile), windowsHide: true,
      shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let stopped, hardStop, launchError;
    const kill = signal => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch { /* May have exited before delivery. */ }
    };
    slot.stop = reason => {
      if (stopped) return;
      stopped = reason;
      kill('SIGTERM');
      hardStop = setTimeout(() => {
        kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }, 1500);
    };
    const time = setTimeout(() => slot.stop('Timed out'), timeout * 1000);
    child.stdin.on('error', () => {});
    child.stdin.end(inArgs ? '' : input);
    child.once('error', () => { launchError = true; });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => append(chunk, profile));
    }
    child.once('close', code => {
      clearTimeout(time);
      clearTimeout(hardStop);
      slot.stop = undefined;
      if (stopped || launchError) fail(Error(stopped || 'Could not launch executable.'));
      else done(code ?? 1);
    });
  });
}

export class Studio {
  constructor({ project, config, demo = false, parallel = 2, timeout = 900, home = join(homedir(), '.agentsutra') } = {}) {
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > 6) throw Error('Choose 1 to 6 parallel jobs.');
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 7200) throw Error('Timeout must be 1 to 7200 seconds.');
    this.demo = demo;
    this.parallel = parallel;
    this.timeout = timeout;
    this.slots = new Map();
    this.queue = [];
    this.jobs = new Map();
    this.stopping = false;
    const profiles = configure({ demo, config });
    this.agents = profiles.agents;
    this.check = profiles.check;
    if (demo) {
      this.scratch = mkdtempSync(join(tmpdir(), 'agentsutra-demo-'));
      project = join(this.scratch, 'storefront');
      home = join(this.scratch, 'local');
      mkdirSync(project);
      seedDemo(project);
    }
    try {
      this.root = git(resolve(project), ['rev-parse', '--show-toplevel']).trim();
      revision(this.root);
    } catch { throw Error('Studio needs a Git project with a commit. Try studio --demo.'); }
    const key = createHash('sha256').update(this.root).digest('hex').slice(0, 16);
    this.state = resolve(home, key);
    const rel = relative(this.root, this.state);
    if (!isAbsolute(rel) && !rel.startsWith('..')) throw Error('Choose a state directory outside the repository.');
    for (const dir of ['runs', 'trees']) mkdirSync(join(this.state, dir), { recursive: true, mode: 0o700 });
    this.notesFile = join(this.state, 'notes.json');
    this.notes = read(this.notesFile, '');
    this.picksFile = join(this.state, 'choices.json');
    this.choices = read(this.picksFile, {});
    const history = readdirSync(join(this.state, 'runs')).filter(f => /^[a-f0-9]{12}\.json$/.test(f));
    for (const file of history) {
      const job = read(join(this.state, 'runs', file));
      if (!jobId.test(job?.id) || file !== job.id + '.json') continue;
      if (active.includes(job.status)) {
        job.status = 'interrupted';
        job.error = 'Previous session ended before this run was saved. Inspect the worktree.';
      }
      this.jobs.set(job.id, job);
    }
  }

  persist(job) { put(join(this.state, 'runs', job.id + '.json'), job); }
  path(id) {
    if (!jobId.test(id)) throw Error('Invalid run ID.');
    return join(this.state, 'trees', id);
  }
  detail(id) {
    const job = this.jobs.get(id);
    if (!job) throw Error('Unknown run.');
    return { ...job, worktree: this.path(id) };
  }
  list() {
    return {
      project: basename(this.root), demo: this.demo, parallel: this.parallel, timeout: this.timeout,
      notes: this.notes, check: this.check && [this.check.path, ...this.check.args].join(' '),
      agents: this.agents.map(({ id, name, available }) => ({ id, name, available })),
      jobs: [...this.jobs.values()].sort((a, b) => b.created - a.created).map(job => {
        const { log, patch, changes = [], context, ...meta } = job;
        return { ...meta, chosen: this.choices[job.group] === job.id, files: changes.length, added: changes.reduce((a, f) => a + f.added, 0),
          removed: changes.reduce((a, f) => a + f.removed, 0) };
      })
    };
  }
  choose(id, selected) {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'ready' || !job.patch || typeof selected !== 'boolean') throw Error('Select a finished, successful patch.');
    const choices = { ...this.choices };
    if (selected) choices[job.group] = id;
    else if (choices[job.group] === id) delete choices[job.group];
    put(this.picksFile, choices);
    this.choices = choices;
  }
  remember(text) {
    const value = validateText(text, 4000);
    put(this.notesFile, value);
    this.notes = value;
  }
  start({ prompt, agents, parent } = {}) {
    if (this.stopping) throw Error('Studio is closing.');
    if (this.demo) prompt = demoTask;
    prompt = validateText(prompt, 8000);
    if (!prompt || !Array.isArray(agents) || agents.length < 1 || agents.length > 6 ||
        new Set(agents).size !== agents.length || this.queue.length + agents.length > 20) {
      throw Error('Enter a task and choose 1–6 distinct agents. The queue accepts up to 20 jobs.');
    }
    const selected = agents.map(id => this.agents.find(p => p.id === id && p.available));
    if (selected.some(p => !p)) throw Error('Agent unavailable. Check installation and restart Studio.');
    const prior = parent ? this.detail(parent) : null;
    if (prior && (this.demo || !['ready', 'check failed'].includes(prior.status) || !prior.patch)) {
      throw Error('Choose a finished run with a patch to continue.');
    }
    const base = prior ? prior.base : revision(this.root);
    const group = newId();
    const jobs = selected.map(agent => ({
      id: newId(), group, parent: prior?.id, base, agent: agent.id, name: agent.name, status: 'queued', prompt,
      context: this.notes, created: Date.now(), log: '', changes: [], patch: '', check: this.check ? 'pending' : 'none'
    }));
    for (const job of jobs) {
      this.persist(job);
      this.jobs.set(job.id, job);
      this.queue.push(job);
    }
    this.pump();
    return jobs.map(j => j.id);
  }
  cancel(id) {
    const job = this.jobs.get(id);
    if (!job || !active.includes(job.status)) throw Error('Run is no longer active.');
    const slot = this.slots.get(id);
    if (slot) {
      slot.cancelled = true;
      slot.stop?.('Cancelled');
    } else {
      this.queue = this.queue.filter(j => j.id !== id);
      job.status = 'cancelled';
      job.ended = Date.now();
      this.persist(job);
    }
  }
  pump() {
    while (!this.stopping && this.slots.size < this.parallel && this.queue.length) {
      const job = this.queue.shift();
      const slot = {};
      this.slots.set(job.id, slot);
      slot.promise = this.run(job, slot).finally(() => {
        this.slots.delete(job.id);
        this.pump();
      });
    }
  }
  async run(job, slot) {
    const path = this.path(job.id);
    const profile = this.agents.find(p => p.id === job.agent);
    const append = (s, p) => {
      job.log = redact((job.log + s).slice(-maxLog), p);
    };
    try {
      job.status = 'starting';
      job.started = Date.now();
      addTree(this.root, path, job.base);
      if (job.parent) {
        const inherited = join(this.state, job.id + '.patch');
        writeFileSync(inherited, this.jobs.get(job.parent).patch, { mode: 0o600, flag: 'wx' });
        try { git(path, ['apply', '--whitespace=nowarn', inherited]); }
        finally { rmSync(inherited, { force: true }); }
      }
      const task = [
        'Work only in the current detached worktree. Leave edits uncommitted. Do not push, publish or change any other checkout.',
        job.context && 'Project notes:\n' + job.context,
        job.parent && 'A previous candidate patch is already applied. Review and preserve useful changes.',
        'Task:\n' + job.prompt
      ].filter(Boolean).join('\n\n');
      job.status = 'running';
      job.exit = await invoke(profile, path, task, this.timeout, slot, append);
      if (slot.cancelled) throw Error('Cancelled');
      if (job.exit === 0 && this.check) {
        job.status = 'checking';
        job.check = 'running';
        append('\n\n--- Project check ---\n', this.check);
        const check = await invoke(this.check, path, '', this.timeout, slot, append);
        job.check = check === 0 ? 'passed' : 'failed';
      }
      if (slot.cancelled) throw Error('Cancelled');
      Object.assign(job, snapshot(path, job.base, this.state));
      job.status = job.exit !== 0 ? 'failed' : job.check === 'failed' ? 'check failed' : 'ready';
      if (job.exit !== 0) job.error = 'Agent exited with code ' + job.exit + '. See the log.';
    } catch (err) {
      job.status = slot.cancelled ? 'cancelled' : 'failed';
      job.error = err.status != null ? 'Git operation failed. Inspect the worktree and free space.' : err.message;
    } finally {
      if (['pending', 'running'].includes(job.check)) job.check = 'incomplete';
      job.ended = Date.now();
      try { this.persist(job); } catch { job.error = 'Could not save the run. Inspect the worktree.'; }
    }
  }
  async close() {
    this.stopping = true;
    for (const job of this.jobs.values()) if (active.includes(job.status)) this.cancel(job.id);
    await Promise.all([...this.slots.values()].map(s => s.promise));
    if (this.demo) rmSync(this.scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
