# Contributing to AgentSutra

## Run it

From a clone with Node.js 22 or later and Git:

```sh
node agentsutra.mjs ui --demo     # the app, with the offline demo agent
npm test                          # every test, about fifteen seconds
```

Nothing needs installing: there are no package dependencies and no build step. The desktop app is the one exception and is separate: `cd desktop && npm install && npm run smoke` starts it with the demo agent and checks the window, the menu, quitting and the MCP launcher (on Linux without a display, prefix `xvfb-run -a`; it needs Playwright). No test needs credentials or network access. Agents are replaced by `examples/demo-agent.mjs`, which speaks the Claude Code, Codex and Agent Client Protocol wire formats from a script, and model APIs are replaced by small local servers.

## How the code is laid out

| Path | What it holds |
| --- | --- |
| `agentsutra.mjs`, `cli/` | The command line: `ui`, and the MCP manifest commands |
| `core/server.mjs` | The local HTTP API, access checks and static files |
| `core/hub.mjs` | Sessions, transcripts, approvals, worktrees and the event stream |
| `core/routes/`, `core/dashboard.mjs` | API routes kept out of `server.mjs`, and the dashboard's session buckets, folder sizes and cleanup |
| `core/providers/` | One driver per kind of agent: `claude`, `codex`, `acp`, `sutra` |
| `core/sutra/` | The built-in agent's model backends and tools, and `catalog.mjs`, the list of model services |
| `core/models.mjs`, `core/secrets.mjs` | Model connections: validation, key lookup, the connection test, and the saved-key file |
| `web/` | The interface: plain ES modules with Preact and htm, served as they are |
| `studio/` | The Studio task board from 1.2.0-beta.1: its own small server, engine and page, started with `agentsutra studio` |
| `desktop/` | The Electron app. It has its own `package.json`; nothing outside it depends on Electron |
| `test/` | `server`, `drivers`, `sutra`, `units`, `dashboard`, `models`, `models-security`, `desktop-env`, `studio` and `cli` suites |

A driver receives a context and returns `send`, `interrupt` and `close`. It reports what happens through `emit` (text, thinking, tool calls, plans, usage) and asks the user through `requestPermission`. Adding an agent that speaks ACP needs no code: add its command under **Agents**, or a preset in `core/providers/index.mjs`.

CI also runs a browser check of Studio (`.github/check-studio.mjs`) and validates the manifest schema (`.github/check-schema.py`); both install test-only packages there.

The MCP examples implement different protocol versions so both discovery paths can be exercised locally. `node docs/screenshots.mjs` regenerates the README screenshots if Playwright is installed. On Linux, `node docs/capture.mjs` regenerates the terminal capture with util-linux `script`.

## Find a task

Browse [good first issues](https://github.com/kevinsh25/AgentSutra/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) or open an issue with one focused, reproducible problem. Tell us which client and runtime you tried. Keep secrets and identifying data out of logs and attachments. See [security reporting](SECURITY.md) for private reports.

## Make a change

1. Fork and branch from `main`. Keep unrelated changes in separate pull requests.
2. Add a regression test or a minimal fixture. Never depend on personal API keys or a running commercial service.
3. Run the relevant checks below. Describe what you actually tested and any platform you could not test.
4. Update the guide if commands, settings, trust assumptions or output formats changed. Send a pull request linking the issue and explaining the effect on existing users.

### Native components

In a full source checkout, use Go 1.21 or newer. The initial build downloads module dependencies. Run `gofmt` on the Go files you touch. The race detector needs a supported OS, architecture and C compiler.

```sh
./build.sh
(cd mcp_orchestrator && go test -race ./...)
```

On macOS 14.5 or newer with Xcode installed, run `swift build --package-path mcp_orchestrator_ui`. Check changes to UI behaviour on an actual Mac and include a redacted screenshot where useful.

## Review checklist

- Keep the core free of package dependencies, and the interface free of a build step.
- Text from an agent or a model is untrusted. Render it as text, validate tool input before running it, and keep approvals on the server side.
- Keep JSON-RPC data on stdout and human diagnostics on stderr in server mode.
- Avoid implicit client edits, shell expansion, credential logging or automatic installation.
- Include tests for malformed input, deadlines and cleanup when changing discovery.
- Keep examples local, legal to redistribute and consistent with the [MIT licence](LICENSE).
