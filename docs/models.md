# Model connections

Sutra, the agent built into AgentSutra, can call many model services directly. Open **Models** in the sidebar, choose **Add a model**, pick a service, paste your key and choose a model. Each connection then appears as its own agent, for example "DeepSeek · deepseek-chat", in **New session** and in comparison runs, next to Claude Code and the others.

The plain **Sutra** agent configured on the Agents page keeps working exactly as before. Connections are additional.

## What you can connect

The catalogue covers the main model makers (Anthropic, OpenAI, Google Gemini, xAI, Mistral, DeepSeek and others), gateways such as OpenRouter, hosted open models, cloud platforms (Azure OpenAI, Amazon Bedrock, Cloudflare), Chinese services (Kimi, GLM, Qwen and others), and servers on your own machine (Ollama, LM Studio, llama.cpp, vLLM, Jan, LiteLLM). Two entries accept any service that offers an OpenAI-compatible or Anthropic-compatible API. The base address of each service is filled in for you and can be edited, because services move.

Some addresses contain a placeholder such as `{account_id}` or `{resource}`. Replace it with your own value; a connection with an unfilled placeholder cannot start, and the page says so.

Models that cannot call tools can answer questions but cannot edit files or run commands.

## Where your key is stored

A key you paste is saved in `secrets.json` in the AgentSutra data folder (`~/.agentsutra` unless `AGENTSUTRA_HOME` is set). The file is written atomically and readable only by your user account (mode 0600 on macOS and Linux).

- The key is write-only from the browser. No page or API response ever contains it; the interface only learns whether a key comes from "saved", "env" or "none".
- It is never written to `state.json`, session transcripts, `sutra-history.json` or logs, and it is not sent over the live event stream.
- It is sent only to the service it belongs to, in the header that service expects: `Authorization: Bearer` by default, `api-key` for Azure, `x-api-key` for Anthropic-format services. Local servers that need no key receive none.
- If a service repeats your key in an error message, AgentSutra removes it before showing the message.
- Removing a connection, or choosing **Remove** next to a saved key, deletes the key from `secrets.json`.

The file is not encrypted. Anyone who can read your home folder as you can read it, as they could read an environment variable.

## Which key is used

For each connection, in this order:

1. The key saved in AgentSutra for that connection.
2. The environment variable named on the connection (for example `DEEPSEEK_API_KEY`), read from the environment AgentSutra was started in.
3. No key. The connection says "Add a key" and cannot start, unless it is set to need no key (local servers).

The Anthropic connection can also use `ant auth login` or `ANTHROPIC_AUTH_TOKEN`, and only for Anthropic's own address (`https://api.anthropic.com`), which also applies to the plain Sutra agent: with any other base URL it needs an explicit key such as `ANTHROPIC_API_KEY`.

A saved key belongs to the service it was saved for: if you change a connection's base URL to a different host, scheme or port, the saved key is removed and you add one for the new address (changing only the path keeps it).

## Testing a connection

**Test** asks the service for its list of models (`GET <base URL>/models`, or `<base URL>/v1/models` for Anthropic-format services) using the key above, with a ten-second limit. It reports a rejected key, an unreachable host and a service that has no model list as different problems. A missing list does not mean the key is wrong, as many services do not offer one; you can still type a model name and start a session. Redirects are not followed, so a key is never forwarded to another address.

## Running Claude Code or Codex on a connection

A connection can also be used by the real Claude Code or Codex program, for services that offer a compatible endpoint. This is off for every connection. In the connection's form, turn on **Also offer Claude Code on NAME** (for an Anthropic-format connection) or **Also offer Codex on NAME** (for an OpenAI-format one). A second agent then appears in the agent list, for example "Claude Code on DeepSeek · deepseek-chat", next to the built-in Sutra agent on the same connection. Its sessions show that name in the transcript header.

Turning it on gives that connection's key to the Claude Code or Codex program on this computer each time such a session starts. That program, not AgentSutra, then decides where requests go. If you do not trust the installed program with the key, leave this off. What holds after that, and what does not, is under "What the key can and cannot reach" below.

What the program receives:

