# AgentSutra roadmap

AgentSutra started as a way to share MCP servers between clients. Version 2 turns it into a workspace for running and comparing coding agents, with MCP as one integration inside it. This page lists proposed work, without delivery dates.

## What similar tools taught us

We looked at T3 Code, Hermes Agent and its community desktop apps, Agent Orchestrator, and the tools around them. The gaps people fork those projects to fill shaped this list.

| Gap seen elsewhere | AgentSutra |
| --- | --- |
| Only frontier agent CLIs; local models and OpenRouter need a fork or a workaround | Any model service with your own key, including local servers, as first-class agents |
| One agent per task | The same prompt to several agents, compared side by side |
| A dashboard, but terminal-first sessions | A dashboard and a full transcript with diffs and approvals |
| Desktop apps maintained apart from the core | One core; the desktop app, the browser and the CLI share it and its data |
| Model switching by editing config files | Model connections added and tested in the interface |

## Done in version 2

These were on this page and are now in the app. Each has limits, listed in its guide.

- Checks, picks, hand-offs and review briefs in the app, as Studio had ([guide](docs/compare.md)).
- Codex asks before edits and commands, through its app-server ([guide](docs/agents.md)).
- Claude Code or Codex on a saved model connection ([guide](docs/models.md)).
- Review loop: comments on diff lines sent to the agent, publishing a session branch, pull request checks and reviews read from GitHub, and failing checks and review comments sent to the agent when you ask ([guide](docs/review.md)).
- Search across sessions, Markdown export, attachments, and summaries of long conversations ([guide](docs/sessions.md)).
- Sub-agents for the built-in agent ([guide](docs/sutra.md)).
- A commands panel per session ([guide](docs/commands.md)). It is not a terminal.
- Reaching the app from a phone or another computer, with pairing ([guide](docs/remote.md)).
- Automations without the window, cron schedules, run history, limits and a usage summary ([guide](docs/automations.md)).
- Fixtures, a runner and a report for reproducible comparisons ([guide](docs/benchmarks.md)).
- The original Go catalogue folded into the shared manifest, with a preview, a backup and an undo ([guide](docs/catalogue.md)). Still open: a working-folder setting per server in the manifest.

## What we still lack

We compared the app again with T3 Code, Hermes Agent, Agent Orchestrator, their forks and the tools around them (Orca, Emdash, Paseo, Agent Deck, Vibe Kanban, Claude Squad, Crystal). This is what they have and AgentSutra does not, in the order we think it matters.

1. **Closing the pull request loop.** Others create and merge pull requests from the app and feed failing CI and new review comments back to the agent by themselves. AgentSutra publishes the branch, leaves creating the pull request to you, and sends checks and comments to the agent only when you click. Next: create the pull request from the app with your confirmation, and offer to watch a pull request and tell you when something needs the agent. Review comments are other people's text, so they will keep going through you.
2. **A setup step for new worktrees, and project actions.** A fresh worktree has no installed dependencies and no `.env`. Others run a setup script and keep named actions such as "test" and "dev server" per project.
3. **Checkpoints.** A snapshot of the worktree before each turn, so one turn can be undone without discarding the session.
4. **Agents starting agents.** Agent Orchestrator splits a task between workers. AgentSutra could offer its sessions to an agent as MCP tools, so one agent can start, watch and compare others.
5. **A terminal and a file view per session.** The commands panel runs one command at a time with no input. A real terminal needs a pseudo-terminal, which needs a native module, so it belongs in the desktop app first.
6. **Triggers besides the clock.** Webhooks, a new issue, a failed check. Schedules exist; other triggers do not.
7. **Issue intake.** Start a session from a GitHub, Linear or Jira issue and link the result back.
8. **Signed builds, updates that install themselves, and `npx`, Homebrew and winget.** The pieces that need the owner's accounts and certificates.
9. **An optional sandbox.** Run an agent in a container or a remote machine, as Hermes Agent does with Docker, SSH, Modal and Daytona.
10. **Smaller things.** Import existing Claude Code and Codex sessions, steer an agent while it works, keep keys in the system keychain, a command palette, voice input, and a planning board with dependencies between tasks.

Some differences are deliberate. AgentSutra has no telemetry, no account, no relay server and no hosted agents, and its forks of other tools show that people remove those when they are there. It has no plugin API, built-in browser or chat gateways. A hand-off passes a patch, not a transcript.

## Next

- **Verify every preset.** Run full sessions with a signed-in Codex, Gemini CLI, opencode, Goose and Hermes, and with live keys for the main model services. Record the versions and fix what differs from the stand-ins. Run the benchmark kit with real agents, with repeats, and publish the raw results.
- **Try remote access and the background service for real.** A phone through Tailscale and Cloudflare Tunnel, and the service on macOS, Windows and a Linux desktop.
- **Items 1 to 3 above.**
- **Signed desktop builds.** In place: the workflow and the electron-builder config sign the Windows installer and sign and notarise the macOS app when the signing secrets exist ([the secret names](docs/desktop.md#signing-and-notarising)), and the app has a **Check for Updates…** item that tells you when a newer release exists. Still needed: the owner's Apple Developer ID and a Windows code-signing certificate, a first signed build to verify, and then updates that install from within the app.
- **Windows.** The test suite passes on Windows and is required in CI. Still to do: use the app by hand there, with agents installed through npm.
- **One product, not two.** Decide what, if anything, is left that only Studio does, then retire the separate page. [The fork review and benchmark plan](docs/field-notes.md) explains why its features matter.
- **MCP in real editors.** Test discovery and tool calls separately, starting with [VS Code](https://github.com/kevinsh25/AgentSutra/issues/3).
- **Publish to npm** so `npx agentsutra` works. The package is ready and marked private until the owner publishes it.

## Later

- Items 4 to 10 above.
- Native mobile apps, once remote access has been used for a while.
- Sub-agents that summarise their own history, run on a different model than their parent, and resume after a restart.
- Cost by the day it was spent, not by the day a session was created.
- Resolve the eight remaining Swift concurrency warnings in the native macOS catalogue app before distributing it. They need a Mac.

## Feedback

[Share a compatibility result or an issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose). Include your operating system, the agent or model service and its version, and whether the demo agent worked first. Never include API keys or client configuration files.
