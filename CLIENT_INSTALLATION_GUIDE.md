# Install and connect AgentSutra

For agent comparisons, follow the [Studio guide](docs/studio.md). The instructions below set up shared local MCP servers.

## Portable CLI

Use [Node.js 22 or later](https://nodejs.org/) on Windows, Linux or macOS. Extract the CLI zip to a permanent directory. If you are using the source tree, start from its root. No dependency installation step is needed.

```sh
node --version
node agentsutra.mjs check examples/demo.json
node agentsutra.mjs probe examples/demo.json --json
```

The example starts two offline processes. The text service lists `word_count` and `uppercase` across two pages. The digest service implements `sha256` and uses the older initialization handshake. To try a real tool after connecting a client, ask it to use `word_count` on “Red green blue”. The expected result is 3.

## Make your own manifest

Keep the file in a directory you control. Treat it like a script. A change to a command or argument can change what runs the next time a client starts. A file named `servers.local.json` is ignored by this repository.

```json
{
  "servers": {
    "text": {
      "command": "node",
      "args": ["examples/demo-server.mjs", "text"]
    },
    "catalogue": {
      "enabled": false,
      "command": "./mcp_orchestrator/bin/mcp-orchestrator-stdio",
      "args": []
    }
  }
}
```

Save the example above in the repository root. The optional catalogue entry requires the full source, a built proxy and the running Go service. Enable it only when those are ready.

- Server names start with a letter and contain up to 64 ASCII letters, digits, underscores or hyphens. Use unique names.
- Each command is one executable. Pass arguments as separate strings. A command with a path separator resolves relative to the manifest. A bare command uses PATH. The special command `node` uses the same Node executable as AgentSutra. On Windows, point at a real executable or a Node entry point, not a batch file.
- The working directory is the manifest's directory. Shell syntax, pipes, wildcards and tilde expansion are not interpreted. Use an absolute path if necessary.
- Use `"envVars": ["MY_SERVICE_TOKEN"]` for additional environment variables. Supply the actual value to the client outside the manifest. The launcher forwards a small base environment, including PATH, HOME, platform directories and temporary paths, plus the names you select. See [the exact list](cli/manifest.mjs). This limits accidental disclosure and does not sandbox a server.
- Inline `env` values are rejected. Never put credentials in arguments or check them in. The demo needs no credentials.

## Editor validation

To associate [the schema](docs/manifest.schema.json) in a VS Code workspace rooted at AgentSutra, merge this entry into the workspace settings. Keep it out of the manifest itself.

```json
{
  "json.schemas": [
    {
      "fileMatch": ["/servers.local.json", "/examples/demo.json"],
      "url": "./docs/manifest.schema.json"
    }
  ]
}
```

The manifest above includes one enabled and one disabled server. At least one must be enabled. For an invalid example, `{"servers":{"text":{"command":"node","env":{"TOKEN":"dummy"}}}}` fails because inline `env` is unsupported. Use `envVars` with names and run `check` in the client's environment to confirm required variables exist.

## Ten export targets

Replace `TARGET` in `node agentsutra.mjs export examples/demo.json TARGET` with the ID below. These exports describe local stdio servers. Keep existing client settings and merge only the relevant keys. Agent launch profiles for Studio are a separate feature. A client may support MCP configuration without having a built-in Studio launcher.

| ID | Client | Merge into |
| --- | --- | --- |
| `codex` | Codex | TOML `mcp_servers` sections |
| `claude` | Claude Desktop | JSON `mcpServers` |
| `claude-code` | Claude Code | JSON `mcpServers` in a trusted MCP configuration |
| `vscode` | VS Code | JSON `servers` |
| `gemini` | Gemini CLI | JSON `mcpServers` in settings |
| `antigravity` | Antigravity | JSON `mcpServers` in MCP configuration |
| `opencode` | OpenCode | JSON `mcp` with a local command array |
| `hermes` | Hermes | `mcp_servers` in `config.yaml`. The JSON output is a YAML flow mapping. Merge the entries into the existing mapping. |
| `kiro` | Kiro | JSON `mcpServers` |
| `zed` | Zed | JSON `context_servers` in settings |

The automated suite checks the generated structures and exercises the offline launcher. We have not verified every third-party client version. Record the version, operating system, discovery result and actual tool call separately when reporting compatibility.

## Connect a client

Back up your existing settings before editing. Run **one** export and merge the relevant entries into the existing configuration. Do not redirect the output over your settings file. AgentSutra prints the absolute Node, launcher and manifest paths on this machine. Regenerate settings when you move files, rename servers, change the environment variable list or change Node installations.

### Codex

```sh
node agentsutra.mjs export examples/demo.json codex
```

Merge the generated `[mcp_servers.text]` and `[mcp_servers.digest]` blocks into `~/.codex/config.toml`. Replace conflicting blocks instead of duplicating them. Reload the client and inspect `codex mcp list` or `/mcp` in the CLI. [Codex MCP documentation](https://developers.openai.com/codex/mcp/)

### Claude Desktop

```sh
node agentsutra.mjs export examples/demo.json claude
```

Use Settings → Developer → Edit Config. Merge the entries into the existing `mcpServers` object in `claude_desktop_config.json`, preserve other preferences and fully restart Claude Desktop. GUI applications may not inherit variables set only in a terminal. [Local server setup](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

### VS Code

```sh
node agentsutra.mjs export examples/demo.json vscode
```

Use the command palette to open your user MCP configuration or use a trusted workspace's `.vscode/mcp.json`. Merge the entries under `servers`. Review trust prompts and start the servers using **MCP: List Servers**. Keep machine-specific paths out of shared workspace settings. [VS Code MCP documentation](https://code.visualstudio.com/docs/agent-customization/mcp-servers)

#### Check discovery and calls in a clean editor

From a full checkout, review [the two local demo servers](examples/demo-server.mjs) first. They need no API credentials. For the automated check, pass the **desktop executable** for VS Code 1.151.1, adjusting the path for your installation. On Linux with a display, run

```sh
node --version
node agentsutra.mjs check examples/demo.json
node agentsutra.mjs probe examples/demo.json
node test/check-vscode.mjs /usr/share/code/code
```

On a headless Linux machine with Xvfb, prefix the last command with `xvfb-run -a`. The test creates a temporary workspace, writes only the demo export into its `.vscode/mcp.json`, and starts a separate editor profile with installed extensions disabled. Workspace trust is disabled for this disposable test instance. The [test extension](test/vscode-smoke/index.cjs) asks the editor to start those servers, waits for its tool list, then calls each tool through `vscode.lm.invokeTool`. It sends no chat prompt. The launcher removes the workspace and profile on exit. No edits to your normal settings are needed.

Verified on Debian 13 x64 with Node 22.24.0 and VS Code 1.151.1 under Xvfb. The isolated cloud runner used a disposable editor wrapper with GPU acceleration and the Chromium sandbox disabled. The editor logged a catalogue policy warning, but both local servers started. The redacted results were

| Stage | Actual result |
| --- | --- |
| CLI discovery | Two servers ready, no tools called |
| VS Code discovery | Two tools from text and one from digest |
| VS Code calls on “Red green blue” | `word_count` returned `3`, `uppercase` returned `RED GREEN BLUE`, and `sha256` matched the local Node digest |

For a manual check, open an empty folder in a separate VS Code profile, put the demo export in a new `.vscode/mcp.json`, then use **MCP: List Servers**. Review the commands and start the two servers. Record discovery independently of any tool result. If chat is available, ask it to use `word_count` on “Red green blue” and inspect the tool call for `3`. Stop both servers, close the folder and remove the temporary folder and profile. If your editor policy blocks MCP, report that separately. A passing CLI probe alone cannot verify editor access.

## Optional Go and SwiftUI components

From the complete source checkout on macOS 14.5 or newer with Go and Xcode installed, build and start the services.

```sh
./build.sh
./mcp_orchestrator/bin/mcp-orchestrator
```

Leave the backend running. In a second terminal at the project root, verify the API and start the UI.

```sh
curl --fail http://127.0.0.1:8080/health
swift run --package-path mcp_orchestrator_ui MCPOrchestratorUI
```

The API uses loopback port 8080 and the original WebSocket service uses loopback port 3000. Do not expose them through a tunnel or reverse proxy. Use the stdio binary for client setup. Third-party catalogue integrations can clone code and install dependencies. Their compatibility and credentials must be checked separately. The CLI demo skips all of that.

### Migration and rollback

Earlier builds could edit Claude Desktop settings and reference the developer's local install path. This release leaves existing entries in place. Back up your settings and remove an obsolete `mcp-orchestrator` entry only if you intend to replace it. To use the original proxy, set its command to the absolute path of the newly built `mcp-orchestrator-stdio` executable, with an empty argument list. Avoid registering the same servers twice. Existing installs live in `~/.mcp_orchestrator`. Back up these directories before manually moving them for reinstallation.

To disconnect, remove only the generated client entries, restart the client and stop any manually started backend. Your manifest and other settings stay intact.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Command cannot launch | Run the executable from the manifest directory and verify its path and permissions. |
| Missing environment variable | Supply it to the parent client. Run `check` in the same environment. |
| Non-JSON output | Move the server's startup messages to stderr. Stdout carries MCP messages only. |
| Discovery times out | Check startup time. Each probe allows 12 seconds total and waits up to 3 seconds for modern discovery before trying initialization. |
| Missing tools | Inspect the JSON probe result. A server can advertise no tools. The probe caps each server at 100 pages and 8 MiB of output. |
| Existing installation | Preserve local files and move the old server directory aside before reinstalling. |
