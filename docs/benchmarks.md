# Reproducible comparisons

The `bench/` folder holds a small kit for running the same coding tasks with different agents and keeping the raw measurements, including runs that did not work. It uses AgentSutra's own core: each run creates a session in an isolated worktree, waits for the agent to finish, and runs the task's check through the app's check feature ([checks](compare.md)).

**The sample results in `bench/results/demo/` come from the offline demo agent. The demo agent is a script that edits a notes file. It does not read the task and calls no model, so those results only show that the kit works, including how it records runs that do not pass. They say nothing about any real agent.** All six demo runs fail their checks, which is what a script that does not try to solve the task should do.

## What it measures, and what it does not

It measures, for one run of one agent on one task: whether the agent's turn ended or hit the time limit, how long it took, whether the task's check passed, how big the change was, how many approvals the agent asked for, and the tokens and cost if the agent reports them.

It does not measure:

- **Which agent is better.** A run is one sample. Agents give different answers when asked twice, so a table with one run per cell cannot rank anything. Use `--repeat` to see the spread, and read the raw records.
- **Whether the code is right.** A check passes when its program exits with code 0. It is only as good as its tests. A change that passes can still be wrong, and a correct change that the tests do not expect can fail.
- **Quality of the patch.** Style, readability and unrequested changes are not scored. The change size (files, lines added and removed) and the patch digest are recorded so you can read the patches yourself.
- **Cost in general.** Cost is what the agent reports for the run, in the units its service uses. Many agents report none, and then it is recorded as unknown, never as zero. Prices and plans change.
- **Anything about work that needs a person's judgement**, large repositories, or languages other than JavaScript.

## Run it

You need Node 22 or later and Git. There is nothing to install.

```
node bench/run.mjs --agents demo,claude --tasks all --mode auto-edit --out results/my-run [--repeat N]
node bench/report.mjs results/my-run [--force]
```

| Option | Meaning |
| --- | --- |
| `--agents` | Comma-separated agent ids as the app lists them, such as `claude`, `codex`, `gemini`, `opencode`, `demo`. |
| `--tasks` | `all`, or a comma-separated list of folder names under `bench/tasks`. |
| `--mode` | The permission mode of every session: `auto-edit` (the default), `plan`, `full` or `ask`. |
| `--out` | Folder for the records. It must not exist or be empty, or be an earlier output folder of this kit (its `run.json` carries `"kit": "agentsutra-bench"`) that holds no records. Any other folder is refused, so nothing in it is overwritten and runs are not mixed. |
| `--repeat` | Run every task and agent pair this many times, 1 to 20. |
| `--time-limit` | Lower every task's time limit to at most this many seconds. |
| `--allow-approvals` | Needed for `ask` mode. See below. |

For each task and agent the runner copies the task's `project/` folder into a new Git repository in a temporary folder, starts the core in the same process with a temporary data folder, creates a session in an isolated worktree with the task's prompt, and waits. It then measures the change, restores the files the check is made of (see below), runs the check, writes one JSON file, and removes the temporary folders. It stops every agent and removes the temporary folders when it ends, on Ctrl+C, and on SIGTERM and SIGHUP (closing the terminal). Ctrl+C records the run in progress as `interrupted` and then stops. A second Ctrl+C quits at once, but first closes the app, waiting at most 2 seconds, so that commands an agent started do not outlive the runner. Ctrl+C at an approval prompt (`--allow-approvals`) is not an answer: it stops the run as `interrupted` and ends the whole benchmark, like Ctrl+C anywhere else; end of input at the prompt counts as "no".

A runner that is killed hard (SIGKILL, a crash, power loss) cannot clean up. Each temporary folder (`agentsutra-bench-*` in the OS temp folder) holds an `owner.json` with the runner's process id and start time. At start the runner removes such folders whose owner is no longer running (on Linux the start time is compared too, so a reused process id is not mistaken for the owner). It never removes a folder that has no readable `owner.json`, and it does not follow links while removing. Agent programs an earlier runner left running are not stopped.

### The files of the check are protected

Checks run inside the agent's folder, so an agent could make a check pass by editing or deleting the check. Each task's `task.json` therefore lists `protectedPaths`: the files that make up its check (the `test/` folder, `check.mjs`, and for the documentation task also `src/config.mjs`, which the check reads as the reference). Paths the task asks the agent to change (`src/` in the code tasks, `README.md` in the documentation task) are not protected. The check command comes from `task.json`, never from the agent's folder.

After the agent's change has been measured, and before the check runs, the runner compares the protected paths with the starting commit (changed, deleted, replaced by a link, or new files under them), records the paths that differ in `protectedFilesChanged`, restores them from the starting commit and then runs the check. So the check that runs is always the original one. A run with a non-empty `protectedFilesChanged` is never a clean pass, even if the restored check then passes: the report lists it under "Runs that did not pass" with a note, shows it in the "Check files changed" column, and counts it separately in the totals. `filesChanged` and `patchSha256` describe the change as the agent left it, before the restore. A prompt that tells the agent not to edit the tests is still part of each task; this only makes the check independent of whether the agent obeyed.

