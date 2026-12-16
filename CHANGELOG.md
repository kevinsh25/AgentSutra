# Changelog

## 2.0.0-alpha.1 — unreleased

AgentSutra becomes an app for running coding agents, not only a manager for their MCP servers.

### Added

- `agentsutra ui`: a local web app that runs Claude Code, Codex, Gemini CLI, opencode, Goose, Hermes and any Agent Client Protocol agent from one window, with streaming transcripts, plans, tool output, Stop and queued follow-ups.
- Comparison runs: one prompt to several agents, each in its own Git worktree, shown side by side.
- Worktree isolation per session, with a changes panel to review diffs, commit, merge and discard.
- Four permission modes mapped onto each agent, with approvals that show the proposed edit as a diff.
- MCP servers from one manifest, shared with every agent session through the existing launcher.
- Automations that start a session on an interval or at a daily time.
- Sutra, a built-in agent for the Claude API or any OpenAI-compatible endpoint, with file, search and shell tools, MCP tools, memory and skills.
- Model connections under **Models**: a catalogue of about fifty services (model makers, gateways, hosted open models, cloud platforms, Chinese services and local servers), each usable with your own key as its own agent. Keys can be saved in `secrets.json` with owner-only permissions or read from an environment variable.
- A project dashboard: sessions grouped by what is running, what needs approval and what is ready to review, with the disk space each worktree uses and cleanup for merged worktrees and leftover folders.
- A desktop app (`desktop/`, Electron) with a tray item, an approval badge, single-instance handling and unsigned installers for macOS, Windows and Linux built by a manual workflow.
- Desktop: **Check for Updates…** compares the running version with the latest GitHub release and offers its release page. It makes no request unless asked; an opt-in setting checks once a day at start-up. Nothing is installed automatically.
- Desktop: the build workflow and config sign and notarise when the standard electron-builder secrets are added, and build unsigned as before when they are not. This path is untested until real certificates exist.
- An installable web app manifest, and opt-in notifications when a session needs approval or finishes in the background.
- Project checks: set one program with fixed arguments per project and the app runs it in each candidate's worktree, by hand or, if you turn that on, automatically after a clean turn, and shows passed, failed or stopped with the output. It runs a program on your computer without a sandbox; see [the guide](docs/compare.md).
- Picking one candidate in a comparison, as a saved preference that applies nothing.
- Hand-off: a new session in a new worktree at the original base commit with a candidate's whole change applied and left uncommitted, for the same or another agent.
- Patch download and a review brief with a SHA-256 digest of the patch bytes, which leaves out the prompt, file names and transcript.
- An offline demo agent (`--demo`) and an offline test suite covering the server, the agent drivers and the built-in agent.
- A review loop in the Changes panel ([guide](docs/review.md)): comment on lines of a diff and send the comments to the agent as one message; **Publish branch…** commits, pushes the session's own branch to the project's remote and opens the page where you create the pull request; and a read-only view of that pull request's checks and reviews, tied to the head commit, through the `gh` program. Failing checks and review comments can be sent to the agent once you have seen the message, quoted and marked as other people's text. Missing checks are shown as "none reported", never as passing. The app writes nothing to GitHub and never force-pushes.
- Search across every session (Ctrl+K, Cmd+K on a Mac) and export of a session as Markdown ([guide](docs/sessions.md)). Saved keys and the default key variables are hidden in both.
- Long conversations with the built-in agent are summarised when the context window fills, with the summary shown in the transcript. The window size can be set per connection.
- Files and images can be attached to a message for the built-in agent, up to 3.75 MB per image.
- Codex asks before edits and commands. When the installed Codex has an app-server, AgentSutra keeps one `codex app-server` process per session and shows its approval requests like those of other agents, with diffs for patches ([guide](docs/agents.md)). A Codex without an app-server keeps using `codex exec` for *Plan only* and *Full access*; *Ask first* and *Auto-edit* stop with an explanation instead of running without asking.
- Claude Code or Codex on a saved model connection, for services with a compatible endpoint. It is off for every connection until you turn it on, because it hands that connection's key to the program. The commands that program runs do not inherit the key (on Windows this holds for Codex only), key text in such a session's output is hidden before it is stored, and Codex uses a provider name of its own per session so a table in `~/.codex/config.toml` cannot add headers to the requests ([guide](docs/models.md#running-claude-code-or-codex-on-a-connection)).
- Sub-agents for the built-in agent: a `task` tool gives a self-contained piece of work to a fresh copy of the agent, three at a time, read-only unless given every tool. At most eight start per turn, counted before any prompt is shown. Their edits and commands go through the same approval prompts, and each prompt names the sub-agent. A conversation keeps the API format it started with ([guide](docs/sutra.md)).
- A Commands panel in each session: type a command line and it runs in the session's folder through your shell, with live output, exit status, Stop and the last 20 commands kept. It is not a terminal: there is no input and no TTY. Saved keys are hidden in output and history, the arrow keys recall only commands run since the app started, and a command is stopped after 60 minutes. Commit, merge, publish, hand-off, checks and dashboard clean-up wait for a running command ([guide](docs/commands.md)).
- Reaching the app from a phone or another computer ([guide](docs/remote.md)): `--remote` with either a tunnel you already run (`--public-host`) or your own certificate. A device is paired with a one-time code made at the computer, and can read sessions, answer approvals one at a time, send messages and stop an agent. It cannot start sessions, change settings, see keys, folders or commands, or give a permission that lasts.
- Automations that run without the window ([guide](docs/automations.md)): `agentsutra serve` runs the app with no browser, `agentsutra service install` starts it at login (systemd user unit, launchd agent or Task Scheduler task), and `agentsutra link` prints the private link of the running instance. Schedules can be five-field cron expressions in local time, aware of daylight saving. Each automation can catch up once after the app was closed or the computer slept, keeps a history of its last 50 runs, and has guards: most runs per day, no overlap with its previous run, and daily and monthly spending limits counted from reported cost. A cron schedule may not run more often than every five minutes. The data folder is locked by the running app, so a second copy on the same folder is refused instead of starting on another port; `serve` exits with code 75 when the port or the folder is taken, and the systemd unit does not restart on that code. Service files are written only from values checked for control characters, and `service install` and `uninstall` touch only files that carry AgentSutra's marker unless `--force` is given.
- A usage summary on the dashboard and `GET /api/usage`: sessions, tokens and reported cost by day, agent and project, with how many sessions reported no cost.
- `catalogue preview|import|undo|diff` ([guide](docs/catalogue.md)): read what the original Go service stored, add its servers to a shared manifest switched off, with a timestamped backup, an atomic write and an undo, and show which entries `export` would add or change in an existing client settings file. Secret values in the Go service's `.env` files are never read into output or copied; only variable names are.
- A benchmark kit in `bench/` ([guide](docs/benchmarks.md)): six small tasks with acceptance checks and reference solutions, a runner that records every run including failed, timed-out and interrupted ones, and a report that lists what did not pass and makes no ranking. The sample results come from the offline demo agent and say nothing about any real agent. Each task lists the files of its check; the runner restores them from the starting commit before the check runs, and a run whose agent changed them is flagged instead of counted as a pass. Records replace the temp, home and checkout folders with placeholders and store error messages without stacks. `--out` refuses a folder with other content, and `report.md` is not overwritten unless it is the report generator's own or `--force` is given. Ctrl+C, also at an approval prompt, records the run as interrupted and stops; a second press closes the app and quits. SIGTERM and SIGHUP clean up, and folders left by a killed runner are removed at the next start. A run whose agent has not stopped after 20 seconds skips its check. The report shows agent and check text escaped or in fenced blocks.
- Pull requests from the app ([guide](docs/review.md)): **Create pull request…** and **Merge pull request…** in the Changes panel, through your own `gh` sign-in, each after showing what will be sent. **Follow-up** for a session sends failing checks and new review comments to the agent by itself for a limited number of rounds, and pushes the branch afterwards only if you turn that on; that push never commits and is refused for changes to CI files, hooks or saved keys. A merge that GitHub only queued is shown as not merged yet.
- Checkpoints ([guide](docs/checkpoints.md)): the session's files are saved before each message. A turn shows what it changed, the files can be put back to before a message, and a restore can be undone. Branches, commits and staged files are not touched, and ignored files are neither saved nor restored. Files are saved as their exact bytes, and saving and restoring run no hook, filter or other program named in the repository's Git config.
- A **Files** panel, a read-only tree and viewer of the session's folder, and a **Terminal** panel, a real shell there, on macOS and Linux ([guide](docs/terminal.md)). Neither is offered to a paired device. What a program prints cannot make the terminal type, and file reads cannot be redirected out of the folder by swapping a link or a pipe in. xterm.js is included under its MIT licence ([notices](THIRD_PARTY_NOTICES.md)).
- Automation triggers besides a schedule ([guide](docs/automations.md)): a signed webhook at `/hooks/<id>`, a new GitHub issue with a label, and failed checks on a branch. Every guard that applies to a schedule applies to them, and what a trigger brings is quoted to the agent as outside text. Webhook calls are size- and time-limited and replays are ignored; the app's own signature covers a timestamp (`X-AgentSutra-Timestamp`). These triggers default to at most 24 runs a day, and a failed-check automation does not start again for a commit its own session made.
- **From an issue** on the New session page ([guide](docs/issues.md)): list open issues from GitHub (through `gh`), Linear or Jira (with your own key) and put one into the prompt box, below what you typed, as quoted outside text.
- Team runs ([guide](docs/team.md)): a lead agent gets six tools to start, watch and read worker sessions, each in its own worktree, within limits on workers at a time, workers in total, messages to workers, an optional spending cap and the workers' permission mode. A team ends by itself when the lead is idle and no worker is left running.
- Saved keys can be kept in the system keychain instead of `secrets.json` ([guide](docs/keys.md)): the macOS keychain, the Linux keyring through `secret-tool`, or Windows account encryption.
- A command palette in the search box: type `>` for actions on the open session. Dictation into the message box, off until turned on under Settings.
- Packaging ([guide](docs/install.md)): the npm package is ready to publish (`npx agentsutra`), with a Homebrew formula, winget manifests and two hand-started workflows. A signed desktop build can download an update, verify its signer and version, and install it when you agree. Nothing has been published or signed yet.
- An optional container sandbox per project ([guide](docs/sandbox.md)): the project's check, the Commands panel and the built-in agent's shell tool run in a container made with your own `docker` or `podman`, from an image already on your computer, with the network off by default. If the container cannot start, the command is refused and never run on the computer. A folder whose name the engine could misread as mount options is refused, and as root the sandbox runs only when you tick "Run as root in the container".
- **Import a session** for Claude Code and Codex ([guide](docs/sessions.md)): the list reads the agent's own saved files, and an imported conversation continues through the agent's own resume when the program is installed and the folder is inside the project. Otherwise it is history only. The old transcript is never pasted into a prompt. Conversations with the same id in different folders are told apart, the list says how many could not be read, and cost recorded in a file counts only for the conversation it is resumed into.
- **Send now** and **Stop and send** on a queued message, and Ctrl or Cmd+Enter in the message box while the agent works. The built-in agent reads the message at its next step, attachments included; every other agent, Claude Code included, is stopped and sent the message as the next turn. Only a message you typed can be sent ahead, and not from a paired device.
- A setup command per project ([guide](docs/setup.md)): one program that runs in every new worktree, hand-off and team worker before the agent's first message, with its output at the top of the session and a choice to run it again or continue when it does not finish.
- Project actions ([guide](docs/actions.md)): up to 12 named programs run in a session's folder with one click. An action that keeps running gets a free loopback `PORT` and a link in the session.

### Changed

- A queued message that starts to run now moves to the place in the transcript where it was sent.
- Git commands the app runs no longer look for a repository in a session's folder. They use the one recorded when the project was added or the worktree was made, with hooks, `fsmonitor`, signing, the pager, the editor, external diff and submodule recursion switched off. Before this, a sandboxed command or an agent could plant a Git folder and have the app's own diff run a program on your computer.
- As a result, Commit, Merge and Publish run no Git hooks and make unsigned commits, and Publish refuses a repository whose own config sets `receivepack`, `uploadpack`, `vcs`, `gitProxy` or `protocol.*`.
- A project that was not a Git repository when added stays that way; remove it and add it again after `git init`. A worktree whose `.git` no longer points into the project's repository is shown as not Git, with the reason.
- The built-in agent's file tools and ACP agents' file writes refuse paths inside `.git`. `gh` runs from an empty folder.
- `package.json` names the project and its `start`, `demo` and `test` scripts. There are still no dependencies.
- The MCP manifest commands are unchanged. The Studio task board from 1.2.0-beta.1 is still started with `agentsutra studio` and is separate from the app, which now has its checks, picks, hand-offs and review briefs.
- In the desktop app, exported MCP settings tell the launcher to run as Node, for all ten export targets.

### Fixed

- The check settings dialog did not open, because of a bare `<` in its help text. A message that was still queued when the app closed is shown as not sent after a restart.
- On Windows, deleting or discarding a session whose agent had just been stopped could leave its worktree folder behind, because the agent's process was still using it. Stopping an agent now ends everything it started, and the app waits for it to go before removing the folder. The app's tests pass on Windows and are required in CI.
- The desktop package left out `login-path.mjs`, which `main.mjs` imports, so a packaged app could not start.
- An agent that speaks the Agent Client Protocol and lists its "always allow" option first no longer turns a plain **Allow** into a permission that lasts. Options are chosen by kind, and an agent that offers no one-time option is answered only by an explicit **Always allow**.
- A setup script of the Go catalogue (`mcp_orchestrator/scripts/configure_remaining_servers.sh`) contained what look like two real API keys and part of a third. They are replaced with placeholders. They remain in the Git history, so they must be revoked where they were issued.
- On Windows, system tools (`cmd.exe`, `taskkill`) are started by full path and a program that is not on `PATH` is no longer looked for in the session's folder. A `.cmd` program is refused arguments that `cmd.exe` would misread. A shell command from the built-in agent that starts and ends with a quote now reaches `cmd.exe` whole. Untested on a real Windows desktop beyond the test suite in CI.
- In *Plan only* mode the built-in agent can no longer save memory notes.
- Twelve compiler warnings in the macOS catalogue app. Eight about concurrency remain and need a Mac to fix safely.

### Known limitations

No model service in the catalogue has been called live. Claude Code has been run end to end against the real tool. Codex's approval protocol was checked against the real Codex 0.178.0 with a local stand-in for the model and no account. The built-in agent, sub-agents, summaries and attachments are tested against local stand-ins of the two API formats. The other agent presets are untested. Remote access is tested by sending requests as a tunnel would; no real tunnel or phone has been used. The background service files for macOS and Windows are generated and tested as text and have never been loaded on those systems, and the systemd unit has not been started. Publishing a branch and reading pull request status are tested against a local Git remote and a stand-in for the `gh` program. The desktop installers are unsigned until signing secrets are added, and only the Linux build has been started. See the README for the full list.

## [1.2.0-beta.1](releases/v1.2.0-beta.1.md) — 2026-12-14

- Added a loopback Studio with an offline example, a searchable task board, parallel Git worktrees, project notes and optional project checks.
- Added patch comparison, saved selections, handoffs between agents, copyable review briefs with SHA-256 digests and opt-in Ollama review.
- Added five CLI launch profiles and custom commands. Added MCP export formats for Claude Code, Gemini CLI, Antigravity, OpenCode, Hermes, Kiro and Zed.
- Added a JSON Schema and tests for fragmented discovery replies, private session access, worktree isolation, browser workflows and mobile layout.
- Real agent runs require separately installed tools and trusted code. Read the [Studio guide](docs/studio.md) before use.

## [1.1.0-beta.1](releases/v1.1.0-beta.1.md) — 2026-12-14

### Added

- A dependency-free Node.js CLI for shared local MCP server definitions, selective environment forwarding and exports for Codex, Claude Desktop and VS Code.
- Paginated tool discovery with modern per-request metadata and fallback to earlier MCP handshakes.
- Two local demo processes, regression tests and GitHub Actions checks for the CLI, Go backend and Swift package.
- MIT licensing, installation instructions, a contribution guide, issue forms and a roadmap.

### Changed

- The optional Go services bind to loopback. The UI receives empty environment maps. Server state no longer duplicates environment values. Existing state files are not retroactively changed.
- Go proxy discovery resolves the current user's home directory. The build script builds the entire proxy package and works outside the repository root.
- The desktop minimum is macOS 14.5. The installation path no longer rewrites Claude Desktop preferences or removes existing server checkout directories.
- Users of earlier builds must review old client entries. See the [migration guide](CLIENT_INSTALLATION_GUIDE.md#migration-and-rollback).

### Known limitations

Discovery only lists tools. Actual tool behaviour depends on the client, server and account. The portable CLI handles local stdio servers. The Go catalogue and portable manifest are separate. The SwiftUI app is available as source, with no signed installer.
