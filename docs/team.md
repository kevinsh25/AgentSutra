# Team runs

A team is one agent, the lead, that starts other sessions, the workers, watches them and reads their results. The lead gets six tools for this from a small MCP server that the app adds to the lead's session and to no other. Workers are ordinary sessions, each in its own Git worktree. You review them, and you do every merge, pick and hand-off yourself.

![The team page](team.png)

## Start a team

1. Open **New session** and choose **Team** above the project.
2. Pick the **Lead**. Agents that cannot lead are greyed out, with the reason when you point at them.
3. Tick the agents **Workers may use**. By default only the lead's own agent is ticked.
4. Set the **Limits**: the most workers **at a time** (default 3, at most 8), **in total** (default 8, at most 24), and the **Workers' mode**. The workers' mode defaults to the lead's mode and the list offers nothing more permissive than it.
5. Write the goal and press **Start team**.

A team needs a project that is a Git repository with at least one commit. The lead starts in a new worktree from the project's last commit, and every worker starts in a new worktree from that same commit. Uncommitted changes in your checkout are not seen by any of them.

## The team page

The sidebar shows the lead and its workers as one entry, like a comparison. Opening it shows the team page:

- the goal, the limits, whether the team is running, and **Stop team**;
- the lead, with a link to its conversation;
- a card for each worker: its title, agent, state, the files it changed, the project's check result if the project has a check, and the workers it was started after.

From a card you can open the worker's session (diff, commit, merge), stop it, pick it, or use **Share** to hand it off, download its patch or copy a review brief. A worker that asks for permission shows **Needs you** and what it asks; **Answer** opens it. Permission requests from workers come to you as they do for any session. The lead cannot answer them.

**Stop team** takes the team tools away from the lead at once, cancels workers that are waiting to start, and stops the current turn of the lead and every worker. Their changes stay in their worktrees.

## What the lead gets

The tools come from the MCP server `agentsutra_team`:

| Tool | What it does |
| --- | --- |
| `start_worker({ title, prompt, agent?, after? })` | Starts a worker in a new worktree. `agent` must be one you ticked; without it the lead's own agent is used if you ticked it. `after` lists workers that must finish first; the worker then starts with their changes applied in that order. Returns the worker's id. |
| `list_workers()` | Each worker's id, title, agent, state and number of changed files. States: `waiting_to_start`, `waiting_for_setup` (the project's [setup command](setup.md) is running in the worker's worktree), `working`, `needs_person` (this includes a setup that did not finish, which only the person can run again or skip), `finished`, `failed`, `stopped`. |
| `read_worker({ id })` | The state, the worker's last message (the last 4,000 characters), the changed files with line counts, and the check result if there is one. |
| `message_worker({ id, text })` | Sends a follow-up to a worker whose turn has ended. |
| `wait({ ids?, seconds })` | Returns when one of the named workers (or any) changes state, the team stops, or the time runs out, at most 100 seconds. |
| `stop_worker({ id })` | Stops a worker. One that is waiting to start never starts. |

The lead's first message explains the tools, the limits and that it cannot merge. It is shown in the lead's conversation.

### How `after` works

A worker started with `after` waits until each named worker has finished (its turn ended without an error and without being stopped). It is then created from the team's base commit, and each predecessor's changes are applied as uncommitted work, using the same patch code as **Hand off**. If one predecessor's changes do not apply on top of the earlier ones, the worker is not started: it is marked failed and its note names the worker whose changes did not apply. If the predecessors had already finished when `start_worker` was called, the tool's answer says so directly. If a predecessor fails or is stopped, the waiting worker is marked failed and never starts.

### Limits, counted by the app

- **Agents**: a worker can use only an agent you ticked. A request naming another is refused.
- **At a time**: workers that are working, waiting for you, or being created count. `start_worker` and `message_worker` are refused while the count is at the limit; a worker waiting for predecessors starts when there is room.
- **In total**: every worker the lead asked for counts, including ones that failed to start.
- **Mode**: workers run in the mode you chose. If you later make the lead more careful, new workers follow the lead's mode; they are never more permissive than the lead.
- **Spending**: workers are ordinary sessions, so their usage counts on the dashboard and toward the daily and monthly limits under **Settings**. When a limit is reached, the lead cannot start or message a worker. As for automations, only cost that agents report is counted, and a worker that is already running is not stopped.

