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

## Memory and skills

The Models page also holds the built-in agent's notes. **Memory** is `memory.md` in the data folder, shown to Sutra at the start of every session (up to 8,000 characters), and Sutra can add notes to it itself. **Skills** are folders containing a `SKILL.md` file in `skills/` inside the data folder, or in `.agentsutra/skills` or `.claude/skills` inside a project. The page lists the skills it finds and where they are.
