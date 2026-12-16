# Bring the Go catalogue into your manifest

AgentSutra started as a Go service, `mcp_orchestrator/`, with a small catalogue of third-party MCP servers (GitHub, Slack, GoHighLevel, Meta Ads and others). It cloned each server's repository into `~/.mcp_orchestrator/<id>`, built it, and remembered what it had installed. The `catalogue` commands read that record and add those servers to a shared manifest, the same file `check`, `export`, `probe` and `run` use. See the [client guide](../CLIENT_INSTALLATION_GUIDE.md) for the manifest itself.

Nothing here starts, builds, downloads or installs anything, and nothing in the Go service's folder is changed. The commands only read it.

## The commands

```sh
node agentsutra.mjs catalogue preview [--from DIR] [--manifest FILE] [--json]
node agentsutra.mjs catalogue import  [--from DIR] [--manifest FILE] [--only NAME,...] [--replace]
node agentsutra.mjs catalogue undo    [--manifest FILE] [--force]
node agentsutra.mjs catalogue diff    TARGET --settings FILE [--manifest FILE] [--json]
```

`--from` defaults to `~/.mcp_orchestrator`. `--manifest` defaults to the app's own manifest, `~/.agentsutra/mcp.json` (or `$AGENTSUTRA_HOME/mcp.json`).

- **preview** writes nothing. For each server it found it prints the full command and arguments that would be added, the variable names it needs, and whether the entry is *new*, *identical* to one already in the manifest, a *conflict* with a different entry of the same name (both shown), or *skipped* with the reason. `--json` prints the same as JSON.
- **import** adds the new entries, exactly what preview showed for the same inputs. Conflicts are left alone unless you pass `--replace`. `--only github,slack` limits it to the names you list. Every imported entry has `"enabled": false`: nothing starts until you turn it on.
- **undo** restores the manifest as it was before the last import (or removes it, if it did not exist). It lists what will change first. See below.
- **diff** shows what `export` would do to a client's existing settings. See below.

## What is carried over

The Go service stores two kinds of files (see "What the Go service stores").

| Manifest field | Taken from |
| --- | --- |
| name | the server's id (for example `github`, `meta-ads`) |
| `command`, `args` | the stored command and arguments. A Node script path that was relative to the install folder (`dist/server.js`) is made absolute. For Python servers the command is the install's own virtual-environment interpreter, as the Go service uses it. |
| `envVars` | the **names** of the variables in the install's `.env` file |
| `enabled` | always `false` |

Not carried over, because the manifest has no place for them: description, repository URL, port, category, tool count, sub-path, logs and status. Servers whose install folder is gone, whose recorded status is not "installed", whose Python interpreter cannot be found, or whose id or command is not a valid manifest entry are listed as skipped, with the reason.

### What cannot be expressed

- **Working directory.** The Go service starts every server inside its install folder. A manifest entry always runs in the manifest's own folder and has no setting for this. For `node dist/server.js` the script path is made absolute, which usually works but not if the script reads files relative to where it runs. For Python servers started with `-m module` it works only if the module was installed into the virtual environment (the Go service tries `pip install -e .` first and falls back to `requirements.txt`, in which case the module is only found from inside the install folder). Every preview entry carries a note about this. Nothing is invented to bridge the gap.
- **Fixed environment values.** The manifest stores names only. The Go service's own default values (such as `NODE_ENV=production`, `PORT=8000`) are not stored with an install, and any value the person entered is in the `.env` file, which is never copied.
- **Reverse direction.** A manifest entry has no repository, build step, port or category, so there is nothing to turn back into a Go catalogue entry. This is a one-way import.
- **The `node` command.** In a manifest, `node` means the Node that runs AgentSutra, not the one on PATH.

## Secrets are never copied

The `.env` files hold real credentials in plain text. The importer reads them only to collect the names before the `=`. Values are dropped on the same line, never stored in memory beyond that, never printed, never put in the manifest, a backup or a record. Lines whose name is not a valid variable name are counted, not shown. A `.env` that is a symbolic link is not read.

