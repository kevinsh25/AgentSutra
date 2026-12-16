# Automations

An automation hands an agent a recurring job. Each run starts a fresh session that you can review like any other. Open **Automations** in the sidebar to make one.

Automations run only while AgentSutra is running. To keep it running without a window, see [Running in the background](#running-in-the-background).

## Schedules

There are three kinds. The first two are unchanged from earlier versions.

- **At a set time.** A time of day, optionally on chosen weekdays.
- **On an interval.** Every 5 minutes up to every 30 days, counted from the last run.
- **Cron expression.** Five fields: minute, hour, day of month, month, day of week. Runs must be at least 5 minutes apart, the same minimum as the interval schedule: `*/2 * * * *` is refused, and so is `0,3 9 * * *` (two runs three minutes apart). If you need that, make two automations.

When you edit the schedule, the form shows the next three run times in words, worked out by the same code that will schedule them. A schedule that cannot be used shows what is wrong instead.

### Cron expressions

| Expression | Runs |
| --- | --- |
| `30 9 * * mon-fri` | 09:30 on weekdays |
| `*/15 * * * *` | every 15 minutes |
| `0 */4 * * *` | at minute 0 of every fourth hour |
| `0 9,17 * * *` | 09:00 and 17:00 every day |
| `0 8 1 * *` | 08:00 on the first of each month |
| `0 6 * jan-mar sun` | 06:00 on Sundays from January to March |
| `0-30/10 12 * * *` | 12:00, 12:10, 12:20 and 12:30 |

- Each field accepts `*`, a number, a list (`1,15`), a range (`1-5`), and a step (`*/10`, `0-30/10`). A step needs `*` or a range in front of it. A range cannot run backwards, so write `nov-dec,jan-feb` rather than `nov-feb`.
- Months and weekdays can be written as names (`jan`, `january`, `mon`, `monday`, in any case). Sunday is `0` or `7`.
- No seconds and no `@reboot`, `@daily` or other `@` words. Not supported: `L`, `W`, `#`, `?`.
- When both day of month and day of week are set (neither starts with `*`), a day matches if **either** matches, as in classic cron: `0 0 13 * 5` runs on every Friday and on the 13th. If one of them starts with `*` (including `*/2`), both must match.
- A schedule that can never happen, such as `0 0 31 2 *`, is refused.

Times are the computer's local time. A change of time zone is noticed only when the next run time is next worked out (after a run, an edit or a restart), so the first run after the change can come at the old zone's time. When the clocks change:

- A time that does not exist (the hour skipped in spring) is skipped for that day. It is not moved to the next valid minute.
- A time that happens twice (the repeated hour in autumn) runs once, at its first occurrence.

## Missed runs

Per automation, **If runs were missed while the app was closed**:

- **Skip them** (the default, and how it worked before). Nothing runs for the time the app was closed.
- **Run once when the app starts.** If at least one scheduled run was missed, one run starts when AgentSutra next starts. It is never more than one, however many were missed. The guards below still apply to it. The schedule then carries on from the start time.

A paused automation is never caught up. The app knows a run was missed because the time of the next run is saved with the automation.

The same applies while the app keeps running but the computer sleeps. A run that was due more than about a minute ago when the app wakes up is a missed run, not a scheduled one: with **Skip them** nothing starts and the schedule carries on from now; with **Run once** one run starts, marked **Catch-up**.

Turning an automation back on works out its next run from that moment, so it never starts at once because of a time that passed while it was off. If the computer's clock is set back, interval runs are delayed by the same amount, because they count from the last run. Times of day and cron schedules are not affected.

## Run history

Each automation keeps its last 50 runs, and separately its last 20 held-back lines. Open **Run history** on its card to see, for each run:

- when it started and why: **Schedule**, **Catch-up** or **Manual** (Run now);
- the session it started, with a link, and how that session ended: finished, failed, stopped, or still running. If the session was deleted, the entry says so;
- its cost, when the agent reported one. Otherwise the entry says "cost not reported".

A run that was held back by a guard is listed as "Not started" with the reason. Consecutive holds are shown as one line with the latest reason and a count, whatever the reasons were, and they have a list of their own, so they never push a real run out. A session that could not be created (for example, the project folder is gone) is listed with the error. If the app stopped between writing a run down and creating its session, the entry says "Did not start" the next time the app starts and does not count as a run.

"Stopped" means you stopped the session, or the app closed while it was working.

## Guards for unattended work

Per automation:

- **Most runs per day.** Scheduled and catch-up runs count, from the sessions they started today (not from the run history), up to 1000. Once the number is reached, further runs that day are held back. The day is the computer's calendar day. Empty means no limit.
- **Do not start while the previous run is still working.** On by default. A previous run that is waiting for your approval counts as still working, so an automation in the "Ask first" mode that is waiting on you does not pile up more sessions.

For all automations, in **Settings, Spending limits for automations**: a limit per day and a limit per month, in US dollars (at least $0.01; leave it empty for no limit). When a limit is reached, automations do not start new sessions, the reason is written in each automation's history, and the Automations page says so at the top.

What the limits do not do:

- **They never block a person.** A session you start yourself, and **Run now** on an automation, always start. Run now runs are not counted against "most runs per day" either.
- **They never stop a running session.** The limit is checked when an automation is about to start a session. A session that is running keeps running and may cost more than the limit.
- **They count only reported cost.** Many agents and services do not report cost at all, and those sessions add nothing to the total. The Automations page and the dashboard show how many sessions reported no cost. If your agents report nothing, a spending limit never triggers. The most runs per day guard works whatever is reported.
- **They count every session, including ones you start by hand.** A session you start yourself is never blocked, but its cost is part of the total that holds scheduled runs back.
- **They add up what sessions have used so far**, per session, and a session counts on the day it was created. A session that keeps working past midnight is counted on its first day. Deleting a session removes its cost from the totals.
- The currency is whatever the agents report, which today is US dollars.

Only you can change automations and limits: they are created and edited through the pages of the app in your own browser, behind the private link. Agents have no way to do it, and a paired phone or tablet cannot see or change them.

Permission modes for automation sessions are exactly what you chose in the automation.

## Usage

The dashboard has a **Usage** section for today, the last 7 days and the last 30 days: sessions, tokens in and out, and reported cost, with the number of sessions that reported no cost. Opening "By agent and project" breaks the last 30 days down. These numbers come from each session's saved details; no transcript is read.

The same data is available as `GET /api/usage?days=N` (1 to 366, default 30): `perDay`, `agents`, `projects`, `total` and `periods` (each with `sessions`, `inputTokens`, `outputTokens`, `costUsd` and `noCost`), plus the `limits` and what has been `spent` today and this month. It needs the private link's cookie like every other route.

## Running in the background

```
node agentsutra.mjs serve --port 4517
```

`serve` starts the same server as `ui` with no browser and no window, prints the private link once, and keeps running until you stop it. `--no-link` leaves the link out of the output (the service below uses it, so the link never lands in a log).

### One server per data folder

A server takes a lock (`instance.lock` in the data folder, with its process id) before it starts. A second `serve` or `ui` on the same folder is refused with a message that names the first process and says to use `agentsutra link`; it does not start on another port, because two servers would run every automation twice. A lock left by a process that is gone is replaced. If the process named is not AgentSutra, delete the file. This also means the desktop app and `agentsutra ui` cannot share one data folder: the second to start shows or prints the message. The lock is released when the server closes.

### Exit codes of `serve` and `ui`

`75` means the port is in use, or another instance holds the data folder; `1` is any other failure. The systemd unit does not restart on 75 and stops retrying after five starts in five minutes. launchd and Task Scheduler have no exit-code exception: on macOS a failed `serve` is retried every 10 seconds and on Windows every minute (up to 999 times) until you fix the port or run `service uninstall`.

### Getting the link of a background instance

The link changes every time the server starts. A running server writes its port and token to `instance.json` in the data folder (`~/.agentsutra` unless `AGENTSUTRA_HOME` is set), and:

```
node agentsutra.mjs link
```

prints the link from it. `link` refuses if the process that wrote the file is no longer running, and deletes the stale file (never a file a new instance has just written). If the file cannot be written when the server starts, the server does not start. Use `--home DIR` for another data folder.

**Treat `instance.json` as a secret.** Whoever can read it can open AgentSutra as you, and AgentSutra can run commands as you. It is written with mode 0600 (readable by your user only on Linux and macOS; Windows does not apply that mode, so it relies on the folder's access rights, so on Windows AgentSutra refuses to write it when the data folder is outside your user profile (or temp folder) unless you pass `--allow-shared-home`; that check is written for Windows but has not been run on it), it is removed when the server exits cleanly, and only by the instance that wrote it, and AgentSutra never logs its contents. Do not copy it, commit it or back it up to a shared place. A crash leaves it behind until the next `link` or the next start replaces it. A process id that has been reused by an unrelated program would make `link` print a link that does not work; it does not make it print anything that someone else could use.

### Starting at login

```
node agentsutra.mjs service print   [--port N]
node agentsutra.mjs service install [--port N] [--enable]
node agentsutra.mjs service status
node agentsutra.mjs service uninstall
```

The service is per user, never system-wide and never elevated. It runs the Node binary that ran the command and the absolute path of `agentsutra.mjs`, on a fixed port (default 4517), and starts it again 10 seconds after it fails (systemd: not for exit code 75, and not after five failed starts in five minutes). When systemd stops it, the server gets SIGTERM first and has 30 seconds to stop its agents and commands (`KillMode=mixed`). If you move AgentSutra or upgrade Node to a different path, run `install` again.

- `print` writes the file to the screen and changes nothing.
- `install` writes the file, then tells you the exact command that turns it on. It runs that command only if you pass `--enable` (on macOS it first runs `launchctl bootout`, so installing a second time works). It refuses to overwrite a file or task that AgentSutra did not make; `--force` overrides that.
- `status` shows whether the file exists and asks the system whether it is enabled and running.
- `uninstall` turns the service off, then deletes the file. Every generated file has a line "Generated by AgentSutra"; if the file is missing, or lacks that line, nothing is run and nothing is deleted (`--force` overrides). On Windows there is no file to read back, so the registered task is asked for its XML and must carry the same words in its description. Whether `schtasks /Query /XML` returns the description unchanged has not been run on Windows.

Nothing secret goes into the file. It holds paths, the port, and your current `PATH` (and `--home` if you set `AGENTSUTRA_HOME`), so that agents installed in your own folders are found. Relative and empty `PATH` entries are left out, since a relative entry would run programs from whatever folder the service starts in, and `service install` and `print` refuse a `PATH` or path with control characters (such as a new line). On Windows a path with a `%` in it is refused, because Task Scheduler would expand it. The private link is not in it. Because the port is fixed, a second copy of the app, or anything else on that port, makes the service fail and retry; pick another with `--port`.

| System | File | Turned on with |
| --- | --- | --- |
| Linux | `~/.config/systemd/user/agentsutra.service` (or under `$XDG_CONFIG_HOME`) | `systemctl --user enable --now agentsutra.service` |
| macOS | `~/Library/LaunchAgents/agentsutra.serve.plist`, log in `~/Library/Logs/agentsutra.log` | `launchctl bootstrap gui/<your user id> <the file>` |
| Windows | `agentsutra-task.xml` in the data folder, task name `AgentSutra` | `schtasks /Create /TN AgentSutra /XML <the file> /F`, then `schtasks /Run /TN AgentSutra` |

On Linux a user service starts at login. To have it start at boot without logging in, run `loginctl enable-linger` yourself; AgentSutra does not. On Windows the task starts at logon with your normal rights; it may show a console window while it runs.

### What has and has not been tested

- The three unit files are produced by plain functions and covered by tests (quoting of paths with spaces, no secrets, restart settings). The tests are written to pass on Linux, macOS and Windows but were run on Linux only. They check the text, not that the system accepts it.
- `serve`, `link` and the instance file are run for real by the tests.
- The Linux install path was run for real in the development environment up to writing and removing the file; `systemctl --user` was not available there (no user session bus), so enabling, starting and the restart behaviour of the systemd unit were **not** run.
- The macOS launchd agent and the Windows task were **not run on a Mac or a Windows computer**. Their files are generated from the documented formats, but nobody has loaded them yet. If one is rejected, `service print` shows what was generated and an issue with the error message is the most useful report.
