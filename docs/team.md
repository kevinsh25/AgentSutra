# Team runs

A team is one agent, the lead, that starts other sessions, the workers, watches them and reads their results. The lead gets six tools for this from a small MCP server that the app adds to the lead's session and to no other. Workers are ordinary sessions, each in its own Git worktree. You review them, and you do every merge, pick and hand-off yourself.

![The team page](team.png)

## Start a team

1. Open **New session** and choose **Team** above the project.
2. Pick the **Lead**. Agents that cannot lead are greyed out, with the reason when you point at them.
3. Tick the agents **Workers may use**. By default only the lead's own agent is ticked.
4. Set the **Limits**: the most workers **at a time** (default 3, at most 8), **in total** (default 8, at most 24), the most **messages to workers** the lead may send (default three times the workers in total, at most 200), an optional **spending cap** in US dollars (empty means none), and the **Workers' mode**. The workers' mode defaults to the lead's mode and the list offers nothing more permissive than it.
5. Write the goal and press **Start team**.

A team needs a project that is a Git repository with at least one commit. The lead starts in a new worktree from the project's last commit, and every worker starts in a new worktree from that same commit. Uncommitted changes in your checkout are not seen by any of them.

## The team page

The sidebar shows the lead and its workers as one entry. Opening it shows the team page. A team is not a comparison: its sessions show a **Team** link instead of **Compare**, the lead cannot be picked, and a hand-off from one of its sessions starts an ordinary session that is not part of the team. The team page shows:

- the goal, the limits, the messages used and (with a cap) the cost reported so far, whether the team is running, stopped or finished, and **Stop team**;
- the lead, with a link to its conversation;
- a card for each worker: its title, agent, state, the files it changed, the project's check result if the project has a check, and the workers it was started after.

From a card you can open the worker's session (diff, commit, merge), stop it, pick it, or use **Share** to hand it off, download its patch or copy a review brief. A worker that asks for permission shows **Needs you** and what it asks; **Answer** opens it. Permission requests from workers come to you as they do for any session. The lead cannot answer them.

**Stop team** takes the team tools away from the lead at once, cancels workers that are waiting to start, and stops the current turn of the lead and every worker. Their changes stay in their worktrees.

### When a team ends

A team is **finished** by itself when the lead's turn has ended and no worker is working, waiting for you or waiting to start for a few seconds, or when you close the lead's session (remove its worktree). Then the capability is dropped, workers that were waiting to start do not start, and workers that are running carry on. A call to a team tool after that is refused with a plain message.

You can still write to the lead afterwards. That does **not** reopen the team: the tools are gone, and the lead says so if it tries one. A new team is a new team. A lead that has ended its turn while it still needs a worker should have called `wait`, which keeps its turn open. Deleting the lead's session, or restarting the app, stops the team.

## What the lead gets

The tools come from the MCP server `agentsutra_team`:

| Tool | What it does |
| --- | --- |
| `start_worker({ title, prompt, agent?, after? })` | Starts a worker in a new worktree. `agent` must be one you ticked; without it the lead's own agent is used if you ticked it. `after` lists workers that must finish first; the worker then starts with their changes applied in that order. Returns the worker's id. |
| `list_workers()` | Each worker's id, title, agent, state and number of changed files. States: `waiting_to_start`, `waiting_for_setup` (the project's [setup command](setup.md) is running in the worker's worktree), `working`, `needs_person` (this includes a setup that did not finish, which only the person can run again or skip), `finished`, `failed`, `stopped`. |
| `read_worker({ id })` | The state, the worker's last message (the last 4,000 characters), the changed files with line counts, and the check result if there is one. |
| `message_worker({ id, text })` | Sends a follow-up to a worker whose turn has ended. Counts toward the message limit. |
| `wait({ ids?, seconds })` | Returns when one of the named workers (or any) changes state, the team stops, or the time runs out, at most 100 seconds. |
| `stop_worker({ id })` | Stops a worker that is working. One that is waiting to start never starts. A worker that has already finished is left as it is, and the answer says so. A worker stopped while working is shown as stopped until it takes another turn. |

The lead's first message explains the tools, the limits and that it cannot merge. It is shown in the lead's conversation.

### How `after` works

A worker started with `after` waits until each named worker has finished (its turn ended without an error and without being stopped). It is then created from the team's base commit, and each predecessor's changes are applied as uncommitted work, using the same patch code as **Hand off**. If one predecessor's changes do not apply on top of the earlier ones, the worker is not started: it is marked failed and its note names the worker whose changes did not apply. If the predecessors had already finished when `start_worker` was called, the tool's answer says so directly. If a predecessor fails or is stopped, the waiting worker is marked failed and never starts.

### Limits, counted by the app

