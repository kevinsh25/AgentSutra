#!/usr/bin/env node
// Turns the records a benchmark run left in DIR/runs into DIR/report.md.
//
//   node bench/report.mjs DIR [--force]
//
// The report is tables and a list of what did not pass. It does not rank agents or pick a winner.
// The first line of report.md is a marker. An existing report.md without it is not ours and is not overwritten unless --force.
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const OUTCOME = { finished: 'Finished', failed: 'Failed', timed_out: 'Timed out', needs_approval: 'Needs approval', agent_unavailable: 'Agent unavailable', interrupted: 'Interrupted' };
const CHECK = { passed: 'Passed', failed: 'Failed', error: 'Did not finish', stopped: 'Stopped', not_run: 'Not run' };
export const REPORT_MARKER = '<!-- agentsutra-bench-report -->';
// Text from a record (an agent's name, its version, what it printed) is data, not Markdown: nothing in it may become
// a link, an image, HTML or a heading. Outside tables, longer text goes in code blocks.
const esc = value => String(value ?? '').replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]()<>!#~&|]/g, '\\$&');
const cell = esc;
const span = value => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); const run = Math.max(0, ...(text.match(/`+/g) || []).map(ticks => ticks.length)); const fence = '`'.repeat(run + 1); const pad = /^`|`$/.test(text) ? ' ' : ''; return fence + pad + text + pad + fence; };
function block(text, indent = '  ') {
  const run = Math.max(0, ...(String(text).match(/`+/g) || []).map(ticks => ticks.length));
  const fence = '`'.repeat(Math.max(3, run + 1));
  return [indent + fence, ...String(text).split('\n').map(line => indent + line.replace(/\r$/, '')), indent + fence];
}
const plural = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);

export const USAGE = `Usage: node bench/report.mjs DIR [--force]

  DIR       a folder node bench/run.mjs wrote records into (DIR/runs/*.json); the report goes to DIR/report.md
  --force   overwrite an existing DIR/report.md that does not start with ${REPORT_MARKER}
            (without it, only a report.md made by this program is overwritten)`;

export function readRecords(dir) {
  const runs = join(dir, 'runs');
  if (!existsSync(runs)) throw new Error('No runs folder in ' + dir + '. Run node bench/run.mjs first.');
  const records = [];
  for (const name of readdirSync(runs).sort()) {
    if (!name.endsWith('.json')) continue;
    try { records.push(JSON.parse(readFileSync(join(runs, name), 'utf8'))); }
    catch (error) { throw new Error('Cannot read ' + join(runs, name) + ': ' + error.message); }
  }
  if (!records.length) throw new Error('There are no records in ' + runs + '.');
  return records.sort((a, b) => a.task.localeCompare(b.task) || a.agent.id.localeCompare(b.agent.id) || (a.repeat || 1) - (b.repeat || 1));
}

export function duration(ms) {
  if (typeof ms !== 'number') return '-';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + ' min ' + String(seconds % 60).padStart(2, '0') + ' s';
}
const money = value => typeof value === 'number' ? '$' + value.toFixed(value < 1 ? 4 : 2) : 'unknown';
const change = r => typeof r.filesChanged === 'number' ? plural(r.filesChanged, 'file') + ', +' + r.linesAdded + ' -' + r.linesRemoved : '-';
const checkText = r => r.check.status === 'not_run' ? CHECK.not_run : (CHECK[r.check.status] || r.check.status) + (typeof r.check.exitCode === 'number' ? ' (exit ' + r.check.exitCode + ')' : '');
const touched = r => r.protectedFilesChanged || [];
// A clean pass: the agent's turn ended, the original check passed, and the agent left the files the check is made of alone.
const passed = r => r.status === 'finished' && r.check.status === 'passed' && !touched(r).length && !r.stopFailed;

// Lines of what a check printed that say why it failed.
function excerpt(output) {
  const lines = String(output || '').split('\n').map(line => line.trim()).filter(Boolean);
  const notOk = lines.filter(line => /^not ok /.test(line)).slice(0, 3);
  const explicit = lines.findIndex(line => /^CHECK FAILED/.test(line));
  const picked = notOk.length ? notOk : explicit >= 0 ? lines.slice(explicit + 1, explicit + 4) : lines.slice(-3);
  return picked.map(line => line.slice(0, 200)).join('\n');
}

// What to tell about a run that did not pass cleanly: sentences made of our own words, and agent text in code blocks.
function reasons(r) {
  const notes = [];
  if (r.status !== 'finished') notes.push({ text: r.error ? r.error.split('\n')[0].slice(0, 300) : OUTCOME[r.status] || r.status, code: Boolean(r.error) });
  if (r.stopFailed) notes.push({ text: 'The agent had not stopped when the wait ended, so the change was not checked and the check was not run.' });
  if (touched(r).length) notes.push({ text: 'The agent changed files the check is made of (' + touched(r).join(', ') + '). They were restored from the starting commit before the check ran, so this run is not counted as a clean pass' + (r.check.status === 'passed' ? ', although the original check passed.' : '.') });
  if (r.status !== 'agent_unavailable' && r.status !== 'interrupted' && !r.stopFailed && r.check.status !== 'passed') {
    notes.push({ text: 'Check ' + (CHECK[r.check.status] || String(r.check.status)).toLowerCase() + (typeof r.check.exitCode === 'number' ? ' with exit code ' + r.check.exitCode : '') + (r.check.outputTail ? '. What it printed:' : '.'), code: false, excerpt: excerpt(r.check.outputTail) });
  }
  return notes;
}

export function buildReport(dir) {
  const records = readRecords(dir);
  let info = {};
  try { info = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')); } catch { /* a hand-made folder has no run.json */ }
  const uniq = values => [...new Set(values.filter(Boolean))];
  const days = uniq(records.map(r => String(r.startedAt || '').slice(0, 10))).sort();
  const agents = new Map();
  for (const r of records) {
    const entry = agents.get(r.agent.id) || { id: r.agent.id, labels: [], versions: [], models: [], runs: [] };
    entry.labels.push(r.agent.label); entry.versions.push(r.agent.version); entry.models.push(r.agent.model); entry.runs.push(r);
    agents.set(r.agent.id, entry);
  }
  const tasks = uniq(records.map(r => r.task));
  const modes = uniq(records.map(r => r.mode));
  const out = [];
  const add = (...lines) => out.push(...lines);

  add(REPORT_MARKER, '', '# Benchmark report', '');
  if (agents.has('demo')) {
    add('> **The demo agent is a script that edits a notes file. It does not read the task and calls no model.** Runs by the demo agent only show that this kit works, including how it records runs that do not pass. They say nothing about any real agent.', '');
  }
  add('**Date:** ' + esc(days.length > 1 ? days[0] + ' to ' + days.at(-1) : days[0] || 'unknown') + ' (UTC, from the start of each run)  ',
    '**Platform:** ' + esc(uniq(records.map(r => r.platform)).join('; ')) + ', Node ' + esc(uniq(records.map(r => r.node)).join('; ')) + ', AgentSutra ' + esc(uniq(records.map(r => r.appVersion)).join('; ')) + '  ',
    '**Permission mode:** ' + esc(modes.join(', ') || 'unknown') + '  ',
    '**Runs:** ' + records.length + ' (' + plural(tasks.length, 'task') + ', ' + plural(agents.size, 'agent') + ')', '');
  const perPair = new Map();
  for (const r of records) perPair.set(r.task + '\0' + r.agent.id, (perPair.get(r.task + '\0' + r.agent.id) || 0) + 1);
  add('**This is a small sample:** ' + plural(records.length, 'run') + ' in all, at most ' + Math.max(...perPair.values()) + ' per task and agent. Agents give different results from one run to the next, so a table like this cannot say that one agent is better than another. Checks only measure what their tests measure. See docs/benchmarks.md for what a run does and does not show.', '');

  add('## Agents', '', '| Agent | Id | Version as detected | Model | Runs |', '| --- | --- | --- | --- | ---: |');
  for (const a of agents.values()) {
    add('| ' + cell(uniq(a.labels).join(', ')) + ' | ' + cell(a.id) + ' | ' + cell(uniq(a.versions).join(', ') || 'unknown') + ' | ' + cell(uniq(a.models).join(', ') || 'not reported') + ' | ' + a.runs.length + ' |');
  }
  add('');

  for (const task of tasks) {
    add('## Task: ' + esc(task), '', '| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |', '| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |');
    for (const r of records.filter(x => x.task === task)) {
      add('| ' + [cell(r.agent.label), r.repeat || 1, cell(OUTCOME[r.status] || r.status), cell(checkText(r)), r.status === 'agent_unavailable' || r.status === 'interrupted' || r.stopFailed ? '-' : touched(r).length ? 'Yes: ' + cell(touched(r).join(', ')) : 'No', r.status === 'agent_unavailable' ? '-' : duration(r.durationMs),
        r.status === 'agent_unavailable' ? '-' : money(r.costUsd), change(r), r.status === 'agent_unavailable' ? '-' : r.approvalsRequested].join(' | ') + ' |');
    }
    add('');
  }

  add('## Totals per agent', '', 'Sums over the runs above. A clean pass is a finished run whose original check passed and which left the files the check is made of alone. Cost counts only the runs where the agent reported one. This is not a score.', '',
    '| Agent | Runs | Passed cleanly | Did not pass cleanly | Unavailable | Changed check files | Total time | Cost (runs reporting it) | Files changed | Lines added | Lines removed |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const a of agents.values()) {
    const ran = a.runs.filter(r => r.status !== 'agent_unavailable');
    const costed = ran.filter(r => typeof r.costUsd === 'number');
    const sum = key => ran.reduce((total, r) => total + (r[key] || 0), 0);
    add('| ' + [cell(uniq(a.labels).join(', ')), a.runs.length, a.runs.filter(passed).length, ran.filter(r => !passed(r)).length, a.runs.length - ran.length, ran.filter(r => touched(r).length).length,
      ran.length ? duration(sum('durationMs')) : '-', costed.length ? money(costed.reduce((total, r) => total + r.costUsd, 0)) + ' (' + costed.length + ' of ' + ran.length + ')' : 'unknown',
      sum('filesChanged'), sum('linesAdded'), sum('linesRemoved')].join(' | ') + ' |');
  }
  add('');

  const failed = records.filter(r => !passed(r));
  add('## Runs that did not pass', '');
  if (!failed.length) add('Every run finished and passed its check.', '');
  else {
    add(plural(failed.length, 'run') + ' of ' + records.length + ' did not finish with a passing check or changed the files the check is made of. Each is listed with the reason that was recorded. Text an agent or a check printed is shown in code blocks.', '');
    for (const r of failed) {
      add('- **' + span(r.task) + ' / ' + span(r.agent.label) + ' / run ' + (r.repeat || 1) + '**: ' + esc(OUTCOME[r.status] || r.status) + '.');
      for (const note of reasons(r)) {
        if (note.code) add('', '  Error recorded:', '', ...block(note.text));
        else add('', '  ' + esc(note.text), ...(note.excerpt ? ['', ...block(note.excerpt)] : []));
      }
    }
    add('');
  }

  const helped = records.filter(r => r.approvalsAnsweredByPerson > 0);
  add('## Manual steps', '');
  if (!helped.length) add('No run needed a person. No approval was answered by hand' + (records.some(r => r.status === 'needs_approval') ? ', and the runs that stopped for one are listed above.' : '.'), '');
  else {
    add('A person answered approval requests in these runs, so their times include human decisions (the time spent waiting for the person is recorded separately in the raw records as `waitedOnPersonMs`).', '');
    for (const r of helped) add('- ' + span(r.task) + ' / ' + span(r.agent.label) + ' / run ' + (r.repeat || 1) + ': ' + plural(r.approvalsAnsweredByPerson, 'approval') + ' answered by a person, ' + duration(r.waitedOnPersonMs) + ' waiting.');
    add('');
  }
  add('Signing in to an agent, installing it and setting up its keys happen before a run and are not recorded here.', '');
  add('## Raw records', '', 'One JSON file per run is in `runs/` next to this report' + (info.startedAt ? '; `run.json` holds the options and start time' : '') + '. Records are redacted for saved keys and key-shaped text, and nothing was dropped.', '');
  return out.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const dir = args.find(arg => !arg.startsWith('--'));
  if (!dir || args.includes('--help') || args.includes('-h')) { console.error(USAGE); process.exit(dir || args.includes('--help') ? 0 : 2); }
  try {
    const target = join(resolve(dir), 'report.md');
    const text = buildReport(resolve(dir));
    let stat = null;
    try { stat = lstatSync(target); } catch { /* no report yet */ }
    if (stat) {
      if (!stat.isFile()) throw new Error(target + ' is not a regular file, so it is not overwritten.');
      if (!force && readFileSync(target, 'utf8').split('\n', 1)[0].trim() !== REPORT_MARKER) throw new Error(target + ' exists and was not made by this report generator (it does not start with ' + REPORT_MARKER + '), so it is not overwritten. Move it, or pass --force.');
    }
    writeFileSync(target, text);
    console.error('Wrote ' + target);
  } catch (error) { console.error(error.message); process.exit(2); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
