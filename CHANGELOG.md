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
- Setup commands: set one program with fixed arguments per project and the app runs it in each new session worktree, hand-offs included, before the first message reaches the agent, and shows its output at the top of the session. If it fails or runs out of time the session says so and waits for you to run it again or continue without it. Only you can set it, and it runs without a sandbox; see [the guide](docs/setup.md).
- Picking one candidate in a comparison, as a saved preference that applies nothing.
- Hand-off: a new session in a new worktree at the original base commit with a candidate's whole change applied and left uncommitted, for the same or another agent.
- Patch download and a review brief with a SHA-256 digest of the patch bytes, which leaves out the prompt, file names and transcript.
- An offline demo agent (`--demo`) and an offline test suite covering the server, the agent drivers and the built-in agent.

### Changed

- `package.json` names the project and its `start`, `demo` and `test` scripts. There are still no dependencies.
- The MCP manifest commands are unchanged. The Studio task board from 1.2.0-beta.1 is still started with `agentsutra studio` and is separate from the app, which now has its checks, picks, hand-offs and review briefs.
- In the desktop app, exported MCP settings tell the launcher to run as Node, for all ten export targets.

### Fixed

- On Windows, deleting or discarding a session whose agent had just been stopped could leave its worktree folder behind, because the agent's process was still using it. Stopping an agent now ends everything it started, and the app waits for it to go before removing the folder. The app's tests pass on Windows and are required in CI.
- The desktop package left out `login-path.mjs`, which `main.mjs` imports, so a packaged app could not start.

### Known limitations

No model service in the catalogue has been called live. The desktop installers are unsigned until signing secrets are added, and only the Linux build has been started; the macOS and Windows installers build in CI. Only Claude Code has been run end to end against the real tool. Codex and the built-in agent are tested against stand-ins, and the other presets are untested. See the README for the full list.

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
