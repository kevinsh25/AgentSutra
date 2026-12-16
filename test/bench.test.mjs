import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecrets } from '../core/secrets.mjs';
import { buildReport } from '../bench/report.mjs';
import { loadTasks, makeRedactor, parseArgs, runBenchmark } from '../bench/run.mjs';
import { git, tempDir } from './helpers.mjs';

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
    assert.notEqual(before.status, 0, 'the check must fail before any change:\n' + before.stdout + before.stderr);

    const patch = readFileSync(task.solution);
    assert.ok(!patch.includes('\r'), 'the patch uses LF line endings');
    git(dir, 'apply', '--whitespace=nowarn', task.solution);
    const after = runCheck(task, dir);
    assert.equal(after.status, 0, 'the check must pass with the solution:\n' + after.stdout + after.stderr);

    // The solution touches only what the task allows: never the tests, and for the docs task only the README.
    const changed = git(dir, 'diff', '--name-only').split('\n');
    assert.ok(changed.every(file => !file.startsWith('test/') && file !== 'check.mjs'), task.name + ': ' + changed);
    if (task.name === 'docs-only') assert.deepEqual(changed, ['README.md']);
  });
}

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
  assert.match(report, /\| Alpha CLI \| 1 \| Finished \| Passed \(exit 0\) \| 1 min 05 s \| \$0\.0421 \| 1 file, \+2 -1 \| 0 \|/);
  assert.match(report, /\$0\.0421/);
  assert.match(report, /Beta \\\| CLI/, 'a pipe in a name does not break the table');

  const failures = report.slice(report.indexOf('## Runs that did not pass'), report.indexOf('## Manual steps'));
  assert.match(failures, /3 runs of 5 did not/);
  assert.match(failures, /refactor \/ Alpha CLI[^\n]*Finished\. check failed with exit code 1: [^\n]*toFixed/);
  assert.match(failures, /two-file-bug \/ Alpha CLI[^\n]*Timed out\. The agent was still working after the time limit of 600 seconds/);
  assert.match(failures, /docs-only \/ Beta[^\n]*Agent unavailable\. Not found on PATH/);
  assert.ok(!/off-by-one|add-feature/.test(failures), 'passing runs are not listed');

  const manual = report.slice(report.indexOf('## Manual steps'));
  assert.match(manual, /add-feature \/ Beta[^\n]*2 approvals answered by a person, 12\.0 s waiting/);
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
});