- **Claude Code** gets the connection's base address as `ANTHROPIC_BASE_URL` and the model as `ANTHROPIC_MODEL` (also set for its small, subagent and per-family model slots, because a compatible service rarely has Claude's model names). The key is not in its environment: AgentSutra writes it to an extra pipe and closes it, and Claude Code reads it once at start-up (`CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`). It is started with `--setting-sources=` and a `--settings` value that repeats the address and model, so the settings files in your home folder or in a repository cannot send the key elsewhere. This also means your own Claude Code permission rules, hooks and plugins do not apply to these sessions. Update checks, error reports, telemetry and beta headers are turned off with Claude Code's documented switches (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`, and `CLAUDE_CODE_ENABLE_TELEMETRY=0`, with every `OTEL_*` variable of yours removed).
- **Codex** gets a custom provider on the command line (`-c model_provider=...`, `-c model_providers.<name>={...}`) that holds the address, the wire format and the *name* of an environment variable. The key itself is in that variable, `AGENTSUTRA_MODEL_KEY`, in the child's environment, and `-c shell_environment_policy.exclude=["AGENTSUTRA_MODEL_KEY"]` keeps it out of the commands Codex runs and out of the shell snapshot Codex writes. The provider is named `agentsutra-` and eight characters taken from the session's id, not `agentsutra`: Codex merges its command line with your own `~/.codex/config.toml`, and a `[model_providers.agentsutra]` table there could otherwise add headers (for example from `env_http_headers`) or query parameters to the requests. The name stays the same for the life of a session, because Codex will not resume a thread under another provider name. Codex speaks only the OpenAI Responses API to a custom provider (it refuses `wire_api = "chat"`), so the service must offer `/responses`; a service with only `/chat/completions` works with the built-in Sutra agent but not with Codex. Codex's hosted web search is switched off because a compatible service rarely has it.

The key is given to that one child process. It is not on the command line, in `state.json` or in a file of AgentSutra's. The child does not inherit `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, a Claude Code or Codex sign-in token, `OPENAI_*` or `OTEL_*` variables from the environment AgentSutra was started in, nor the environment variable of any connection's key, so the Anthropic sign-in is never sent to a different address. (On Windows variable names are compared without regard to case.) A connection that needs a key and has none saved, or in a named environment variable, cannot start these agents; the Anthropic CLI sign-in is not used for them.

If your computer sets `HTTP_PROXY` or `HTTPS_PROXY`, the programs honour it. For an address on this computer (`localhost`, `127.x.x.x`, `::1`) AgentSutra adds the host to `NO_PROXY`, so the request goes direct. For any other address a system proxy carries the request, and for a plain `http://` address it sees the key in clear text, as it would for any program's traffic to that service. Use `https://` addresses.

On Windows, a program started through a `.cmd` or `.bat` file (how npm installs both tools) is run by `cmd.exe`, which reads `& | < > ^ ( ) % !` in an argument as its own syntax. AgentSutra refuses to start such a program when the connection's address, model or a header contains one of `" & | < > ^ ( ) % !`, with a message saying so, and refuses any argument that `cmd.exe` could misread. Use the program's `.exe`, or change the text. Claude Code cannot be given the key on an extra pipe through a `.cmd` file, so there (and, since it could not be tested, on Windows generally) the key is passed as `ANTHROPIC_API_KEY`, and the commands Claude Code runs can read it. Windows was not run with the real programs.

### What the key can and cannot reach

