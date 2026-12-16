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

## Next

- **One product, not two.** The app now has what Studio had that it lacked: a project check run on every candidate, picking one, hand-off to another agent, and a patch with a review brief and digest ([guide](docs/compare.md)). Studio stays available as `agentsutra studio` for now. Next: decide what, if anything, is left that only Studio does, then retire the separate page. [The fork review and benchmark plan](docs/field-notes.md) explains why those features matter.
- **Verify every preset.** Run full sessions with a signed-in Codex, Gemini CLI, opencode, Goose and Hermes, and with live keys for the main model services. Record the versions and fix what differs from the stand-ins.
- **Signed desktop builds.** In place: the workflow and the electron-builder config sign the Windows installer and sign and notarise the macOS app when the signing secrets exist ([the secret names](docs/desktop.md#signing-and-notarising)), and the app has a **Check for Updates…** item that tells you when a newer release exists. Still needed: the owner's Apple Developer ID and a Windows code-signing certificate, a first signed build to verify, and then updates that install from within the app, which needs signed builds first.
- **Windows.** The test suite passes on Windows and is required in CI. Still to do: use the app by hand there, with agents installed through npm.
- **Codex approvals.** Drive Codex through its app-server protocol so it can ask before edits and commands, like the other agents.
- **Agent CLIs on other model services.** Start Claude Code or Codex against a saved model connection, for services that offer a compatible endpoint.
- **Review loop.** Comment on a diff line and send the comments back to the agent. Open a pull request from a session branch. Start with a read-only import of one pull request, tie checks to its head commit, and never read missing checks as approval. Then feed failing CI and review comments back to the session that made the change.
- **Reproducible comparisons.** Publish fixtures, acceptance criteria and raw measurements for a small set of tasks, including unsuccessful runs, manual steps and cost.
- **MCP in real editors.** Test discovery and tool calls separately, starting with [VS Code](https://github.com/kevinsh25/AgentSutra/issues/3).

## Later

- **Phone and tablet.** Reach a running AgentSutra from another device, with pairing and an encrypted connection, so approvals can be answered away from the desk. Native mobile apps follow once that is safe.
- A terminal panel per session.
- Images and file attachments in prompts.
- Search across sessions, and export a session as Markdown.
- Automations that run without the window open.
- Sub-agents and context compaction for the built-in agent.
- Publish to npm so `npx agentsutra` works.
- Fold the original Go catalogue into the shared manifest, with a reversible migration. Preview changes to existing client settings first.
- Resolve the Swift concurrency and decoding warnings in the native macOS catalogue app before distributing it.

## Feedback

[Share a compatibility result or an issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose). Include your operating system, the agent or model service and its version, and whether the demo agent worked first. Never include API keys or client configuration files.
