# AgentSutra

[![AgentSutra CI](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml)
[![MIT licence](https://img.shields.io/badge/license-MIT-128272)](LICENSE)

**Give several coding agents the same task, compare the patches and keep the one you trust.** AgentSutra Studio runs on your computer. Each candidate starts from the same Git commit in a separate worktree. You can run the same check on every result, select a patch and hand it to another agent without applying it to your original checkout.

[Download the Studio beta](https://github.com/kevinsh25/AgentSutra/releases/tag/v1.2.0-beta.1) · [Studio guide](docs/studio.md) · [MCP setup](CLIENT_INSTALLATION_GUIDE.md) · [Design decisions](docs/field-notes.md)

![Two different fixes for a checkout bug, compared with the same tests in AgentSutra Studio](https://github.com/kevinsh25/AgentSutra/releases/download/v1.2.0-beta.1/studio.png)

## Try it offline

Use **Node.js 22+ and Git** on macOS, Linux or Windows. No npm install, account or API key is needed for the demo. Open the extracted release folder or clone the repository.

```sh
git clone https://github.com/kevinsh25/AgentSutra.git
cd AgentSutra
node agentsutra.mjs studio --demo
```

Open the private link from the terminal. Two fixed scripts repair a checkout discount bug in a temporary repository. Inspect both diffs, compare the test logs and pick a patch. Open **All tasks** to see the saved choice on the board. Press Ctrl+C to end the demo.

## Run your own task

```sh
node agentsutra.mjs studio /path/to/your/git-project --parallel 2
```

- Start with one or more installed CLIs. Built-in launch profiles cover **Codex, Claude Code, Gemini CLI, OpenCode and Hermes**. You can add your own executable.
- Track active tasks, failures and decisions. Inspect changes and logs. Continue from a candidate in a fresh worktree or copy a review brief for a separate account.
- Add project notes, a fixed test command, trusted MCP servers or opt-in Ollama review. See the [configuration examples](docs/studio.md).
- Studio binds to loopback and stores real worktrees and history locally. There is no automatic merge. **Use trusted projects and commands.** Worktrees share your OS permissions. Agents can send code to their providers and incur charges. [Read the trust model](SECURITY.md).

## Share MCP servers across ten clients

Keep local Model Context Protocol servers in one manifest. Each client launches an independent stdio connection per server. The portable commands only need Node.js.

![The text and digest servers expose word_count, uppercase and sha256.](docs/terminal.svg)

```sh
node agentsutra.mjs check examples/demo.json
node agentsutra.mjs probe examples/demo.json
node agentsutra.mjs export examples/demo.json codex
```

The [demo manifest](examples/demo.json) starts two small local servers. Expect three tools and `2/2 servers ready`. Inspect the output and merge only the entries you need. `check` and `export` read the manifest. `probe` and `run` execute its commands. Inspect unfamiliar programs first.

| Command | Result |
| --- | --- |
| `check FILE` | Validate a manifest and required environment variables |
| `probe FILE [--json]` | Start each enabled server, negotiate MCP, read tool pages and stop the server |
| `export FILE TARGET` | Print settings for `codex`, `claude`, `claude-code`, `vscode`, `gemini`, `antigravity`, `opencode`, `hermes`, `kiro` or `zed` |
| `run FILE NAME` | Launch one enabled server with the original stdio streams |

The probe supports per-request discovery from MCP 2026-07-28 and older `initialize` handshakes. [Client setup](CLIENT_INSTALLATION_GUIDE.md) explains where to merge settings. Export formats and offline examples are tested separately from live installation, sign-in and tool execution in third-party clients.

## Which component do I need?

| Component | Purpose | Requirements |
| --- | --- | --- |
| [Studio](docs/studio.md) | Run and compare coding agents in Git worktrees | Node.js 22+, Git and a browser |
| Portable CLI | Manage local server definitions for multiple clients | Node.js 22+, Linux, Windows or macOS |
| [Go backend and proxy](mcp_orchestrator) | Run the original catalogue and combined stdio proxy | Go 1.21+ to build, plus the selected server's runtime |
| [Native UI](mcp_orchestrator_ui) | Manage the Go catalogue on a Mac | macOS 14.5+, Swift toolchain and running backend |

The CLI manifest and the Go catalogue are separate. The optional desktop components remain experimental. There is no signed Mac installer in this beta.

## Get involved

- [Set up clients, migrate existing settings or troubleshoot a launch](CLIENT_INSTALLATION_GUIDE.md)
- [Read the release notes](CHANGELOG.md) and [roadmap](ROADMAP.md)
- [Run the tests and contribute](CONTRIBUTING.md) or [report a reproducible issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose)
- [Report a security issue privately](SECURITY.md)

Maintained by [Kevin Shah](https://github.com/kevinsh25). Released under the [MIT licence](LICENSE).