Records are written one run at a time, so an interrupted benchmark keeps what finished. Nothing is retried: a run that fails is a record, not a gap. An agent that is not installed, or not set up, is recorded as `agent_unavailable` for every task with the reason the app gave.

`--agents` ids that the app does not know are recorded the same way. `demo` is always available.

### Your own agents and keys

The runner finds agents the way the app does: a command on your `PATH` (`claude`, `codex`, `gemini`, ...). Agents that sign in themselves use their own sign-in, so sign in once with the program before the run. The temporary data folder has none of your app settings, so agents that exist only as a model connection saved in the app's Models page, or custom agents added in its settings, are not available to the runner and are recorded as unavailable.

**A real agent runs on your computer with your permissions and may call a paid service.** The check runs code the agent wrote, with no sandbox. Read the task prompts first, start with one task, and watch the first run. `full` mode lets the agent run commands without asking.

Keys: saved app keys, the values of environment variables whose names contain `key`, `token`, `secret` or `password`, and text shaped like a key (`sk-...`, `Bearer ...`, `api_key=...`, and a few other common forms) are replaced with `[key hidden]` in every record, using the same `redact` function the app uses for stored output. This is a best-effort filter. Read a record before you publish it.

Folders: in every string of every record and in `run.json`, the run's temporary folder (which holds the worktree) is replaced by `<work>`, the OS temp folder by `<tmp>`, your home folder by `<home>` and this checkout by `<kit>`. This covers the plain path, both slash directions, `file://` URLs and JSON-escaped text, so a record does not name your user or your machine's layout. Errors are stored as their message, not a stack trace. It does not cover other spellings of a path, such as Windows short (8.3) names, and the `--out` folder you chose is not replaced.

### Manual steps a run may need

- **Signing in and installing** an agent happen before the run. They are not recorded.
- **Approvals.** In `ask` mode, or whenever an agent asks before an edit or command, a run stops until someone answers. The runner refuses `--mode ask` unless you pass `--allow-approvals`. With that flag, each request is shown in the terminal and you answer `y` or `n`; the record then has `approvalsAnsweredByPerson` above zero, and the report lists the run under "Manual steps". The time you spent deciding is recorded as `waitedOnPersonMs` and is not counted against the time limit, but it is inside `durationMs`. Without the flag, a run in any other mode where the agent asks for approval is stopped and recorded as `needs_approval`.
- **Anything else** you do by hand during a run (typing a message, fixing the environment) is not visible to the runner. Write it down next to the records, and say so when you share them.

## What is in a record

Each file in `runs/` is one run.

