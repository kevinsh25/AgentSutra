# Changelog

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
