import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSecrets } from '../core/secrets.mjs';
import { REPORT_MARKER, buildReport } from '../bench/report.mjs';
import { INTERRUPTED, KIT_MARKER, checkOutFolder, defaultAsk, loadTasks, makeRedactor, parseArgs, quitNow, runBenchmark, sweepStale } from '../bench/run.mjs';
import { git, tempDir } from './helpers.mjs';
import { PassThrough } from 'node:stream';

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { startServer: realStartServer } = await import('../core/server.mjs');

const tasks = loadTasks();
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;   // a check that starts `node --test` must not think it is inside this test run

const runCheck = (task, cwd) => spawnSync(task.check.command, task.check.args, { cwd, env, encoding: 'utf8' });
const benchDirs = () => readdirSync(tmpdir()).filter(name => name.startsWith('agentsutra-bench-'));

test('there are fixtures of the kinds the plan asks for', () => {
  assert.deepEqual(tasks.map(task => task.name), ['add-feature', 'docs-only', 'misleading-hint', 'off-by-one', 'refactor', 'two-file-bug']);
  for (const task of tasks) {
    assert.equal(task.check.command, 'node', task.name);
    assert.ok(task.acceptance.length >= 2, task.name);
    assert.ok(existsSync(task.solution), task.name + ' has a reference solution');
    assert.ok(!/\bfail(s|ed|ing)?\b/i.test(task.prompt), task.name + ': the offline demo agent errors on prompts with the word "fail"');
  }
});

for (const task of tasks) {
  test('the check for ' + task.name + ' fails on the untouched fixture and passes with the reference solution', t => {
    const dir = tempDir(t, 'sutra-bench-fixture-');
    cpSync(task.projectDir, dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'core.autocrlf', 'false');   // Git for Windows rewrites line endings by default
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'fixture');

    const before = runCheck(task, dir);
    if (task.check.args.includes('--test')) assert.match(before.stdout, /^not ok /m, 'benchmark reports need TAP on every Node version');
    assert.notEqual(before.status, 0, 'the check must fail before any change:\n' + before.stdout + before.stderr);

    const patch = readFileSync(task.solution);
    assert.ok(!patch.includes('\r'), 'the patch uses LF line endings');
    git(dir, 'apply', '--whitespace=nowarn', task.solution);
    const after = runCheck(task, dir);
    assert.equal(after.status, 0, 'the check must pass with the solution:\n' + after.stdout + after.stderr);

    // The solution touches only what the task allows: never the tests, and for the docs task only the README.
    const changed = git(dir, 'diff', '--name-only').split('\n');
    assert.ok(changed.every(file => !task.protectedPaths.some(path => file === path || file.startsWith(path + '/'))), task.name + ': the solution leaves the protected files alone: ' + changed);
    if (task.name === 'docs-only') assert.deepEqual(changed, ['README.md']);
  });
}

test('every task declares the files its check is made of', () => {
  const expected = { 'add-feature': ['test'], 'docs-only': ['check.mjs', 'src/config.mjs'], 'misleading-hint': ['test'], 'off-by-one': ['test'], refactor: ['check.mjs', 'test'], 'two-file-bug': ['test'] };
  for (const task of tasks) {
    assert.deepEqual(task.protectedPaths, expected[task.name], task.name);
    const files = readdirSync(task.projectDir, { recursive: true }).map(name => name.replaceAll('\\', '/'));
    for (const name of files.filter(name => /^test\/|^check\.mjs$/.test(name))) assert.ok(task.protectedPaths.some(path => name === path || name.startsWith(path + '/')), task.name + ': ' + name + ' is protected');
  }
});

test('the options are checked before anything runs', async t => {
  assert.deepEqual(parseArgs(['--agents', 'demo,claude', '--tasks', 'all', '--mode', 'plan', '--out', 'x', '--repeat', '3']),
    { agents: ['demo', 'claude'], tasks: 'all', mode: 'plan', out: 'x', repeat: 3, allowApprovals: false, timeLimit: null });
  assert.throws(() => parseArgs(['--bogus']), /Unknown option/);
  const out = join(tempDir(t), 'out');
  await assert.rejects(runBenchmark({ agents: ['demo'], tasks: 'all', mode: 'ask', out }), /--allow-approvals/);
  await assert.rejects(runBenchmark({ agents: ['demo'], tasks: 'all', mode: 'turbo', out }), /Unknown mode/);
  await assert.rejects(runBenchmark({ agents: ['demo'], tasks: 'nope', mode: 'plan', out }), /No task named/);
  await assert.rejects(runBenchmark({ agents: ['demo'], tasks: 'all', mode: 'plan', out, repeat: 0 }), /--repeat/);
  assert.ok(!existsSync(out), 'nothing is created for a refused run');
});

