# Security and privacy

## Report privately

Please keep credentials and technical details of security problems out of public issues. Use **Security → Report a vulnerability** on [the repository](https://github.com/kevinsh25/AgentSutra/security) if that option is enabled. Otherwise use the public contact on the [maintainer profile](https://github.com/kevinsh25). If neither is available, open an issue asking only for a private reporting channel. Leave out the vulnerability details.

Include the revision or release, operating system, component, observed impact and a minimal example using dummy data. Never include live credentials, real customer records or your complete configuration. If a credential has been shared, revoke it through its provider.

## Scope

The main branch and the latest release are the focus for fixes. Earlier snapshots are development builds. There is no guaranteed response time.

## The app

`agentsutra ui` starts a web server on your machine and the agents you choose. Its design assumes one person on a machine they trust.

- **Network.** The server listens on `127.0.0.1` unless you pass `--host`. Do not expose it to a network or put a proxy in front of it. Anyone who can reach the API with the token can run commands as you.
- **Access.** Each launch creates a random token. The printed link exchanges it for an `HttpOnly`, `SameSite=Strict` cookie. API requests without it get `401`. Requests whose `Host` header is not the local address, or whose `Origin` is another site, get `403`, which blocks DNS rebinding and cross-site requests from pages you visit. Other programs running as your user can read the token from the process output and are not defended against.
- **Agents.** An agent runs with your operating system permissions, like in a terminal. A worktree keeps unfinished edits away from your checkout. It is not a sandbox, and an agent can read and write outside it. The permission modes rely on each agent honouring its own approval protocol.
- **Checks and setup commands.** A project's check and its setup command each run one program as you, with no sandbox, in a session's folder, and so run whatever the repository's own scripts do. Only you can set them, in the app. They are read from the app's settings and from nowhere else: nothing in a repository, a prompt or an agent's output adds or changes one. They are started without a shell.
- **Approvals.** In *Ask first* mode the built-in agent asks before every edit and command. In every mode except *Full access* it also asks before touching a path outside the session folder, with symlinks resolved. *Full access* approves everything. Codex cannot ask for approval when driven this way and relies on its own sandbox.
- **Model output.** Transcripts are rendered by building elements, never by inserting HTML. Links open only for `http` and `https`. The page is served with a content security policy that allows no inline or third-party scripts.
- **Model keys.** A key pasted under Models is saved in `secrets.json` in the data folder, created with owner-only permissions (mode 0600 on macOS and Linux) and not encrypted. Anyone who can read your files as you can read it. The key is never returned by the API, sent over the event stream, or written to settings, transcripts or logs, and error text from a service is redacted before it is shown. A key is sent only to the address it was saved for: requests do not follow redirects, changing a connection's host removes its saved key, and a session whose connection was removed or turned off stops instead of sending anything. The `ant` sign-in and `ANTHROPIC_AUTH_TOKEN` are sent only to `https://api.anthropic.com`. You can avoid saving a key by setting the environment variable named on the connection.
- **Model services.** A connection sends your prompts, and the files and command output the agent reads, to the service you chose, under that service's terms. The address is yours to edit, so check it before pasting a key.
- **MCP secrets.** They are read from environment variables when a process starts. Settings and manifests store variable names only. Agents that speak the Agent Client Protocol have no way to name a variable, so the values an MCP server needs are passed to that local agent process over its pipe.
- **Stored data.** Transcripts, including file contents and command output the agent saw, are plain files under `~/.agentsutra`. Protect your user account and backups, and delete sessions you do not want kept.
- **Cleanup.** The dashboard can delete session worktrees. It deletes only inside AgentSutra's own worktrees folder, checked on the real path with symlinks resolved, and does not follow links out of a folder it removes. It refuses a session that is running or waiting for approval, a folder that is still being created, and, in bulk, a merged worktree with later changes.
- **Notifications.** They are off until you turn them on. An approval notification names the session and, for an edit, the file. It never includes a command line.
- **Desktop app.** The window loads only the local server, with context isolation and the sandbox on and Node integration off. Navigation to any other address is blocked and opened in your browser instead, for `http` and `https` links only. The page may show notifications and write to the clipboard, and nothing else. The installers are not code signed: check where a build came from, or run from source.
- **Updates.** The app makes no network requests of its own and does not update itself. The built-in agent contacts only the model services you connect. In the desktop app, Chromium's background services and spellchecker downloads are switched off; over six observed launches it contacted only the local server.

- A local MCP server runs with your OS permissions. Review its code, source and arguments. A manifest can launch arbitrary programs. Only use manifests and installation directories you control.
- The portable launcher forwards selected environment variables and a base environment. It is not an isolation boundary. Upstream programs may make network calls. Treat their responses and logs as untrusted.
- Client exports print local paths and variable names. Treat the output as private. Never commit credentials, generated client settings or local manifests.
- The optional catalogue can download third-party code and run build scripts. Check the publisher and dependencies first. The Go service stores settings locally, including plaintext environment files. Protect your user account and backups.
- Keep the original API and WebSocket ports on loopback. Other local processes may reach these services. Do not proxy them to a network or use them on a shared, untrusted machine.

## Studio

Keep the full session link private. It authorizes local task execution. Studio checks the host, origin and session token and binds to IPv4 loopback. Do not share the listener, forward it over a public port or use an untrusted shared computer. Close the terminal session with Ctrl+C when done.

Git worktrees share metadata, files available to your OS account and access to installed tools. Agents, Git hooks, configured checks and MCP servers can execute code. Review them before use. A check runs on agent-supplied changes. Use a separate isolated environment for work you do not trust. Cancellation can leave subprocesses or partial changes behind.

Real run history under ~/.agentsutra contains plaintext notes, tasks, logs, diffs and worktrees. Keep secrets out of prompts, notes, arguments and patches. Prompt arguments may appear in process listings. Log filtering and private filename checks are incomplete by design. Do not attach a full run directory to an issue. Review exported patches before sharing them. Provider CLIs and cloud-backed models can send data off-device. See [the Studio guide](docs/studio.md) for data flow and cleanup.