| Field | Meaning |
| --- | --- |
| `task`, `repeat` | The task folder name, and which repetition this is. |
| `agent.id`, `agent.label` | The id you passed and the name the app shows. |
| `agent.version` | What the app detected by running the program's `--version`; `offline` for the demo agent; null when the agent is not installed. |
| `agent.model` | The model the agent reported, or null if it reported none. |
| `mode` | The permission mode. |
| `startedAt`, `endedAt`, `durationMs` | When the prompt was sent and when the agent's turn ended (ISO time, UTC), and the milliseconds between them. This includes any time spent waiting for a person. It does not include setting up the repository and the app, or running the check. |
| `timeLimitSeconds` | The limit that applied: the task's, or `--time-limit` if lower. |
| `status` | `finished` (the agent ended its turn without an error), `failed` (the turn ended with an error, or the session could not start), `timed_out` (still working after the limit, then stopped), `needs_approval` (stopped at an approval request with no one to answer), `agent_unavailable`, or `interrupted` (Ctrl+C). |
| `check.status` | `passed`, `failed` (exit code other than 0), `error` (could not start or ran past its own limit), `stopped`, or `not_run` (unavailable or interrupted). |
| `check.exitCode`, `check.outputTail` | The check's exit code, and the last 3,000 characters of what it printed. |
| `protectedFilesChanged` | The protected paths from `task.json` that the agent changed, deleted or added under, before they were restored. Empty for a run that left them alone, and for a run whose check did not run. |
| `stopFailed` | True when the agent had still not ended its turn 20 seconds after it was told to stop. The check is then not run (`check.status` is `not_run`), the run is reported as not passed, and the app for that run is closed. |
| `filesChanged`, `linesAdded`, `linesRemoved` | The size of the agent's whole change relative to the starting commit, measured before the check ran. Null when there was no run. |
| `patchSha256` | SHA-256 of that change as a patch (the same bytes the app's "Download patch" makes); null if nothing changed. |
| `inputTokens`, `outputTokens`, `costUsd` | As the agent reported them for the session, or null. Input tokens include cached tokens when the agent counts them that way. |
| `approvalsRequested` | How many approval requests the agent made. |
| `approvalsAnsweredByPerson`, `waitedOnPersonMs` | How many a person answered and how long that took. |
| `error` | The error text, if any, with keys hidden. |
| `platform`, `node`, `appVersion` | Where it ran. |

The check runs even when the agent timed out or failed, because what it left behind is still a result. The check never runs for `agent_unavailable` or `interrupted`, or when `stopFailed` is true (the change would still be moving).

`run.json` holds the options, the start and end time of the whole benchmark, and whether it completed. `node bench/report.mjs DIR` reads the records and writes `report.md` there: which agents and versions ran, the date, platform and mode, a table for each task, totals per agent, every run that did not pass cleanly (including those that changed protected files) with its reason, and the manual steps. It states that the sample is small and does not rank agents. The first line of `report.md` is `<!-- agentsutra-bench-report -->`. An existing `report.md` without that line is not ours and is not overwritten unless you pass `--force`. Text that came from an agent or a check (names, versions, errors, what a check printed) is shown as text: in tables and sentences special characters are escaped, and longer excerpts are in fenced code blocks whose fence is longer than any run of backticks inside, so none of it can become a link, an image or a heading.

## The tasks

Each folder in `bench/tasks/` has a `project/` folder (the files the agent starts with), a `task.json`, and a `solution.patch`.

| Task | Kind |
| --- | --- |
| `off-by-one` | Fix failing tests caused by an off-by-one bug in a pagination helper. |
| `add-feature` | Implement a function whose tests are already written. |
| `refactor` | Remove duplicated code without changing output. The tests pass before and after; the check also counts `.toFixed(` and `.reduce(` in the source. |
| `two-file-bug` | A bug whose fix needs changes in two files (stock handling and the order code that uses it). |
| `misleading-hint` | A failing test, with a comment above nearby code that points at a problem that does not exist. The real bug is elsewhere. |
| `docs-only` | Rewrite a README section so it matches what the code reads. The check compares the README with the code and requires the code to stay unchanged. |

`task.json` fields: `name` (the folder name), `title`, `kind`, `prompt` (sent to the agent as written), `check` (`command` and `args`, run in the session's folder with no shell; `node` keeps it the same on every system), `acceptance` (the written criteria a reader can judge by), `protectedPaths` (the files and folders, relative to the project with forward slashes, that make up the check), and `timeLimitSeconds`. The check must be in the form the app accepts for a project check.

`solution.patch` is a reference solution. The kit's tests apply it to a fresh copy of each project and require the check to fail before and pass after. Agents are never shown it: the runner copies only `project/`.

## Add a task

1. Make `bench/tasks/<name>/project/` with plain files and no dependencies. Use Node's built-in test runner (`node --test`) or a small script such as `check.mjs` that exits 0 on success.
2. Write `task.json` as above, with `protectedPaths` listing everything the check runs or reads that the agent has no business changing, and nothing the task asks the agent to edit. Do not use the word "fail" in the prompt if you want the demo agent to run it: the demo agent raises an error on that word.
3. Write the fix, then save it as `solution.patch`: in a copy of `project/` that is a Git repository, run `git diff --no-color > solution.patch`. Use LF line endings. `bench/.gitattributes` keeps them on Windows.
4. Run `node --test test/bench.test.mjs`. It lists every task and checks that its check fails on the untouched project and passes with the patch.

Keep the check honest: if an agent could pass it without doing the work, or fail it while doing the work, change the check. The refactor and documentation checks also compare a hash of the files the agent must not edit, so they notice a changed test or changed code even without the runner's restore.

## Limits

- **Small sample.** Six small tasks, usually one run each. Differences between agents in such a table are well inside the run-to-run variation. Repeat runs, and report all of them.
- **Variance.** The same agent on the same task can pass once and fail once. The time of day, the service's load and model changes also move results.
- **Cost depends on the service.** Tokens and cost are what the agent reports. Plans with a fixed price, cached tokens and discounts can make the number mean different things for different agents. Unknown is recorded as unknown.
- **Checks are only as good as their tests.** They run inside the agent's folder. The runner restores the protected files from the starting commit before it runs the check and flags runs that changed them, so editing or deleting a check cannot make a run pass. It cannot see everything: an agent could still affect the check through something that is not listed in `protectedPaths`, such as files outside the folder, and the check runs with no sandbox. Read the patches of runs that passed.
- **The tasks are small and public.** An agent may have seen similar code. They say nothing about large projects.
- **One machine.** Results depend on the machine, the Node and Git versions, and the agent's version, which the report states.
- **The demo agent proves the kit, not any agent.** The published sample in `bench/results/demo/` is one run on one machine on the date in its report.