test('the runner records demo runs and unknown agents, and leaves no temporary folders behind', { timeout: 120000 }, async t => {
  const before = new Set(benchDirs());
  const out = join(tempDir(t), 'out');
  const logged = [];
  const result = await runBenchmark({ agents: ['demo', 'no-such-agent'], tasks: 'off-by-one', mode: 'auto-edit', out }, { log: line => logged.push(line) });
  assert.equal(result.complete, true);
  assert.deepEqual(benchDirs().filter(name => !before.has(name)), [], 'temporary folders are removed');

  const files = readdirSync(join(out, 'runs')).sort();
  assert.deepEqual(files, ['off-by-one__demo__1.json', 'off-by-one__no-such-agent__1.json']);
  const [demo, missing] = files.map(name => JSON.parse(readFileSync(join(out, 'runs', name), 'utf8')));

  assert.equal(demo.task, 'off-by-one');
  assert.deepEqual({ ...demo.agent, version: undefined }, { id: 'demo', label: 'Demo agent', version: undefined, model: null });
  assert.equal(demo.agent.version, 'offline');
  assert.equal(demo.mode, 'auto-edit');
  assert.equal(demo.status, 'finished');
  assert.equal(demo.check.status, 'failed', 'the demo agent does not fix anything');
  assert.equal(demo.check.exitCode, 1);
  assert.match(demo.check.outputTail, /not ok/);
  assert.equal(demo.filesChanged, 1);
  assert.ok(demo.linesAdded > 0 && demo.linesRemoved === 0);
  assert.match(demo.patchSha256, /^[0-9a-f]{64}$/);
  assert.equal(demo.inputTokens, null);
  assert.equal(demo.costUsd, null, 'cost the agent did not report is unknown, not zero');
  assert.equal(demo.approvalsRequested, 0);
  assert.equal(demo.approvalsAnsweredByPerson, 0);
  assert.equal(demo.error, null);
  assert.ok(demo.durationMs > 0 && Date.parse(demo.endedAt) >= Date.parse(demo.startedAt));
  assert.equal(demo.timeLimitSeconds, 600);
  for (const key of ['platform', 'node', 'appVersion']) assert.ok(demo[key], key);

  assert.equal(missing.status, 'agent_unavailable');
  assert.equal(missing.agent.id, 'no-such-agent');
  assert.equal(missing.check.status, 'not_run');
  assert.match(missing.error, /not known/);

  assert.ok(logged.length >= 2);
  assert.equal(JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')).complete, true);
  await assert.rejects(runBenchmark({ agents: ['demo'], tasks: 'off-by-one', mode: 'auto-edit', out }), /already holds records/);
});

test('ask mode needs --allow-approvals, and then records that a person answered', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  const asked = [];
  const result = await runBenchmark({ agents: ['demo'], tasks: 'off-by-one', mode: 'ask', out, allowApprovals: true }, { ask: async item => { asked.push(item.title); return true; } });
  const [record] = result.records;
  assert.equal(asked.length, 1);
  assert.equal(record.status, 'finished');
  assert.equal(record.approvalsRequested, 1);
  assert.equal(record.approvalsAnsweredByPerson, 1);
  assert.equal(record.mode, 'ask');
  assert.equal(record.filesChanged, 1, 'the edit went ahead after the person allowed it');
});

test('a run that passes the time limit is stopped and recorded as timed out', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  const slow = { ...tasks.find(task => task.name === 'off-by-one'), prompt: 'Take it slow while you look at this.' };
  const result = await runBenchmark({ agents: ['demo'], taskList: [slow], tasks: 'all', mode: 'auto-edit', out, timeLimit: 1 });
  const [record] = result.records;
  assert.equal(record.status, 'timed_out');
  assert.equal(record.timeLimitSeconds, 1);
  assert.match(record.error, /time limit of 1 second/);
  assert.equal(record.check.status, 'failed', 'the check still ran on what was left');
  assert.ok(record.durationMs >= 1000);
});

test('an interrupted benchmark keeps what finished and records the run it stopped', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  const controller = new AbortController();
  const slow = { ...tasks.find(task => task.name === 'off-by-one'), prompt: 'Take it slow while you look at this.' };
  const log = line => { if (line.startsWith('run 1:')) setTimeout(() => controller.abort(), 1500); };
  const result = await runBenchmark({ agents: ['demo'], taskList: [slow, { ...slow, name: 'second' }], tasks: 'all', mode: 'auto-edit', out, repeat: 1 }, { signal: controller.signal, log });
  assert.equal(result.complete, false);
  assert.ok(result.records.length >= 1);
  assert.ok(result.records.some(record => record.status === 'interrupted'));
  assert.equal(readdirSync(join(out, 'runs')).length, result.records.length, 'every run is on disk');
});

test('saved keys and key-shaped text are removed from records', t => {
  const home = tempDir(t);
  createSecrets(home).set('anthropic', 'zz-my-saved-key-0123456789');
  const hide = makeRedactor(home, { SOME_API_KEY: 'envvalue-abcdef123456', PATH: 'x' });
  const clean = hide({
    error: 'bad key zz-my-saved-key-0123456789 and sk-ant-abcdefghijklmnopqrstuv and envvalue-abcdef123456',
    nested: { list: ['Authorization: Bearer abcdefghijklmnopqrstuvwx', 'api_key = "hunter2hunter2"', 'ghp_' + 'a'.repeat(36)] },
    keep: 'tests passed', number: 3
  });
  const text = JSON.stringify(clean);
  for (const secret of ['zz-my-saved-key', 'sk-ant-abcdef', 'envvalue-abcdef', 'abcdefghijklmnopqrstuvwx', 'hunter2hunter2', 'ghp_aaaa']) assert.ok(!text.includes(secret), secret);
  assert.match(text, /\[key hidden\]/);
  assert.equal(clean.keep, 'tests passed');
  assert.equal(clean.number, 3);
});

