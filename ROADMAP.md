# AgentSutra roadmap

AgentSutra started as a way to share MCP servers between clients. Version 2 turns it into a place to run the agents themselves. This page lists proposed work, without delivery dates.

## Next

- **Verify every preset.** Run full sessions with a signed-in Codex, Gemini CLI, opencode, Goose and Hermes, record the versions, and fix what differs from the scripted stand-ins.
- **Windows.** Work through the test results on Windows, then use the app by hand there.
- **Codex approvals.** Drive Codex through its app-server protocol so it can ask before edits and commands, like the other agents.
- **Review tools.** Comment on a diff line and send the comments back to the agent. Open a pull request from a session branch.
- **Install.** Publish to npm so `npx agentsutra` works, and package a desktop build.

## Later

- Images and file attachments in prompts.
- Search across sessions, and export a session as Markdown.
- Automations that run without the window open, with a notification when a run needs approval.
- Sub-agents and context compaction for the built-in agent.
- A terminal panel per session.
- Preview differences between the MCP manifest and existing client settings without modifying the user's files.
- Fold the original Go catalogue into the shared manifest, with a reversible migration.

## Feedback

[Share a compatibility result or an issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose). Include your operating system, the agent and its version, and whether the demo agent worked first. Never include API keys or client configuration files.
