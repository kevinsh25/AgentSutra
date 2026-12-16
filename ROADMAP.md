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
- Creating and merging pull requests from a session, and follow-up that sends failing checks and review comments to the agent by itself within limits ([guide](docs/review.md)).
- Checkpoints before each message, with restore and undo ([guide](docs/checkpoints.md)).
- Team runs: a lead agent that starts and reads worker sessions through MCP tools ([guide](docs/team.md)).
- A file view and a real terminal per session, on macOS and Linux ([guide](docs/terminal.md)). Still open: a terminal on Windows.
- Webhook, new-issue and failed-check triggers for automations ([guide](docs/automations.md)).
- Starting a session from a GitHub, Linear or Jira issue ([guide](docs/issues.md)). Still open: linking the result back to the issue.
- Packaging for npm, Homebrew and winget, signing in the build workflow and self-installing updates for signed builds ([guide](docs/install.md)). Still open: publishing and certificates, which need the owner's accounts.
- Keys in the system keychain, a command palette and dictation ([guides](docs/keys.md)).
- An optional container sandbox for the commands the app runs for a project ([guide](docs/sandbox.md)). Still open: running external agents in a container, the terminal, and remote sandboxes (SSH, Modal, Daytona), which are not planned.
- A setup command for new worktrees and project actions ([setup](docs/setup.md), [actions](docs/actions.md)). Still open: offering actions to agents, and removing a dev server left behind when the app is killed.
- Importing Claude Code and Codex conversations, and sending a queued message before the turn ends ([guide](docs/sessions.md)). Still open: checking both against a real Codex, and mid-turn input for Codex.

## What we still lack

In December 2026 we compared the app again with T3 Code, Hermes Agent, Agent Orchestrator, their forks and the tools around them (Orca, Emdash, Paseo, Agent Deck, Vibe Kanban, Claude Squad, Crystal), and listed ten things they had and AgentSutra did not. Nine are now in the app and listed above under *Done in version 2*: pull requests from the app, a setup step and project actions, checkpoints, team runs, a terminal and file view, triggers, issue intake, packaging and self-updating signed builds, an optional container sandbox, session import, steering, keychain storage, a command palette and dictation. What is left of that list:

1. **Publishing and certificates.** The npm package, the Homebrew formula, the winget manifest, signing and notarising are prepared and wait for the owner's accounts.
2. **Running external agents in a container, and remote sandboxes.** The sandbox covers the commands the app runs, not Claude Code or Codex themselves. SSH, Modal and Daytona are not planned.
3. **A terminal on Windows**, which needs a native module.
4. **Linking a session's result back to its issue**, and a planning board with dependencies between tasks beyond what a team's page shows.
5. **Native phone apps.** T3 Code has iOS and Android apps. AgentSutra has the paired web view and no plan for native apps.
6. **Verifying the new features against the real thing.** Real GitHub, Linear and Jira accounts, real keychains, Podman, a signed build, a real Codex, and macOS and Windows for everything added in this round.

Some differences are deliberate. AgentSutra has no telemetry, no account, no relay server and no hosted agents, and its forks of other tools show that people remove those when they are there. It has no plugin API, built-in browser or chat gateways. A hand-off passes a patch, not a transcript.

### A second look, December 2026

While those were being built we looked again, this time also at Paradev (formerly Superset), Sculptor, Opcode, Happy, Omnara, CCManager, Nimbalyst (formerly Crystal), Zed's agent panel and the hosted agents (Codex, Claude Code on the web, Cursor, Copilot, Jules, Devin). Most of this comes from their READMEs; Conductor's site and the Codex app documentation could not be reached, and the hosted agents are described from search results or memory. This is what would still be missing, in the order we think people would miss it.

1. **A live preview of the worktree's app.** Each workspace gets its own dev-server port, the running app shows in a pane, and you can click an element to send it to the agent. Vibe Kanban, Paradev, Orca and Paseo have this. A preview pane is not a general browser, so the "no built-in browser" line below needs another look.
2. **The rest of the Git lifecycle.** Rebasing a worktree onto its base branch, handing merge conflicts to the agent, a drafted commit message and pull request text, stacked pull requests, reverting.
3. **Notifications on the phone.** The paired web view hears nothing while it is closed. Web Push to the installed web app would do it without a relay of ours, opt-in and with no content in the push itself.
4. **A terminal mode for any command-line agent.** Running an agent's own terminal interface in the app, for agents that speak no structured protocol (Cursor Agent, Copilot CLI, Amp, Droid, Kiro, Pi).
5. **More agents, and installing them from the ACP registry.** Others list ten to twenty-three agents; AgentSutra has six presets.
6. **Changing agent or model in the middle of a conversation.** AgentSutra hands over a patch, not a transcript, on purpose. A summary could be an option.
7. **Forking a conversation from any message into a new worktree.** Possible once checkpoints exist.
8. **Subscription limits.** People on a subscription hit five-hour and weekly windows, not a dollar amount. AgentSutra only counts the cost an agent reports.
9. **A reviewer agent.** When a session finishes, hand its change to another agent for review before a person reads it.
10. **A command line and a documented API for scripts.** `agentsutra run` exists for the benchmark kit; the HTTP API is not documented for others to build on.
11. **Several of your own machines in one window, over SSH.**
12. **Sessions that survive quitting or updating the app.** A running turn ends when the app stops.
13. **An approval mode between *Ask first* and *Full access*** that lets a classifier decide routine requests, as Claude Code's auto mode does.
14. **Smaller comforts.** Split panes, previews of images, PDFs and Markdown, dragging files into the prompt, quick-open across workspaces.
15. **Agents that test their own work** with a browser or an emulator and attach what they saw.

What we will still not copy: hosted relays and accounts, paid tiers and cloud workspaces, telemetry that is on unless you turn it off, chat bots that let other people drive an agent running with your permissions, a plugin API inside the app, skills that rewrite themselves, and shared workspaces that need accounts.

## Next

- **Verify every preset.** Run full sessions with a signed-in Codex, Gemini CLI, opencode, Goose and Hermes, and with live keys for the main model services. Record the versions and fix what differs from the stand-ins. Run the benchmark kit with real agents, with repeats, and publish the raw results.
- **Try remote access and the background service for real.** A phone through Tailscale and Cloudflare Tunnel, and the service on macOS, Windows and a Linux desktop.
- **Verify what was added in December 2026** against real services and on macOS and Windows (item 6 above), then the first items of the second look below it.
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