## Which agents can lead

An agent can lead when AgentSutra can give it MCP servers. Every driver does today:

- **Claude Code** gets the server in `--mcp-config` (checked with Claude Code 2.1.348: the six tools are listed and the server shows as connected).
- **Codex** gets it as `-c mcp_servers.agentsutra_team...` flags, with `env_vars` naming the variables it forwards and a tool time limit of 130 seconds so `wait` is not cut off. Not checked with a real Codex here.
- **Agents that speak the Agent Client Protocol** (Gemini CLI, opencode, Goose, Hermes, custom agents, the demo agent) get it in `session/new`. They see the tools only if the agent starts the MCP servers it is given; the offline demo agent does not, so it can lead but will not start workers.
- **The built-in agent** connects to it with its own MCP client. In **Ask first** and **Auto-edit** it asks you before each team tool call unless you choose **Always allow**, and in **Plan only** it refuses them, so give a built-in lead **Full access** or expect prompts.

The **Share MCP servers** setting does not affect the team server: a lead always gets it, and workers never do.

## Security: what the lead can and cannot do

Treat the lead as untrusted. It may have read a file written to steer it.

The lead **can**: start workers with the agents you ticked, up to your limits, from the team's base commit; give them any prompt and title; read their state, last message, changed file names and counts, and check result; message idle workers; wait; stop workers. A worker does what its prompt says within its mode, with your operating system permissions, like any agent: a worker in **Full access** can run any command. Choose the workers' mode with that in mind.

The lead **cannot**: start a worker with an agent, folder, mode, command, check, setup step or environment you did not choose (requests with any field besides `title`, `prompt`, `agent` and `after` are refused); go past the limits; reach a session outside its team, including a plain session or another team's workers; read a worker's whole transcript, its files, or any path outside a worker's worktree (file names are relative, and paths of this computer are replaced in what it reads); change a setting; answer a permission request; merge, commit to the project, publish or pick; or make the app run a command. Titles and prompts from the lead are shown as plain text and sent to workers as text.

### The capability, and who can read it

The MCP server is `node agentsutra.mjs team-mcp`. It holds no launch token and no key. When a team starts, the app makes a random 256-bit capability for that team and keeps it in memory only: it is not written to `state.json`, a transcript, an export or a log. It reaches the MCP program in the environment variable `AGENTSUTRA_TEAM_KEY`, never on a command line, because command lines are visible to every user of the machine.

- The capability is accepted only on `POST /api/team-mcp/<team>/<tool>`, and those routes accept nothing else: not the launch cookie, not a paired device, not a request through the tunnel's port. They need a loopback connection, a loopback Host header and no Origin header, which a browser always sends with such a request.
- It opens nothing else: every other route refuses it.
- It stops working at once when you stop the team, when the lead's session is deleted, and when the app stops. After a restart a team that was running is shown as stopped, its workers keep their work, and the lead's tools are not resumed.

**Who can read it**: the lead agent, the MCP program, and every program the lead starts. Claude Code passes its environment on to the commands it runs, so a shell command of the lead can print the capability. Codex leaves variables whose names contain `KEY` out of its commands' environment by default; that was not checked here. An ACP agent receives it over its pipe. Other programs running as your user can read a process's environment, as they can already read the launch token. This is acceptable because the capability can do only what the lead's tools do, for that one team, and only while the team runs: someone holding it can start workers within your limits and read their results, nothing more.

## Limits and what is not done

- Team tools reach the app at `127.0.0.1` (or `[::1]` when the app listens there). An app started with `--host` set to another single address cannot be reached that way, so its leads get tools that fail.
- Waiting for workers costs nothing, but a lead that runs for a long time costs what its agent costs.
- A worker's `files` count compares its folder with the team's base commit, so a worker started with `after` counts its predecessors' changes too.
- There is no team view on a paired phone or tablet; workers' sessions and their approvals are there as usual.
- Untested on Windows and macOS by hand; the test suite runs there in CI.
