# Contributing to AgentSutra

## Try the smallest working example

From a clone with Node.js 22 or later, run the following.

```sh
node agentsutra.mjs check examples/demo.json
node agentsutra.mjs probe examples/demo.json
node --test test/cli.test.mjs test/studio.test.mjs
node agentsutra.mjs studio --demo
```

Studio also needs Git. The Node tests use temporary worktrees and local programs. No credentials, package install or network access are needed. The browser and schema checks install test-only packages in CI. The examples implement different MCP versions so you can exercise both discovery paths locally. On Linux, `node docs/capture.mjs` regenerates the terminal capture with util-linux `script`.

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

- Keep JSON-RPC data on stdout and human diagnostics on stderr in server mode.
- Avoid implicit client edits, shell expansion, credential logging or automatic installation.
- Include tests for malformed input, deadlines and cleanup when changing discovery.
- Keep examples local, legal to redistribute and consistent with the [MIT licence](LICENSE).
