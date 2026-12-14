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

- **Verify every preset.** Run full sessions with a signed-in Codex, Gemini CLI, opencode, Goose and Hermes, and with live keys for the main model services. Record the versions and fix what differs from the stand-ins.
- **Signed desktop builds.** Sign and notarise the macOS and Windows installers, then add updates from within the app.
- **Windows.** Work through the test results on Windows, then use the app by hand there.
- **Codex approvals.** Drive Codex through its app-server protocol so it can ask before edits and commands, like the other agents.
- **Agent CLIs on other model services.** Start Claude Code or Codex against a saved model connection, for services that offer a compatible endpoint.
- **Review loop.** Comment on a diff line and send the comments back to the agent. Open a pull request from a session branch. Feed failing CI and review comments back to the session that made the change.

## Later

- **Phone and tablet.** Reach a running AgentSutra from another device, with pairing and an encrypted connection, so approvals can be answered away from the desk. Native mobile apps follow once that is safe.
- A terminal panel per session.
- Images and file attachments in prompts.
- Search across sessions, and export a session as Markdown.
- Automations that run without the window open.
- Sub-agents and context compaction for the built-in agent.
- Publish to npm so `npx agentsutra` works.
- Fold the original Go catalogue into the shared manifest, with a reversible migration.

## Feedback

[Share a compatibility result or an issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose). Include your operating system, the agent or model service and its version, and whether the demo agent worked first. Never include API keys or client configuration files.