- **Agents**: a worker can use only an agent you ticked. A request naming another is refused.
- **At a time**: workers that are working, waiting for you, or being created count. `start_worker` and `message_worker` are refused while the count is at the limit; a worker waiting for predecessors starts when there is room.
- **In total**: every worker the lead asked for counts, including ones that failed to start.
- **Mode**: workers run in the mode you chose. If you later make the lead more careful, new workers follow the lead's mode; they are never more permissive than the lead.
- **Messages**: the lead may send at most the number you set to workers over the life of the team. When it is reached `message_worker` is refused, and the refusal says so.
- **Spending cap** (optional): the reported cost of the lead and all workers together. Checked before every `start_worker` and `message_worker`, and when a waiting worker is about to start. A worker that is already running is not stopped. Only cost that agents report is counted, in the same US dollars as the limits under **Settings**.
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

The lead **cannot**: start a worker with an agent, folder, mode, command, check, setup step or environment you did not choose (requests with any field besides `title`, `prompt`, `agent` and `after` are refused); go past the limits (workers at a time and in total, messages, the spending cap); reach a session outside its team, including a plain session or another team's workers; read a worker's whole transcript, its files, or any path outside a worker's worktree (file names are relative, and paths of this computer are replaced in what it reads); change a setting; answer a permission request; merge, commit to the project, publish or pick; or make the app run a command. Titles and prompts from the lead are shown as plain text and sent to workers as text.

### The capability, and who can read it

The MCP server is `node agentsutra.mjs team-mcp`. It holds no launch token and no key. When a team starts, the app makes a random 256-bit capability for that team and keeps it in memory only: it is never written to `state.json`. It reaches the MCP program in the environment variable `AGENTSUTRA_TEAM_KEY`, never on a command line, because command lines are visible to every user of the machine.

While the team lives, the capability is also one of the values the app removes wherever it removes saved API keys: from transcript items as they are written, stored and sent to the browser and to paired devices, from exports, from search results and from the output of commands and checks. If a file gets the lead to run `env`, the transcript shows `[key hidden]`. A value split across two streamed chunks of one reply can show as two fragments in the live view, never whole, and the stored reply has it removed. The **terminal** is exempt: its screen is not read by the app, so only its environment is cleaned. The first message to the lead (the goal you typed) is yours and is not changed.

- The capability is accepted only on `POST /api/team-mcp/<team>/<tool>`, and those routes accept nothing else: not the launch cookie, not a paired device, not a request through the tunnel's port. They need a loopback connection, a loopback Host header and no Origin header, which a browser always sends with such a request.
- It opens nothing else: every other route refuses it.
- It works only while the lead is in a turn: a call that arrives when the lead is idle, stopped or closed is refused. This also covers an agent process that is still alive after its turn ended.
- It stops working at once when you stop the team, when the lead's session is deleted or closed, when the team finishes by itself, and when the app stops. After a restart a team that was running is shown as stopped, its workers keep their work, and the lead's tools are not resumed.

**Who can read it**: the lead agent, the MCP program, and every program the lead starts. Claude Code passes its environment on to the commands it runs, so a shell command of the lead can print the capability. Codex leaves variables whose names contain `KEY` out of its commands' environment by default; that was not checked here. An ACP agent receives it over its pipe. Other programs running as your user can read a process's environment, as they can already read the launch token. This is acceptable because the capability can do only what the lead's tools do, for that one team, only while the team runs and only while the lead is in a turn: someone holding it can start workers within your limits and read their results, nothing more.

**Workers and depth**: workers are not given the team tools, and the app adds the team server to the lead's session only. That is a matter of what the app hands out, not a wall. A worker with shell access runs as you and could find the capability (for example in the lead's process environment) and call the tools while the lead is in a turn. What it could do then is the same as the lead can: start more workers, message them, read them, within the team's limits (workers in total and at a time, messages, the spending cap, the agents and mode you chose). It cannot raise a limit, merge, publish or answer a permission request. Choose the workers' mode with that in mind.

**Git in a worker's folder**: a worker that can write files in its worktree could replace the folder's `.git` file with one that points at a repository it wrote, whose configuration names a program to run. The app never follows that file. When it makes a worktree it checks, without running Git there, that `.git` is a plain file that points at exactly one entry in the project's own list of worktrees and that the entry points back, and it records the result. Every Git command it runs later in that folder (the diff panel, a commit, a publish, the patch it hands to the next worker (`after`), to a reviewer or to a hand-off) names the recorded repository itself, so a replaced `.git` is not used. The patch is refused when `.git` no longer matches the record, and the diff panel shows the folder as not Git, with a note that says why. Hooks never run for the app's own Git commands. See [the sandbox guide](sandbox.md#git-commands-the-app-runs).

## Limits and what is not done

- Team tools reach the app at `127.0.0.1` (or `[::1]` when the app listens there). An app started with `--host` set to another single address cannot be reached that way, so its leads get tools that fail.
- Waiting for workers costs nothing, but a lead that runs for a long time costs what its agent costs.
- A worker's `files` count compares its folder with the team's base commit, so a worker started with `after` counts its predecessors' changes too.
- There is no team view on a paired phone or tablet; workers' sessions and their approvals are there as usual.
- Untested on Windows and macOS by hand; the test suite runs there in CI.