Because the manifest stores names only, you need to set those variables in the environment that starts your agents (your shell profile, the desktop app's environment, the client's own setting). A server whose variable is missing does not start; `check` tells you which. That includes non-secret names such as `PORT` if they appear in the `.env` file. Preview and import both end with the list of names to set.

## Undo

Before `import` changes anything it makes, next to the manifest:

- `mcp.json.catalogue-<timestamp>.bak`, a copy of the previous file with the same permissions (none if the manifest did not exist yet), and
- `mcp.json.catalogue-<timestamp>.json`, a small record: what was there, what was written (as a SHA-256), and which servers were added or replaced.

It then writes the new manifest to a temporary file in the same folder and renames it over the old one. Earlier backups are never overwritten or removed. Neither the manifest nor a backup is ever written through a symbolic link: the command refuses and says so.

`undo` uses the most recent record. It refuses if the manifest is no longer the file that import wrote (you or the app changed it since), and says so; `--force` restores anyway. Either way the file being replaced is kept as a new backup, and undo writes its own record, so **running `undo` again puts the imported version back**. Backups are plain files; delete old ones yourself when you are done.

## Check changes to client settings first

`export FILE TARGET` prints client settings for you to merge by hand. `catalogue diff` compares that output with the settings file you already have, without writing anything:

```sh
node agentsutra.mjs catalogue diff claude --settings ~/path/to/claude_desktop_config.json
```

It lists each exported server by name as **ADD** (not in your file), **CHANGE** (with the names of the fields that differ, and for `env` tables the variable names that are only on one side) or **SAME** (leave alone), then the names of other entries in your file, which the export does not touch. Only names are printed: never a value of an `env` entry, an argument, or anything else from your file. Only enabled manifest servers are exported.

`--settings` is always required; no default location is guessed. JSON targets may contain comments and trailing commas (VS Code, Zed). Codex files are read as TOML. Hermes files are read as JSON, or as block-style YAML for the `mcp_servers` part; anything fancier in the YAML (anchors, multi-line scalars, tabs) is refused with a message instead of guessed at.

## What the Go service stores

Read from `mcp_orchestrator/` at git revision `c4f52b6904a71b7dbb928d1c24ce6a66ebb94cd0`:

- `~/.mcp_orchestrator/server_state.json` (`internal/servers/manager.go`, `saveServerState`), mode 0600, a JSON object keyed by server id. Each record has `id, name, description, repo_url, install_path, command, args, env, port, status, logs, server_type, category, tools_count, sub_path`. `env` is always `null` in the file.
- `~/.mcp_orchestrator/<id>/.env` (`createEnvFile`), mode 0600, one `KEY=VALUE` line per variable the person entered when installing. Read back by `loadEnvFile`.
- The folder is `os.UserHomeDir()/.mcp_orchestrator` (`cmd/stdio/paths.go`).

Not read: the `config.json` at the root of `mcp_orchestrator/` (no Go code reads it), profile files under `profiles/` (the profile manager is never started by `main.go`, and profiles describe tool filtering, not servers), and the `~/.mcp_orchestrator/config.json` and `servers/*/config.json` written by `scripts/configure_remaining_servers.sh`. That script is not part of the service and its layout is different; it also writes example API keys into plain-text files, so check those files if you ran it.

If the folder holds install directories but no `server_state.json`, the Go service has not recorded them yet (it writes the file the first time it starts); the importer reports that and stops rather than guessing from folder names.

## What was and was not verified

- The fixture format was confirmed against real output: the Go service was built offline with Go 1.24 and its own code (`NewManager`, `createEnvFile`, `saveServerState`) was run against a temporary home with install folders present. The resulting `server_state.json` and `.env` have the shapes described above, and the importer reads that real output.
- Not run: `git clone`, `npm install` or `pip install` (they need the network), so a state file written after a real install was not produced. The records of an install differ only in `status` and in what is on disk.
- Not verified: starting any imported server through the launcher, or any third-party client reading what `export` prints. The Go service on Windows (the `venv\Scripts\python.exe` path is handled by reading the code, not by running it).
- The settings readers for TOML and YAML are small and cover the shapes `export` and the client guide describe. Real client files with unusual syntax may be refused.