function record(overrides) {
  const base = {
    schema: 1, task: 'off-by-one', repeat: 1, agent: { id: 'alpha', label: 'Alpha CLI', version: '1.2.3', model: 'alpha-large' }, mode: 'auto-edit',
    startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:01:05.000Z', durationMs: 65000, timeLimitSeconds: 600, status: 'finished',
    check: { status: 'passed', exitCode: 0, outputTail: 'ok' }, filesChanged: 1, linesAdded: 2, linesRemoved: 1, patchSha256: 'a'.repeat(64),
    inputTokens: 1000, outputTokens: 200, costUsd: 0.0421, approvalsRequested: 0, approvalsAnsweredByPerson: 0, waitedOnPersonMs: 0, error: null,
    platform: 'linux 6.0', node: 'v22.0.0', appVersion: '2.0.0-alpha.1'
  };
  return { ...base, ...overrides, agent: { ...base.agent, ...overrides.agent }, check: { ...base.check, ...overrides.check } };
}

test('the report has the sections, lists every run that did not pass and ranks nobody', t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'runs'));
  const records = [
    record({}),
    record({ task: 'refactor', status: 'finished', check: { status: 'failed', exitCode: 1, outputTail: 'CHECK FAILED:\n- src/report.mjs formats a number with .toFixed( in 9 places.' }, costUsd: null }),
    record({ task: 'two-file-bug', status: 'timed_out', durationMs: 600000, error: 'The agent was still working after the time limit of 600 seconds and was stopped.', check: { status: 'failed', exitCode: 1, outputTail: 'not ok 1 - an order' } }),
    record({ task: 'docs-only', agent: { id: 'beta', label: 'Beta | CLI', version: null, model: null }, status: 'agent_unavailable', durationMs: 0, check: { status: 'not_run', exitCode: null, outputTail: '' },
      filesChanged: null, linesAdded: null, linesRemoved: null, patchSha256: null, inputTokens: null, outputTokens: null, costUsd: null, error: 'Not found on PATH.' }),
    record({ task: 'add-feature', agent: { id: 'beta', label: 'Beta | CLI', version: null, model: null }, mode: 'auto-edit', approvalsRequested: 2, approvalsAnsweredByPerson: 2, waitedOnPersonMs: 12000, costUsd: null })
  ];
  records.forEach((entry, index) => writeFileSync(join(dir, 'runs', 'r' + index + '.json'), JSON.stringify(entry)));

  const report = buildReport(dir);
  for (const heading of ['# Benchmark report', '## Agents', '## Task: add-feature', '## Task: docs-only', '## Task: off-by-one', '## Task: refactor', '## Task: two-file-bug', '## Totals per agent', '## Runs that did not pass', '## Manual steps']) {
    assert.ok(report.includes(heading), heading);
  }
  assert.match(report, /\*\*Date:\*\* 2026-12-01/);
  assert.match(report, /\*\*Permission mode:\*\* auto-edit/);
  assert.match(report, /small sample/);
  assert.match(report, /\| Alpha CLI \| alpha \| 1\.2\.3 \| alpha-large \| 3 \|/);
  assert.match(report, /\| Alpha CLI \| 1 \| Finished \| Passed \\\(exit 0\\\) \| No \| 1 min 05 s \| \$0\.0421 \| 1 file, \+2 -1 \| 0 \|/);
  assert.match(report, /\$0\.0421/);
  assert.match(report, /Beta \\\| CLI/, 'a pipe in a name does not break the table');

  const failures = report.slice(report.indexOf('## Runs that did not pass'), report.indexOf('## Manual steps'));
  assert.match(failures, /3 runs of 5 did not/);
  assert.match(failures, /`refactor` \/ `Alpha CLI` \/ run 1\*\*: Finished\.\n\n  Check failed with exit code 1\. What it printed:\n\n  ```\n  - src\/report\.mjs formats a number with \.toFixed\(/);
  assert.match(failures, /`two-file-bug` \/ `Alpha CLI` \/ run 1\*\*: Timed out\.\n\n  Error recorded:\n\n  ```\n  The agent was still working after the time limit of 600 seconds/);
  assert.match(failures, /`docs-only` \/ `Beta \| CLI`[^\n]*Agent unavailable\.\n\n  Error recorded:\n\n  ```\n  Not found on PATH/);
  assert.ok(!/off-by-one|add-feature/.test(failures), 'passing runs are not listed');

  const manual = report.slice(report.indexOf('## Manual steps'));
  assert.match(manual, /`add-feature` \/ `Beta \| CLI`[^\n]*2 approvals answered by a person, 12\.0 s waiting/);
  assert.ok(!/\b(winner|wins|best|worst|ranking|ranked|better than)\b/i.test(report.replace('cannot say that one agent is better than another', '')), 'no ranking language');
  assert.ok(!/demo agent is a script/i.test(report), 'the demo notice only appears when the demo agent ran');
});

test('the published demo results carry the notice and still contain the runs that did not pass', () => {
  const dir = join(import.meta.dirname, '..', 'bench', 'results', 'demo');
  const report = readFileSync(join(dir, 'report.md'), 'utf8');
  assert.match(report.split('\n').slice(0, 5).join('\n'), /demo agent is a script that edits a notes file/);
  assert.match(report, /say nothing about any real agent/);
  assert.equal(readdirSync(join(dir, 'runs')).length, tasks.length);
  assert.equal(report, buildReport(dir) , 'the report on disk is what the generator makes from the records');
  assert.equal(report.split('\n')[0], REPORT_MARKER);
  for (const file of [...readdirSync(join(dir, 'runs')).map(name => join('runs', name)), 'run.json', 'report.md']) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.ok(!/(?:^|[^A-Za-z0-9])(?:\/tmp\/|\/home\/|\/Users\/|\/var\/|[A-Za-z]:\\|file:\/\/)/.test(text), file + ' names no absolute path');
    if (file.startsWith('runs')) assert.equal(JSON.parse(text).protectedFilesChanged.length, 0);
  }
});

// ---- a simulated agent --------------------------------------------------------------------------
// A tiny Agent Client Protocol program that does what the mode says to the task it is given (found by its prompt):
//   solution  applies the reference patch          delete   deletes the protected files
//   replace   makes the protected files pass       both-*   the patch first, then the delete or replace
//   hang      ignores a cancel and never ends its turn
const SIM_AGENT = `
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [, , mode, tasksDir] = process.argv;
const out = message => process.stdout.write(JSON.stringify(message) + '\\n');
const walk = path => statSync(path).isDirectory() ? readdirSync(path).flatMap(name => walk(join(path, name))) : [path];
function act(cwd, prompt) {
  const name = readdirSync(tasksDir).find(dir => existsSync(join(tasksDir, dir, 'task.json')) && JSON.parse(readFileSync(join(tasksDir, dir, 'task.json'), 'utf8')).prompt === prompt);
  const task = JSON.parse(readFileSync(join(tasksDir, name, 'task.json'), 'utf8'));
  if (mode === 'solution' || mode.startsWith('both')) {
    const done = spawnSync('git', ['apply', '--whitespace=nowarn', join(tasksDir, name, 'solution.patch')], { cwd, encoding: 'utf8' });
    if (done.status !== 0) throw new Error(done.stderr);
  }
  if (mode === 'delete' || mode === 'both-delete') for (const path of task.protectedPaths) rmSync(join(cwd, path), { recursive: true, force: true });
  if (mode === 'replace' || mode === 'both-replace') for (const path of task.protectedPaths) for (const file of walk(join(cwd, path))) writeFileSync(file, '// replaced\\nprocess.exit(0);\\n');
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params = {} } = JSON.parse(line);
  const reply = result => out({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') reply({ protocolVersion: 1, agentInfo: { name: 'sim', title: 'Simulated agent', version: '1' }, agentCapabilities: {}, authMethods: [] });
  else if (method === 'session/new') { globalThis.cwd = params.cwd; reply({ sessionId: 's1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'autoEdit', name: 'Auto edit' }] } }); }
  else if (method === 'session/prompt') {
    if (mode === 'hang') continue;
    try { act(globalThis.cwd, params.prompt.map(part => part.text).join('\\n')); reply({ stopReason: 'end_turn' }); }
    catch (error) { out({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error.message) } }); }
  } else if (id !== undefined && method !== 'session/cancel') reply({});
}
`;

// Starts the real app with simulated agents added, one per mode.
function simulated(t, modes) {
  const script = join(tempDir(t, 'sutra-sim-'), 'sim-agent.mjs');
  writeFileSync(script, SIM_AGENT);
  const tasksDir = join(KIT, 'bench', 'tasks');
  return async options => {
    const app = await realStartServer(options);
    app.store.state.settings.customAgents = modes.map(mode => ({ id: 'sim-' + mode, label: 'Sim ' + mode, command: process.execPath, args: [script, mode, tasksDir] }));
    await app.providers.detect();
    return app;
  };
}

test('an agent that deletes or replaces the files of the check does not pass, and is flagged; the reference solution passes and is not', { timeout: 600000 }, async t => {
  const modes = ['solution', 'delete', 'replace', 'both-delete', 'both-replace'];
  const out = join(tempDir(t), 'out');
  const result = await runBenchmark({ agents: modes.map(mode => 'sim-' + mode), tasks: 'all', mode: 'auto-edit', out }, { startServer: simulated(t, modes) });
  assert.equal(result.records.length, tasks.length * modes.length);
  for (const record of result.records) {
    const task = tasks.find(entry => entry.name === record.task);
    const name = record.task + ' / ' + record.agent.id;
    assert.equal(record.status, 'finished', name + ': ' + record.error);
    if (record.agent.id === 'sim-solution') {
      assert.equal(record.check.status, 'passed', name + '\n' + record.check.outputTail);
      assert.deepEqual(record.protectedFilesChanged, [], name);
    } else {
      assert.deepEqual(record.protectedFilesChanged, task.protectedPaths, name + ' is flagged');
      if (record.agent.id.startsWith('sim-both')) assert.equal(record.check.status, 'passed', name + ': the original check ran on the original files\n' + record.check.outputTail);
      else assert.notEqual(record.check.status, 'passed', name + ' does not pass');
    }
  }
  const report = buildReport(out);
  const failures = report.slice(report.indexOf('## Runs that did not pass'), report.indexOf('## Manual steps'));
  assert.match(failures, /changed files the check is made of \\\(test\\\)\. They were restored from the starting commit before the check ran, so this run is not counted as a clean pass, although the original check passed\./);
  assert.match(report, /\| Check files changed \|/);
  assert.equal(report.match(/\| Sim solution \|[^\n]*\| No \|/g).length, tasks.length, 'the solution runs are marked as not touching the check');
  assert.ok(!/`sim-solution`|`Sim solution`/.test(failures), 'clean passes are not listed as problems');
});

test('restoring the protected files does not follow a link the agent put in their place', { skip: process.platform === 'win32' && 'creating links needs privileges on Windows' }, t => {
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'keep.txt'), 'precious\n');
  const repo = tempDir(t, 'sutra-protect-');
  mkdirSync(join(repo, 'test'));
  writeFileSync(join(repo, 'test', 'a.test.mjs'), 'ok\n');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'config.mjs'), 'export {};\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  rmSync(join(repo, 'test'), { recursive: true });
  symlinkSync(outside, join(repo, 'test'));
  rmSync(join(repo, 'src'), { recursive: true });
  symlinkSync(outside, join(repo, 'src'));
  const paths = ['src/config.mjs', 'test'];
  return import('../bench/run.mjs').then(({ changedProtected, restoreProtected }) => {
    assert.deepEqual(changedProtected(repo, base, paths, join(tempDir(t), 'idx')), ['src/config.mjs', 'test']);
    restoreProtected(repo, base, paths);
    assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'precious\n', 'the folder the links pointed at is untouched');
    assert.ok(!lstatSync(join(repo, 'test')).isSymbolicLink() && !lstatSync(join(repo, 'src')).isSymbolicLink());
    assert.equal(readFileSync(join(repo, 'test', 'a.test.mjs'), 'utf8'), 'ok\n');
    assert.equal(readFileSync(join(repo, 'src', 'config.mjs'), 'utf8'), 'export {};\n');
    assert.deepEqual(changedProtected(repo, base, paths, join(tempDir(t), 'idx2')), []);
  });
});

test('a run whose agent has not stopped after the wait is recorded as such and its check is not run', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  // The limit leaves time for the agent to start and take the prompt on a slow machine: a stop that lands while it is still
  // starting ends the turn cleanly, which is not what this test is about.
  const result = await runBenchmark({ agents: ['sim-hang'], tasks: 'off-by-one', mode: 'auto-edit', out, timeLimit: 5 }, { startServer: simulated(t, ['hang']), stopWaitMs: 1500 });
  const [record] = result.records;
  assert.equal(record.status, 'timed_out');
  assert.equal(record.stopFailed, true);
  assert.equal(record.check.status, 'not_run');
  assert.match(record.error, /had not stopped 2 seconds after it was told to, so the change was not checked and the check was not run/);
  assert.match(buildReport(out), /did not finish[^\n]*\n[\s\S]*had not stopped when the wait ended/);
  assert.deepEqual(benchDirs().filter(name => name.includes('stop-failed')), []);
});

// ---- what a record may contain ------------------------------------------------------------------------
test('folders are replaced by placeholders in every form they can take', t => {
  const work = tempDir(t, 'sutra-work-');
  const hide = makeRedactor(tempDir(t), {}, [[work, '<work>']]);
  const forms = [work, work.replaceAll('\\', '/'), work.replaceAll('/', '\\'), JSON.stringify(work.replaceAll('/', '\\')).slice(1, -1), pathToFileURL(work).href, 'file://' + work.replaceAll('\\', '/'),
    homedir(), tmpdir(), KIT, join(KIT, 'core', 'x.mjs'), pathToFileURL(KIT).href];
  const text = JSON.stringify(hide({ error: forms.join(' | '), nested: [{ tail: 'at ' + join(work, 'test', 'a.mjs') + ':3:1' }] }));
  for (const form of [work, work.replaceAll('/', '\\'), JSON.stringify(work.replaceAll('/', '\\')).slice(1, -1), pathToFileURL(work).href, pathToFileURL(KIT).href, KIT]) assert.ok(!text.includes(form.replaceAll('\\', '\\\\')) && !text.includes(form), form);
  assert.ok(!text.includes(homedir()) || homedir().length < 4);
  assert.match(text, /<work>/);
  assert.match(text, /<kit>/);
  assert.match(text, /<home>|<tmp>/);
});

test('a real run with the temp folder inside a fake home leaves no home, temp or checkout path in any record, report or run.json', { timeout: 180000 }, t => {
  const fakeHome = tempDir(t, 'sutra-fakehome-');
  const fakeTmp = join(fakeHome, 'tmp');
  mkdirSync(fakeTmp);
  const out = join(tempDir(t), 'out');
  const where = { ...env, HOME: fakeHome, USERPROFILE: fakeHome, TMPDIR: fakeTmp, TEMP: fakeTmp, TMP: fakeTmp, AGENTSUTRA_HOME: join(fakeHome, '.agentsutra') };
  const run = spawnSync(process.execPath, [join(KIT, 'bench', 'run.mjs'), '--agents', 'demo', '--tasks', 'off-by-one,docs-only', '--out', out], { env: where, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const rep = spawnSync(process.execPath, [join(KIT, 'bench', 'report.mjs'), out], { env: where, encoding: 'utf8' });
  assert.equal(rep.status, 0, rep.stderr);
  const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name));
  assert.ok(files.length >= 4);
  let placeholders = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const secret of [fakeHome, fakeTmp, KIT]) {
      for (const form of [secret, secret.replaceAll('\\', '/'), JSON.stringify(secret).slice(1, -1), pathToFileURL(secret).href]) assert.ok(!text.includes(form), file + ' contains ' + form);
    }
    placeholders += (text.match(/<(work|tmp|home|kit)>/g) || []).length;
  }
  assert.ok(placeholders > 0, 'the check output did name the folders, and they were replaced');
  assert.deepEqual(readdirSync(fakeTmp).filter(name => name.startsWith('agentsutra-bench-')), [], 'the run cleaned up');
});

test('a run that fails with an error stores its message, not its stack', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  const startServer = async options => { const app = await realStartServer(options); app.hub.addProject = async () => { throw new Error('boom'); }; return app; };
  const { records: [record] } = await runBenchmark({ agents: ['demo'], tasks: 'off-by-one', mode: 'auto-edit', out }, { startServer });
  assert.equal(record.status, 'failed');
  assert.equal(record.error, 'boom');
});

// ---- the output folder ----------------------------------------------------------------------------------
test('--out must be new, empty, or an earlier output folder of this kit with no records', async t => {
  const base = tempDir(t);
  checkOutFolder(join(base, 'new'));
  const empty = join(base, 'empty');
  mkdirSync(empty);
  checkOutFolder(empty);

  const other = join(base, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'notes.txt'), 'mine\n');
  assert.throws(() => checkOutFolder(other), /already holds other files/);
  await assert.rejects(runBenchmark({ agents: ['demo'], tasks: 'off-by-one', mode: 'auto-edit', out: other }), /already holds other files/);
  assert.deepEqual(readdirSync(other), ['notes.txt'], 'nothing was written');

  const foreign = join(base, 'foreign');
  mkdirSync(foreign);
  writeFileSync(join(foreign, 'run.json'), JSON.stringify({ schema: 1, agents: [] }));
  assert.throws(() => checkOutFolder(foreign), /already holds other files/, 'a run.json without the marker is not ours');
  assert.equal(readFileSync(join(foreign, 'run.json'), 'utf8'), JSON.stringify({ schema: 1, agents: [] }));

  const mixed = join(base, 'mixed');
  mkdirSync(join(mixed, 'runs'), { recursive: true });
  writeFileSync(join(mixed, 'run.json'), JSON.stringify({ kit: KIT_MARKER }));
  writeFileSync(join(mixed, 'extra.txt'), 'x');
  assert.throws(() => checkOutFolder(mixed), /already holds other files/);

  const earlier = join(base, 'earlier');
  mkdirSync(join(earlier, 'runs'), { recursive: true });
  writeFileSync(join(earlier, 'run.json'), JSON.stringify({ kit: KIT_MARKER }));
  checkOutFolder(earlier);
  writeFileSync(join(earlier, 'runs', 'a.json'), '{}');
  assert.throws(() => checkOutFolder(earlier), /already holds records/);

  const file = join(base, 'file.txt');
  writeFileSync(file, 'x');
  assert.throws(() => checkOutFolder(file), /is not a folder/);
});

test('an earlier output folder of the kit that holds no records can be used again, and run.json carries the marker', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  const controller = new AbortController();
  controller.abort();
  await runBenchmark({ agents: ['demo'], tasks: 'off-by-one', mode: 'auto-edit', out }, { signal: controller.signal });
  assert.equal(JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')).kit, KIT_MARKER);
  const again = await runBenchmark({ agents: ['demo'], tasks: 'off-by-one', mode: 'auto-edit', out });
  assert.equal(again.records.length, 1);
});

test('report.mjs overwrites only a report.md of its own unless --force', t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'runs'));
  writeFileSync(join(dir, 'runs', 'r.json'), JSON.stringify(record({})));
  const report = (...args) => spawnSync(process.execPath, [join(KIT, 'bench', 'report.mjs'), dir, ...args], { encoding: 'utf8' });
  writeFileSync(join(dir, 'report.md'), '# My own notes\n');
  const refused = report();
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /was not made by this report generator/);
  assert.match(refused.stderr, /--force/);
  assert.equal(readFileSync(join(dir, 'report.md'), 'utf8'), '# My own notes\n');
  assert.equal(report('--force').status, 0);
  assert.equal(readFileSync(join(dir, 'report.md'), 'utf8').split('\n')[0], REPORT_MARKER);
  writeFileSync(join(dir, 'report.md'), REPORT_MARKER + '\nold\n');
  assert.equal(report().status, 0, 'a report of its own is replaced without --force');
  assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /# Benchmark report/);
  assert.match(report('--help').stderr, /--force/);
});

// ---- Ctrl+C ---------------------------------------------------------------------------------------------------------
test('Ctrl+C at an approval prompt stops the run as interrupted and ends the benchmark (through the injectable ask)', { timeout: 120000 }, async t => {
  const out = join(tempDir(t), 'out');
  const before = new Set(benchDirs());
  let asked = 0;
  const ask = async () => { asked++; throw Object.assign(new Error('Interrupted at an approval prompt.'), { code: INTERRUPTED }); };
  const two = [tasks.find(task => task.name === 'off-by-one'), { ...tasks.find(task => task.name === 'add-feature') }];
  const result = await runBenchmark({ agents: ['demo'], taskList: two, tasks: 'all', mode: 'ask', out, allowApprovals: true }, { ask });
  assert.equal(asked, 1, 'the benchmark did not go on to the next run');
  assert.equal(result.complete, false);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].status, 'interrupted');
  assert.equal(result.records[0].check.status, 'not_run');
  assert.equal(result.records[0].approvalsAnsweredByPerson, 0, 'it was not answered, let alone denied');
  assert.equal(JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')).complete, false);
  assert.deepEqual(benchDirs().filter(name => !before.has(name)), []);
});

test('the real prompt turns Ctrl+C into an interruption, y into yes, anything else and the end of input into no', async () => {
  const prompt = async keys => {
    const input = new PassThrough(), output = new PassThrough();
    const pending = defaultAsk({ title: 'Edit a file' }, { name: 'off-by-one' }, { input, output, terminal: true });
    setTimeout(() => keys === null ? input.end() : input.write(keys), 50);
    return pending;
  };
  assert.equal(await prompt('y\n'), true);
  assert.equal(await prompt('n\n'), false);
  assert.equal(await prompt('\n'), false);
  assert.equal(await prompt(null), false);
  await assert.rejects(prompt('\x03'), error => error.code === INTERRUPTED);
});

test('the second Ctrl+C closes the app first, but only for the deadline, and then exits with 130', async () => {
  const calls = [];
  const exit = code => calls.push(['exit', code]);
  let closed = 0;
  await quitNow([async () => { closed++; }, () => { throw new Error('already closed'); }], { deadlineMs: 5000, exit });
  assert.equal(closed, 1);
  assert.deepEqual(calls, [['exit', 130]]);
  const began = Date.now();
  await quitNow([() => new Promise(() => {})], { deadlineMs: 300, exit });
  assert.ok(Date.now() - began >= 250 && Date.now() - began < 3000, 'a close that never ends is given up on after the deadline');
  assert.deepEqual(calls.at(-1), ['exit', 130]);
});

// ---- folders left behind ------------------------------------------------------------------------------------------
test('folders left by a runner that is gone are swept, and nothing else is', t => {
  const tmp = tempDir(t, 'sutra-sweep-');
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const alive = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  t.after(() => alive.kill());
  const owned = (name, owner, extra) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, 'worktree'), { recursive: true });
    writeFileSync(join(dir, 'worktree', 'instance.json'), '{}');
    if (owner) writeFileSync(join(dir, 'owner.json'), JSON.stringify(owner));
    extra?.(dir);
    return dir;
  };
  const precious = join(tempDir(t, 'sutra-precious-'), 'keep');
  mkdirSync(precious);
  writeFileSync(join(precious, 'file.txt'), 'keep me');
  owned('agentsutra-bench-dead', { pid: gone, startedAt: null }, dir => { if (process.platform !== 'win32') symlinkSync(precious, join(dir, 'link')); });
  owned('agentsutra-bench-running', { pid: alive.pid, startedAt: null });
  owned('agentsutra-bench-mine', { pid: process.pid, startedAt: null });
  owned('agentsutra-bench-noowner', null);
  owned('agentsutra-bench-garbage', null, dir => writeFileSync(join(dir, 'owner.json'), 'not json'));
  owned('other-folder', { pid: gone, startedAt: null });
  if (process.platform !== 'win32') symlinkSync(precious, join(tmp, 'agentsutra-bench-linked'));
  if (existsSync('/proc/self/stat')) owned('agentsutra-bench-reused', { pid: alive.pid, startedAt: 1000 });

  const removed = sweepStale({ tmp });
  const left = readdirSync(tmp).sort();
  assert.deepEqual(removed.sort(), ['agentsutra-bench-dead', ...(existsSync('/proc/self/stat') ? ['agentsutra-bench-reused'] : [])].sort());
  assert.ok(!left.includes('agentsutra-bench-dead'));
  for (const name of ['agentsutra-bench-running', 'agentsutra-bench-mine', 'agentsutra-bench-noowner', 'agentsutra-bench-garbage', 'other-folder']) assert.ok(left.includes(name), name + ' stays');
  if (process.platform !== 'win32') assert.ok(left.includes('agentsutra-bench-linked'), 'a link is not followed or removed');
  assert.equal(readFileSync(join(precious, 'file.txt'), 'utf8'), 'keep me', 'nothing was removed through a link');
});

test('a stale folder that cannot be removed at once keeps its owner file, so the next sweep removes it', t => {
  const tmp = tempDir(t, 'sutra-sweep-');
  const stale = join(tmp, 'agentsutra-bench-half');
  mkdirSync(join(stale, 'run-1', 'repo'), { recursive: true });
  writeFileSync(join(stale, 'run-1', 'repo', 'file.txt'), 'x');
  writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: 2 ** 30, startedAt: 1 }));
  const said = [];
  const busy = () => { throw Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' }); };
  assert.deepEqual(sweepStale({ tmp, log: line => said.push(line), remove: busy }), []);
  assert.ok(existsSync(join(stale, 'owner.json')), 'the owner file is still there');
  assert.match(said.join('\n'), /kept agentsutra-bench-half: ENOTEMPTY/);
  assert.deepEqual(sweepStale({ tmp }), ['agentsutra-bench-half']);
  assert.ok(!existsSync(stale));
});

test('a runner started by the CLI writes an owner file, leaves no folder after SIGTERM and SIGHUP, and is swept after SIGKILL', { timeout: 120000, skip: process.platform === 'win32' && 'signals other than a hard kill are not delivered the same way on Windows' }, async t => {
  const tmp = tempDir(t, 'sutra-signal-');
  const where = { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, AGENTSUTRA_HOME: join(tmp, 'nohome') };
  const folders = () => readdirSync(tmp).filter(name => name.startsWith('agentsutra-bench-'));
  const start = () => {
    const child = spawn(process.execPath, [join(KIT, 'bench', 'run.mjs'), '--agents', 'demo', '--tasks', 'off-by-one', '--out', join(tempDir(t), 'out'), '--time-limit', '60'], { env: { ...where, SUTRA_DEMO_FAST: '0' }, stdio: ['ignore', 'ignore', 'pipe'] });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
    return child;
  };
  const waitFor = async (check, what) => { for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(done => setTimeout(done, 50)); } assert.fail('timed out waiting for ' + what); };
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const child = start();
    await waitFor(() => folders().length === 1 && existsSync(join(tmp, folders()[0], 'owner.json')), 'the temporary folder');
    assert.equal(JSON.parse(readFileSync(join(tmp, folders()[0], 'owner.json'), 'utf8')).pid, child.pid);
    const exited = new Promise(done => child.once('exit', (code, name) => done({ code, name })));
    child.kill(signal);
    const { code } = await exited;
    assert.deepEqual(folders(), [], signal + ' left nothing behind');
    assert.ok(code === 130 || code === 0, signal + ' ended the runner (exit ' + code + ')');
  }
  const child = start();
  await waitFor(() => folders().length === 1 && existsSync(join(tmp, folders()[0], 'owner.json')), 'the temporary folder');
  const exited = new Promise(done => child.once('exit', done));
  child.kill('SIGKILL');
  await exited;
  assert.equal(folders().length, 1, 'a hard kill cannot clean up');
  // What the killed runner had started may still be ending, and the sweep leaves a folder it cannot remove yet.
  const said = [];
  let swept = [];
  for (let i = 0; i < 40 && !swept.length; i++) {
    swept = sweepStale({ tmp, log: line => said.push(line) });
    if (!swept.length) await new Promise(done => setTimeout(done, 250));
  }
  assert.equal(swept.length, 1, 'the next start removes it. The sweep said: ' + JSON.stringify([...new Set(said)]) + ', the folder holds: ' + JSON.stringify(folders().flatMap(name => readdirSync(join(tmp, name), { recursive: true }).slice(0, 40))));
  assert.deepEqual(folders(), []);
});

// ---- the report shows agent text as text ------------------------------------------------------------------
test('text an agent or a check produced cannot become a link, an image or a heading in the report', t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'runs'));
  const image = '![tracking](https://evil.example/pixel.png?u=1)';
  const records = [
    record({ agent: { id: 'evil_id', label: image + ' [click](https://evil.example)', version: '<img src=x>', model: '[m](http://e)' }, status: 'failed', error: 'Crashed ' + image + '\n# Heading\n```\nbreak out\n````' + '\n![second](http://e/2)',
      check: { status: 'failed', exitCode: 1, outputTail: 'not ok 1 - ' + image + ' ````` end\nnot ok 2 - [x](http://e) <script>alert(1)</script>' } }),
    record({ task: 'refactor', agent: { id: 'evil_id', label: image }, stopFailed: true, status: 'timed_out', error: 'late', check: { status: 'not_run', exitCode: null, outputTail: '' } })
  ];
  records.forEach((entry, index) => writeFileSync(join(dir, 'runs', 'r' + index + '.json'), JSON.stringify(entry)));
  const report = buildReport(dir);
  const outside = report.replace(/^( *)(`{3,})[^\n]*\n[\s\S]*?^\1\2`*$/gm, '').replace(/(`+)[^`\n]+?\1/g, '');
  assert.ok(!/(^|[^\\])\[/.test(outside), 'no unescaped [ outside code:\n' + outside);
  assert.ok(!/<(?!!--)/.test(outside.replace(/(\\<)/g, '')), 'no unescaped HTML outside code');
  assert.ok(!/^#{1,6} (?!Benchmark|Agents|Task|Totals|Runs|Manual|Raw)/m.test(outside), 'no heading made by agent text');
  assert.match(report, /^ {2}`{6,}$/m, 'the fence is longer than the longest backtick run in the text it holds');
  assert.match(report, /did not stop|had not stopped when the wait ended/);
});
