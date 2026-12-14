# AgentSutra

[![AgentSutra CI](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml)
[![MIT licence](https://img.shields.io/badge/license-MIT-128272)](LICENSE)

Keep your local Model Context Protocol (MCP) servers in one file. **AgentSutra** checks settings, discovers the tools each server offers and prints client configuration for **Codex, Claude Desktop and VS Code**.

If you switch between coding tools, you can change a server's launch command in one place. Each client starts the same local launcher, with one independent stdio connection per server. The portable CLI needs Node.js 22 or newer. It has no package dependencies, account, API key or background service of its own.

![Terminal capture of the offline demo. The text and digest servers expose word_count, uppercase and sha256.](docs/terminal.svg)

## Try it offline

Download the [portable beta](https://github.com/kevinsh25/AgentSutra/releases/tag/v1.1.0-beta.1) and open the extracted directory, or clone the project.

```sh
git clone https://github.com/kevinsh25/AgentSutra.git
cd AgentSutra
node agentsutra.mjs check examples/demo.json
node agentsutra.mjs probe examples/demo.json
node agentsutra.mjs export examples/demo.json codex
```

The [demo](examples/demo.json) starts two small local servers. Expect three tools and `2/2 servers ready`. The probe lists tools without invoking them. Replace `codex` with `claude` or `vscode` to print JSON. Inspect the output and merge just the entries you want into your client.

**Trust boundary** — `check` and `export` only read the manifest. `probe` and `run` execute the commands in it with your operating system permissions. Read the manifest and server code before starting an unfamiliar server.

## Commands

| Command | Result |
| --- | --- |
| `check FILE` | Validate the manifest and required environment variable names and values without printing secrets |
| `probe FILE [--json]` | Start each enabled server, negotiate MCP, read tool pages and shut it down |
| `export FILE codex` | Print TOML blocks for Codex |
| `export FILE claude` | Print the Claude Desktop `mcpServers` object |
| `export FILE vscode` | Print a VS Code `servers` object with stdio entries |
| `run FILE NAME` | Launch one enabled server for the host with the original stdio streams |

The probe supports per-request discovery from MCP 2026-07-28 and older `initialize` handshakes. It can reveal a server that works in one terminal but fails to start elsewhere. A successful probe covers discovery only. It cannot certify every tool or desktop client.

## Which component do I need?

| Component | Purpose | Requirements |
| --- | --- | --- |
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
