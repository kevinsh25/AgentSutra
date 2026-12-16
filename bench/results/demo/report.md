<!-- agentsutra-bench-report -->

# Benchmark report

> **The demo agent is a script that edits a notes file. It does not read the task and calls no model.** Runs by the demo agent only show that this kit works, including how it records runs that do not pass. They say nothing about any real agent.

**Date:** 2026-12-16 (UTC, from the start of each run)  
**Platform:** linux 6.18.44-fc-v2641, Node v22.23.5, AgentSutra 2.0.0-alpha.1  
**Permission mode:** auto-edit  
**Runs:** 6 (6 tasks, 1 agent)

**This is a small sample:** 6 runs in all, at most 1 per task and agent. Agents give different results from one run to the next, so a table like this cannot say that one agent is better than another. Checks only measure what their tests measure. See docs/benchmarks.md for what a run does and does not show.

## Agents

| Agent | Id | Version as detected | Model | Runs |
| --- | --- | --- | --- | ---: |
| Demo agent | demo | offline | not reported | 6 |

## Task: add-feature

| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| Demo agent | 1 | Finished | Failed \(exit 1\) | No | 4.0 s | unknown | 1 file, +5 -0 | 0 |

## Task: docs-only

| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| Demo agent | 1 | Finished | Failed \(exit 1\) | No | 4.1 s | unknown | 1 file, +5 -0 | 0 |

## Task: misleading-hint

| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| Demo agent | 1 | Finished | Failed \(exit 1\) | No | 3.8 s | unknown | 1 file, +5 -0 | 0 |

## Task: off-by-one

| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| Demo agent | 1 | Finished | Failed \(exit 1\) | No | 4.0 s | unknown | 1 file, +5 -0 | 0 |

## Task: refactor

| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| Demo agent | 1 | Finished | Failed \(exit 1\) | No | 4.0 s | unknown | 1 file, +5 -0 | 0 |

## Task: two-file-bug

| Agent | Run | Outcome | Check | Check files changed | Time | Cost | Change | Approvals asked |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| Demo agent | 1 | Finished | Failed \(exit 1\) | No | 4.2 s | unknown | 1 file, +5 -0 | 0 |

## Totals per agent

Sums over the runs above. A clean pass is a finished run whose original check passed and which left the files the check is made of alone. Cost counts only the runs where the agent reported one. This is not a score.

| Agent | Runs | Passed cleanly | Did not pass cleanly | Unavailable | Changed check files | Total time | Cost (runs reporting it) | Files changed | Lines added | Lines removed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Demo agent | 6 | 0 | 6 | 0 | 0 | 24.2 s | unknown | 6 | 30 | 0 |

## Runs that did not pass

6 runs of 6 did not finish with a passing check or changed the files the check is made of. Each is listed with the reason that was recorded. Text an agent or a check printed is shown in code blocks.

- **`add-feature` / `Demo agent` / run 1**: Finished.

  Check failed with exit code 1. What it printed:

  ```
  not ok 1 - test/text.test.mjs
  ```
- **`docs-only` / `Demo agent` / run 1**: Finished.

  Check failed with exit code 1. What it printed:

  ```
  - README.md does not mention APP_HOST.
  - README.md does not mention APP_PORT.
  - README.md does not mention APP_LOG_LEVEL.
  ```
- **`misleading-hint` / `Demo agent` / run 1**: Finished.

  Check failed with exit code 1. What it printed:

  ```
  not ok 1 - parseDate reads year, month and day
  not ok 2 - daysBetween counts a leap day
  not ok 4 - daysBetween is negative when the dates are the other way round
  ```
- **`off-by-one` / `Demo agent` / run 1**: Finished.

  Check failed with exit code 1. What it printed:

  ```
  not ok 1 - page 1 is the first page
  not ok 2 - the last page may be shorter
  ```
- **`refactor` / `Demo agent` / run 1**: Finished.

  Check failed with exit code 1. What it printed:

  ```
  - src/report.mjs formats a number with .toFixed( in 9 places. Keep one shared helper.
  - src/report.mjs adds up the items with .reduce( in 3 places. Keep it in one place.
  ```
- **`two-file-bug` / `Demo agent` / run 1**: Finished.

  Check failed with exit code 1. What it printed:

  ```
  not ok 6 - reserve refuses and changes nothing when there is not enough
  not ok 7 - an unknown sku has no stock
  ```

## Manual steps

No run needed a person. No approval was answered by hand.

Signing in to an agent, installing it and setting up its keys happen before a run and are not recorded here.

## Raw records

One JSON file per run is in `runs/` next to this report; `run.json` holds the options and start time. Records are redacted for saved keys and key-shaped text, and nothing was dropped.
