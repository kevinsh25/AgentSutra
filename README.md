# AgentSutra

[![AgentSutra CI](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml)
[![MIT licence](https://img.shields.io/badge/license-MIT-128272)](LICENSE)

**A visual workspace for running and comparing coding agents.** AgentSutra is a local, open-source app that drives Claude Code, Codex, Gemini CLI and any agent that speaks the Agent Client Protocol from one window. Each session can work in its own Git worktree, you approve edits from a diff, and you merge the result you like. MCP servers are one integration inside it, shared with every agent.

It runs on your machine with Node.js 22 or newer. There is nothing to install besides the agents you already use: no package dependencies, no build step, no account and no telemetry.

![Three agents working on the same task in separate worktrees, shown in three columns with a merge button under each.](docs/compare.png)

*The screenshots use the offline demo agent that ships with the project, so you can reproduce them without an account.*

## Start

```sh
git clone https://github.com/kevinsh25/AgentSutra.git
cd AgentSutra
node agentsutra.mjs ui
```

The command prints a private link and opens it in your browser. Add a project folder, pick an agent, describe the task.

No agent installed yet? `node agentsutra.mjs ui --demo` adds a scripted offline agent that streams, plans, asks for approval and edits a notes file, so you can see everything work first.

Prefer a window of its own? The same app runs as a [desktop app](#desktop-app) with a tray icon and system notifications.

## What it does

- **A project dashboard.** One page shows what is running, what is waiting for your approval, what is ready to review, and how much disk space each worktree uses, with cleanup for the ones you no longer need.
- **One window for every agent.** Claude Code, Codex, Gemini CLI, opencode, Goose and Hermes are detected on your `PATH`. Any other ACP agent can be added with its command. Each uses its own login and its own subscription or key.
- **Compare agents on the same task.** Pick several agents and send one prompt. Each works in a separate worktree and branch. Read the results in columns and merge the one you prefer.
- **Worktrees by default.** A session gets a private branch and folder, so parallel agents never share files and your checkout stays untouched until you merge. Commit, merge and discard from the app.
- **Approvals with diffs.** In *Ask first* mode an edit or command waits for you, with the proposed change shown as a diff. *Auto-edit*, *Plan only* and *Full access* are one click away, and you can change mode mid-session.
- **A live transcript.** Streaming replies, collapsed thinking, plans that tick off, tool calls with their output, a Stop button, and follow-ups that queue while the agent works.
- **Shared MCP servers.** Define your Model Context Protocol servers once. Every agent session gets them through a launcher that reads secrets from your environment, so keys never enter a settings file.
- **Notifications.** Opt in under Settings to be told when a session needs approval, or finishes while you are looking elsewhere. Nothing asks for permission until you turn it on.
- **Automations.** Run a prompt on a schedule, every few minutes or daily at a set time, while the app is open. Each run is a normal session you can read and continue.
- **A built-in agent.** *Sutra* needs no other CLI. It calls the Claude API, or any OpenAI-compatible endpoint such as a local Ollama server, with file, search and shell tools, MCP tools, saved memory and skills.
- **Yours to inspect.** Sessions are plain JSON files in `~/.agentsutra`. The server listens on loopback only and requires the launch token.

![A session with a plan, tool calls and the approved edit on the left, and the changes panel with a diff and merge button on the right.](docs/session.png)

## Dashboard

![The dashboard: one session waiting for approval, a board of sessions by state, and the disk space used by worktrees.](docs/dashboard.png)

The dashboard opens first once you have sessions. Sessions are sorted into *Working*, *Needs you*, *Ready to review*, *Failed* and *Done*. A comparison run is one card. Below the board, each worktree is listed with its branch, its unsaved changes and its size, and can be discarded from there.

Two cleanup buttons remove merged worktrees and leftover folders. They only ever delete inside AgentSutra's own worktrees folder, never touch a session that is running or waiting, and skip a merged worktree that has changes made after the merge. See [the dashboard guide](docs/dashboard.md).

## Agents

| Agent | How it connects | Approvals | Status |
| --- | --- | --- | --- |
| Claude Code | `claude` stream-JSON protocol | Per tool, with diffs | Tested against the real CLI (2.1): turns, approvals, resume, stop |
| Codex | `codex exec --json`, one process per turn | Codex's own sandbox. It cannot ask in this mode | Tested against a scripted stand-in. Flags checked against Codex 0.177. Not yet run with a signed-in account |
| Gemini CLI | Agent Client Protocol (`gemini --acp`) | Per tool | Handshake checked against Gemini CLI 0.73. Full turns tested with the demo ACP agent only |
| opencode, Goose, Hermes | Agent Client Protocol | Per tool | Presets, not yet run against the real tools |
| Any ACP agent | Your command | Per tool | Add it under **Agents** |
| Sutra (built in) | Claude API or an OpenAI-compatible API | Per tool, with diffs | Tested against local API stand-ins. Not yet run against a live API |

If a preset does not work with your version of a tool, please [open an issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose) with the version number.

### Permission modes

| Mode | Claude Code and Sutra | Codex | ACP agents |
| --- | --- | --- | --- |
| Ask first | Asks before edits and commands | Writes inside the workspace only | Asks whenever the agent requests permission |
| Auto-edit | Edits freely, asks before commands | Writes inside the workspace only | Switches the agent to its own auto-edit mode when it has one |
| Plan only | Read-only planning | Read-only sandbox | Switches the agent to its own plan mode when it has one |
| Full access | No prompts | No sandbox and no prompts | Every permission request is approved for you |

### The built-in agent

Sutra reads its credentials from your environment and never stores them.

```sh
ant auth login            # or: export ANTHROPIC_API_KEY=...
node agentsutra.mjs ui
```

With the Claude API it uses `claude-opus-5-5` by default, with adaptive thinking and prompt caching. On the first-party API it also turns on server-side refusal fallbacks, so a request the model declines can be retried by the API on another model. Change the model, or switch to an OpenAI-compatible endpoint with a base URL, under **Agents → Sutra**.

Notes saved with its `remember` tool go to `~/.agentsutra/memory.md`. Skills are folders with a `SKILL.md`, read from `~/.agentsutra/skills`, `.agentsutra/skills` and `.claude/skills` in the project. A project's `AGENTS.md` or `CLAUDE.md` is included in its instructions.

## Desktop app

The desktop app is the same interface in its own window, built with Electron. It adds a tray or menu-bar item with live counts, a badge for sessions that need approval, and notifications that keep arriving while the window is closed to the tray.

```sh
cd desktop
npm install
npm start          # run it
npm run dist       # build an installer for the system you are on
```

Installers are built for macOS (`.dmg`), Windows (`.exe`) and Linux (`.AppImage`, `.deb`). They are **not code signed**, so macOS and Windows warn before the first launch. [The desktop guide](docs/desktop.md) explains what you will see and how to run from source instead. Only the Linux builds have been run so far.

The web app can also be installed from the browser as a standalone window (Chrome and Edge: *Install AgentSutra* in the address bar). It still needs `agentsutra ui` running.

## Trust and safety

- The app serves `127.0.0.1` only. The link printed at startup carries a random token, which becomes an `HttpOnly` cookie. Requests without it, from another site, or addressed to another host name are refused.
- Agents run with your operating system permissions, exactly as they do in a terminal. A worktree protects your checkout from half-finished edits. It is not a sandbox.
- *Full access* removes every prompt. Use it for work you would be comfortable running unattended.
- API keys and MCP secrets are read from environment variables when a process starts. AgentSutra stores variable names, never values.

Read [SECURITY.md](SECURITY.md) for the full model and how to report a problem.

## MCP from the terminal

The original manifest commands are unchanged and work without the app.

| Command | Result |
| --- | --- |
| `check FILE` | Validate a manifest and the environment variables it names, without printing secrets |
| `probe FILE [--json]` | Start each enabled server, negotiate MCP, list its tools and shut it down |
| `export FILE codex\|claude\|vscode` | Print client settings that start each server through the launcher |
| `run FILE NAME` | Launch one server for a host over stdio |

```sh
node agentsutra.mjs probe examples/demo.json
```

See the [client guide](CLIENT_INSTALLATION_GUIDE.md) for manifest details. The app keeps its own manifest at `~/.agentsutra/mcp.json` in the same format.

## Known limits

- The app has been developed and tested on Linux. macOS runs the same test suite in CI. Windows runs it without blocking, and has not been used by hand yet.
- Automations run only while the app is running. A run that was due while it was closed is skipped.
- A worktree starts from the last commit, so uncommitted changes in your project are not visible to the session. The app tells you when that applies.
- Codex cannot ask for approval when driven this way, so *Ask first* and *Auto-edit* both mean "write inside the workspace".
- The desktop installers are unsigned and do not update themselves. The macOS and Windows builds have not been run yet. There is no phone app.
- Run either the desktop app or `agentsutra ui` on one data folder, not both at once.
- The earlier [Go backend](mcp_orchestrator) and [macOS app](mcp_orchestrator_ui) for the MCP catalogue remain in the repository as separate, experimental components.

## Project

- [Roadmap](ROADMAP.md) and [release notes](CHANGELOG.md)
- Guides: [dashboard](docs/dashboard.md) and [desktop app](docs/desktop.md)
- [Contributing](CONTRIBUTING.md): the whole test suite runs offline with `npm test`
- [Third-party notices](THIRD_PARTY_NOTICES.md) for the two small libraries bundled with the web interface

Maintained by [Kevin Shah](https://github.com/kevinsh25). Released under the [MIT licence](LICENSE).
