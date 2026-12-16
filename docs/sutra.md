# Sutra, the built-in agent

Sutra is the agent that runs inside AgentSutra, on the Claude API or any model connection (see [models](models.md)). This page covers its sub-agents. Sub-agents are new, and so far they have only been tested against local stand-ins for the model API, not against a live service.

## Sub-agents

Sutra has a tool called `task`. It hands a self-contained piece of work to a fresh copy of Sutra and returns that copy's final answer. Use it for a long search or an independent sub-problem whose details the main conversation does not need, and so that several such pieces can run at the same time. The model decides when to call it; the prompt tells it to use `task` for independent work and not for a single quick lookup.

A `task` call has three inputs:

- `description`: a few words, shown in the transcript.
- `prompt`: the full instructions. The sub-agent sees nothing else from the main conversation, so the prompt has to say what to look at and what to report.
- `tools` (optional): `"read"` (the default) lets it read, list and search files. `"all"` gives it the same tools as the main agent, including edits, commands and MCP tools, except `task`: a sub-agent cannot start sub-agents.

The sub-agent uses the same connection and model as the main agent, the same system prompt (project instructions, saved memory and skills included) and its own empty history. Its last message goes back to the main agent as the tool result, cut at 20,000 characters with a note if it is longer. If a sub-agent fails, for example because the model service returns an error, or is stopped, the main agent gets an error result that says why and carries on.

### Limits

- Several `task` calls in one reply run at once, at most three at a time. The rest wait and show "Waiting for a free slot".
- A sub-agent makes at most 30 model requests. If it has not finished by then it returns an error result and the main agent can retry with a narrower task.
- The main agent can start at most 8 sub-agents in one turn. Places are counted in the order of the calls, before you are asked about anything, so calls over the limit return an error result at once without a prompt. A place whose approval you decline (or that Stop cancels) is given back, since no sub-agent ran in it. The count starts again with your next message.
- Within one reply, the main agent's own calls (edits, commands and so on) run first, one after another, and the sub-agents start after they have finished. Sub-agents given `"all"` share one folder with each other, so two of them can overwrite each other's edits; give each its own files, or use `"read"`.
- The API format cannot change in the middle of a conversation. If you change it in Settings while a turn is running, the turn stops with an error and the conversation stays as it was; switch the setting back, or start a new session.
- A sub-agent does not summarise its conversation when it gets long, as the main agent does. If its context window fills, it stops with an error result that says so.

### Permissions

Sub-agents do not weaken the permission rules. Every tool call a sub-agent makes goes through the same checks as the main agent's, in the session's current mode:

- **Ask first**: a sub-agent with `"all"` asks you before each edit and command. The request says which sub-agent is asking. Declining works as it does for the main agent: the sub-agent is told, and adjusts.
- **Auto-edit**: edits inside the working folder go ahead, commands ask.
- **Plan only**: a sub-agent can only read, whatever `tools` it was given. It cannot save notes with `remember` either, and neither can the main agent.
- **Full access**: nothing asks.
- Reading or writing outside the working folder asks in every mode except Full access, and cannot be allowed for the whole session.
- **Always allow** applies as it does for the main agent: it covers that one tool for the rest of the session, whoever asked: the main agent and every sub-agent. A request raised by a sub-agent says so under the prompt.

A `task` call with `"read"` needs no approval. A `task` call with `"all"` asks first in Ask first and Auto-edit mode and shows the prompt, and each edit and command inside it is then asked about as well. Allowing the task does not allow what it does.

If you press **Stop**, or delete or discard the session, the main agent and every running sub-agent stop, and no further request is sent. A model connection that is turned off or removed under Models stops them before their next request. Stop reaches model requests, commands and file searches at once; a tool from an MCP server takes no stop signal, so Stop may wait up to a few seconds for a slow one.

### What you see, and what the main agent sees

The transcript has one item for each `task` call: its description, a live line with the sub-agent's latest tool call, and when it has finished, its request count, tokens and time. Open the item to see the prompt, the sub-agent's steps (titles and whether each succeeded, not their output) and the final answer. A permission request raised by a sub-agent appears in the transcript like any other. The sub-agent's name is the description the model wrote, shown on one line and cut at 80 characters.

The main agent sees only the final answer. The sub-agent's tool calls and their output are not added to the main conversation. That is the point: a search that reads fifty files costs the main conversation a paragraph. The steps are kept for display only and are not saved for resuming. If AgentSutra restarts while a sub-agent is working, the item is shown as stopped and the work is not resumed.

Conversations started before this feature keep the tool list they began with and do not have `task`. Start a new session to use it.

### Cost

Sub-agents spend tokens. Each one makes its own model requests, and every request carries the system prompt and tool list again. The tokens of all sub-agents are added to the session's usage and to each item's count, so the total is higher than the same work done in the main thread would have been; what you gain is a smaller main conversation and parallel work. A sub-agent's tool list differs from the main agent's, so on services that cache prompts it does not reuse the main conversation's cache, though sub-agents started with the same `tools` setting can share one. Three sub-agents at once can mean three times the request rate against your service's limits. For a single quick lookup, a direct call is cheaper.