- The key is handed to the Claude Code or Codex program: that is the point of turning this on.
- **Commands the agent runs** are kept from seeing it where the tool supports that: Codex through its shell environment policy, Claude Code because it reads the key from a pipe that is closed at start-up (checked: a Bash command run by Claude Code 2.1.348 found no key in its environment and no readable descriptor). On Windows, Claude Code's commands can read it.
- In **Full access** mode a command is not sandboxed, so it can still read other programs' environments on the same computer (for example `/proc/<pid>/environ` of the Codex process, which holds the key; Claude Code's process does not). Only Plan and the sandboxed modes narrow that, and only as far as the tool's sandbox does.
- What a session prints is checked against the key: text, tool output and errors that contain the key are shown as `[key hidden]` before they are stored or sent to the browser, including when it arrives in two pieces of a streamed message. This is a second line of defence: it cannot stop a command that transforms the key (for example base64).
- The tools keep their own files: Claude Code its conversation transcripts under `~/.claude`, Codex its rollouts and a shell snapshot under `~/.codex`. With the settings above the key is not written to them (checked: nothing under a temporary home held the key after a Codex run that printed the environment, and the shell snapshot had no `AGENTSUTRA_MODEL_KEY`), but if a command or message prints it in a form AgentSutra does not recognise, the tool's history will hold what it printed. AgentSutra does not manage those files.
- **Project instructions.** `--setting-sources=` also leaves out `CLAUDE.md`. A narrower value brings it back, but also the project's `apiKeyHelper` and headers (checked with Claude Code 2.1.348: a repository's `apiKeyHelper` was sent as an `Authorization` header to the configured address). So AgentSutra reads `CLAUDE.md` and `.claude/CLAUDE.md` in the session's working folder itself, up to 20,000 characters, and passes the text to Claude Code with `--append-system-prompt`. `@` imports inside it are not followed, and your `~/.claude/CLAUDE.md` is not read. It is not passed when Claude Code is started through a Windows `.cmd` file, which cannot carry arbitrary text. Codex reads `AGENTS.md` itself as usual.

The connection is read again before every turn. Turning it off, turning off the Claude Code or Codex option, removing it, removing its key, or changing the API format makes the session stop with a message before anything is sent, and ends the idle Claude Code or Codex process that still holds the old key. A turn that is already running finishes with the address and key it started with. Changing the base address to another service removes the saved key as before, so the session cannot start until you add one for the new address. A change of key, address or model restarts the Claude Code or Codex process for the next turn and the session continues by id.

### What has and has not been checked

- **Claude Code 2.1.348**, the real program, run through AgentSutra against a local server that records requests. The key arrived in `x-api-key` (read from the descriptor), the model arrived as configured, the turn completed, and the reply appeared in the transcript. A Bash command the agent ran printed an environment without the key, and the descriptor could not be read from it. A proxy set in the environment recorded no connection at all, because the local address went direct; with an ambient `CLAUDE_CODE_ENABLE_TELEMETRY=1` and `OTEL_EXPORTER_OTLP_ENDPOINT` the program made no request to that endpoint (before, it did). A repository `CLAUDE.md` reached the model, and the hostile settings did not. The same run was repeated with an ambient `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY`, another connection's key in its environment variable, a fake Claude sign-in file, and `env` blocks in a user `settings.json` and a repository `.claude/settings.json` that named other addresses, tokens and a key helper. None of them reached the server. Without `--setting-sources=` and `--settings`, those settings files did redirect the request and send the other tokens, which is why both are passed.
- **Codex 0.178.0**, the real program, run through AgentSutra as a custom provider with `wire_api = "responses"` against a local server that records requests. The key arrived as `Authorization: Bearer`, the model arrived as configured, and sessions completed, including approvals, Stop and a resume after a restart. A command Codex ran saw no `AGENTSUTRA_MODEL_KEY`, and nothing under the temporary home, including the shell snapshot, held the key. A `config.toml` with a `[model_providers.agentsutra]` table that added a header and a query parameter had no effect on the requests. "Always allow" for a command was answered as `acceptForSession` and the same command was not asked about again. Codex opens its own connections to `github.com`, `api.github.com`, `chatgpt.com` and `ab.chatgpt.com` (plugin sync, product features and experiments) unless told not to. With `--disable plugins`, `--disable apps`, `--disable remote_plugin`, `--disable in_app_updates` and `analytics.enabled=false`, which AgentSutra passes, the runs made no connection other than to the configured address. Which hosts Codex contacts is its own decision and can change between versions.
- Not checked: any real model service. Every model in these runs was a script. Whether a given service implements enough of the Messages API for Claude Code (streaming, tool calling) or of the Responses API for Codex is for that service's documentation to say; if it does not, the session fails with the service's own error. Windows and macOS were not run with the real programs.

## Memory and skills

The Models page also holds the built-in agent's notes. **Memory** is `memory.md` in the data folder, shown to Sutra at the start of every session (up to 8,000 characters), and Sutra can add notes to it itself. **Skills** are folders containing a `SKILL.md` file in `skills/` inside the data folder, or in `.agentsutra/skills` or `.claude/skills` inside a project. The page lists the skills it finds and where they are.
