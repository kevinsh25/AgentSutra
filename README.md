# AgentSutra

[![AgentSutra CI](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kevinsh25/AgentSutra/actions/workflows/ci.yml)
[![MIT licence](https://img.shields.io/badge/license-MIT-128272)](LICENSE)

**A visual workspace for running and comparing coding agents.** AgentSutra is a local, open-source app that drives Claude Code, Codex, Gemini CLI and any agent that speaks the Agent Client Protocol from one window. Each session can work in its own Git worktree, you approve edits from a diff, and you merge the result you like. MCP servers are one integration inside it, shared with every agent.

It runs on your machine with Node.js 22 or newer. There is nothing to install besides the agents you already use: no package dependencies, no build step, no account and no telemetry.

![Three agents working on the same task in separate worktrees, shown in three columns with a merge button under each.](docs/compare.png)

*The screenshots use the offline demo agent that ships with the project, so you can reproduce them without an account.*

## Start

```sh
git clone https://github.com/kevinsh25/AgentSutra.git
cd AgentSutra
node agentsutra.mjs ui
```

The command prints a private link and opens it in your browser. Add a project folder, pick an agent, describe the task.

No agent installed yet? `node agentsutra.mjs ui --demo` adds a scripted offline agent that streams, plans, asks for approval and edits a notes file, so you can see everything work first.

Prefer a window of its own? The same app runs as a [desktop app](#desktop-app) with a tray icon and system notifications.

## What it does

- **A project dashboard.** One page shows what is running, what is waiting for your approval, what is ready to review, and how much disk space each worktree uses, with cleanup for the ones you no longer need.
- **One window for every agent.** Claude Code, Codex, Gemini CLI, opencode, Goose and Hermes are detected on your `PATH`. Any other ACP agent can be added with its command. Each uses its own login and its own subscription or key.
- **Compare agents on the same task.** Pick several agents and send one prompt. Each works in a separate worktree and branch. Read the results in columns and merge the one you prefer.
- **Teams.** One agent, the lead, splits a goal between worker sessions, each in its own worktree, and reads their results. You set how many workers it may start, how many messages it may send them, an optional spending cap and their permission mode, and you do every merge yourself.
- **Worktrees by default.** A session gets a private branch and folder, so parallel agents never share files and your checkout stays untouched until you merge. Commit, merge and discard from the app. The app's own Git commands never run a repository's hooks and never sign commits, so run your hooks yourself before publishing.
- **Setup and actions.** A project can keep one setup program that prepares each new worktree before the agent starts, such as `npm ci`, and up to 12 actions you run with one click in any session: Test, Lint, or a dev server that gets its own port per session. Only you can set them. Setup runs the repository's install scripts, so it is as trusted as the repository's content at that moment; in a worktree that already holds another agent's changes (a team worker started after another) it waits for you to choose Run setup or Continue without setup. Setup, actions, the check and the Commands panel are started without your saved keys, your model-key variables or the app's launch token in their environment. See [setup](docs/setup.md) and [actions](docs/actions.md).
- **Update from base, and undo a merge.** When the base branch has moved, the Changes panel shows how far a session is behind and merges the base in, with a checkpoint first. Conflicts can be aborted or handed to the agent; conflicts with no markers are settled by you with **Mark resolved**. After you merge a session, **Revert this merge** adds a revert commit. Not available for team sessions. See [review](docs/review.md).
- **Draft with a model.** In the Publish branch dialog and the Create pull request form, **Draft** asks one of your own model connections to write the commit message or the pull request text from the session's changes. You read and edit it; nothing is committed or created for you. A session started from an issue remembers it, and the form can add `Closes #N` (GitHub) or the issue key to the title (Linear, Jira).
- **Fork, and continue with another agent.** Fork a conversation from any of your messages into a new worktree with the files as they were then, or continue a session with a different agent or model. The new agent gets the earlier conversation as quoted background. See [sessions](docs/sessions.md).
- **Notifications on a paired phone.** Opt-in Web Push per device, with no relay and no content in the push: no session name, project or text. Not tried against real push services or a real phone. See [remote](docs/remote.md).
- **Preview.** While a project action that keeps running (a dev server) runs in a session, a Preview panel shows it in a sandboxed frame at `preview.localhost:<port>`, with a path bar, Reload, Open in browser and phone, tablet and full widths. It is offered when the app is open at `127.0.0.1`. Files shows Markdown rendered, with a switch to the source. See [preview](docs/preview.md).
- **Undo a turn.** The session's files are saved before each message you send. See what one turn changed, put the files back to before it, and undo that too. Your branch and commits are not touched.
- **Files and a terminal per session.** Read the session's folder as a tree with a read-only viewer, and open a real shell there. The Commands panel is still there for one-off command lines.
- **Approvals with diffs.** In *Ask first* mode an edit or command waits for you, with the proposed change shown as a diff. *Auto-edit*, *Plan only* and *Full access* are one click away, and you can change mode mid-session.
- **Review before you merge.** Comment on lines of a diff and send the comments back to the agent. Publish the session's branch, create and merge the pull request from the session, and watch its checks and reviews there. Turn on follow-up for a session and failing checks and new review comments go back to the agent by themselves, up to a number of rounds you set.
- **Answer from your phone.** Pair a phone or another computer with a one-time code and read sessions, answer approvals and send messages over a tunnel or certificate you control. A paired device cannot start sessions or change settings.
- **A live transcript.** Streaming replies, collapsed thinking, plans that tick off, tool calls with their output, a Stop button, and follow-ups that queue while the agent works. **Send now** gets a queued message to the built-in agent at its next step; for every other agent, Claude Code included, the button says **Stop and send** and does exactly that.
- **Carry on a conversation you started elsewhere.** Import a Claude Code or Codex conversation from that program's own saved files and continue it through the agent's own resume. Where that is not possible it comes in as history only, and the app says so.
- **An optional container for commands.** Give a project a sandbox and its check, setup, actions, the Commands panel and the built-in agent's shell run inside a container made with your own Docker or Podman: no network unless you allow it, only the session's folder shared, none of your keys. External agents and the terminal still run on your computer.
- **Shared MCP servers.** Define your Model Context Protocol servers once. Every agent session gets them through a launcher that reads secrets from your environment, so keys never enter a settings file.
- **Notifications.** Opt in under Settings to be told when a session needs approval, or finishes while you are looking elsewhere. Nothing asks for permission until you turn it on.
- **Automations.** Run a prompt on a schedule (an interval, a daily time or a cron expression), when a signed webhook is called, when a new GitHub issue has a label you named, or when checks fail on a branch. Each run is a normal session you can read and continue. The app can run in the background without a window, with limits on runs per day and on spending.
- **Start from an issue.** Pick an open issue from GitHub, Linear or Jira on the New session page and its text goes into the prompt box for you to read and edit. Nothing starts by itself.
- **Search, export and commands.** Search every session with Ctrl+K, export one as Markdown, and run a command line in a session's folder from the Commands panel. The same box is a command palette: type `>` for actions such as stop, commit or change mode. Dictation into the message box can be turned on under Settings.
- **Any model, with your own key.** Connect OpenRouter, OpenAI, Gemini, DeepSeek, Kimi, Qwen, Cloudflare, a local Ollama server or any of about fifty services under **Models**. Each connection becomes an agent you can run and compare like the others. Saved keys stay in a file only you can read, or in the system keychain if you choose that.
- **A built-in agent.** *Sutra* needs no other CLI. It runs those connections, and the Claude API, with file, search and shell tools, MCP tools, saved memory and skills. It reads attached files and images, summarises long conversations and can hand parts of a task to sub-agents.
- **Claude Code or Codex on another service.** For a connection with a compatible endpoint, the real Claude Code or Codex program can run against it, as one more agent to compare. The commands those programs run do not inherit the connection's key.
- **Yours to inspect.** Sessions are plain JSON files in `~/.agentsutra`. The server listens on loopback only and requires the launch token.

![A session with a plan, tool calls and the approved edit on the left, and the changes panel with a diff and merge button on the right.](docs/session.png)

## Dashboard

![The dashboard: one session waiting for approval, a board of sessions by state, and the disk space used by worktrees.](docs/dashboard.png)

The dashboard opens first once you have sessions. Sessions are sorted into *Working*, *Needs you*, *Ready to review*, *Failed* and *Done*. A comparison run is one card. Below the board, each worktree is listed with its branch, its unsaved changes and its size, and can be discarded from there.

Two cleanup buttons remove merged worktrees and leftover folders. They only ever delete inside AgentSutra's own worktrees folder, never touch a session that is running or waiting, and skip a merged worktree that has changes made after the merge. See [the dashboard guide](docs/dashboard.md).

## Agents

| Agent | How it connects | Approvals | Status |
| --- | --- | --- | --- |
| Claude Code | `claude` stream-JSON protocol | Per tool, with diffs | Tested against the real CLI (2.1): turns, approvals, resume, stop |
| Codex | `codex app-server`, one process per session. Without it, `codex exec --json` for *Plan only* and *Full access* | Per command and per patch, with diffs | Approval protocol checked against the real Codex 0.178.0 with a local stand-in for the model. Not yet run with a signed-in account |
| Gemini CLI | Agent Client Protocol (`gemini --acp`) | Per tool | Handshake checked against Gemini CLI 0.73. Full turns tested with the demo ACP agent only |
| opencode, Goose, Hermes | Agent Client Protocol | Per tool | Presets, not yet run against the real tools |
| Any ACP agent | Your command | Per tool | Add it under **Agents** |
| Sutra (built in) | Claude API or an OpenAI-compatible API | Per tool, with diffs | Tested against local API stand-ins. Not yet run against a live API |
| A model connection | Sutra, through the service's OpenAI-format or Anthropic-format API | Per tool, with diffs | Same as Sutra. No service in the catalogue has been called live yet |
| Claude Code or Codex on a connection | The real program, pointed at the connection's address with its key | As for that program | Off until you turn it on for a connection. Tested with stand-ins for the program and the service |

If a preset does not work with your version of a tool, please [open an issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose) with the version number.

### Permission modes

| Mode | Claude Code and Sutra | Codex | ACP agents |
| --- | --- | --- | --- |
| Ask first | Asks before edits and commands | Asks before file changes and all but a few read-only commands | Asks whenever the agent requests permission |
| Auto-edit | Edits freely, asks before commands | Edits inside the workspace, runs commands in its sandbox, asks to go outside it | Switches the agent to its own auto-edit mode when it has one |
| Plan only | Read-only planning | Read-only sandbox | Switches the agent to its own plan mode when it has one |
| Full access | No prompts | No sandbox and no prompts | Every permission request is approved for you |

The Codex column describes a Codex that has an app-server. A Codex without one cannot ask, so *Ask first* and *Auto-edit* stop with a message that says why instead of running without asking; *Plan only* and *Full access* still run. [The agents guide](docs/agents.md) has the details.

### The built-in agent

On its own, Sutra uses the Claude API and reads its credentials from your environment.

```sh
ant auth login            # or: export ANTHROPIC_API_KEY=...
node agentsutra.mjs ui
```

With the Claude API it uses `claude-opus-5-5` by default, with adaptive thinking and prompt caching. On the first-party API it also turns on server-side refusal fallbacks, so a request the model declines can be retried by the API on another model. Change the model under **Agents → Sutra**. To use another service, add a connection under **Models**. The `ant` sign-in and `ANTHROPIC_AUTH_TOKEN` are only ever sent to `https://api.anthropic.com`.

Sutra can give a self-contained piece of work to a sub-agent, a fresh copy of itself that returns only its final answer. Up to three run at once and at most eight per turn, they are read-only unless given every tool, and their edits and commands go through the same approval prompts, each naming the sub-agent that asks. Sub-agents given every tool share one folder. When a conversation fills the model's context window, Sutra summarises the older part and says so in the transcript. You can attach files and images to a message. See [the Sutra guide](docs/sutra.md) and [long sessions](docs/sessions.md).

Notes saved with its `remember` tool go to `~/.agentsutra/memory.md`. Skills are folders with a `SKILL.md`, read from `~/.agentsutra/skills`, `.agentsutra/skills` and `.claude/skills` in the project. A project's `AGENTS.md` or `CLAUDE.md` is included in its instructions.

## Models

![The Models page with five connections: two ready with saved keys, one local server, one missing a key and one with an address to complete.](docs/models.png)

**Models → Add a model** lists the services AgentSutra knows the address of. Pick one, paste your key, name a model, and it appears in **New session** as its own agent, for example "DeepSeek · deepseek-chat". Put several in one comparison run to see different models attempt the same task.

| Group | Services |
| --- | --- |
| Model makers | Anthropic, OpenAI, Google Gemini, xAI, Meta (Muse Spark and the Llama API), Mistral, DeepSeek, Cohere, Perplexity |
| Gateways | OpenRouter, Vercel AI Gateway, Cloudflare AI Gateway, OpenCode Zen, Requesty, AIHubMix, GitHub Models, Hugging Face |
| Hosted open models | Groq, Cerebras, Together, Fireworks, DeepInfra, SambaNova, NVIDIA, Hyperbolic, Venice, Chutes, Featherless |
| Cloud platforms | Cloudflare Workers AI, Azure OpenAI, Amazon Bedrock, DigitalOcean |
| China | Moonshot (Kimi), Zhipu (GLM), Alibaba (Qwen), MiniMax, Volcengine (Doubao), Baidu, Tencent, SiliconFlow, StepFun, 01.AI, iFlytek, Baichuan, ModelScope |
| On your machine | Ollama, LM Studio, llama.cpp, vLLM, Jan, LiteLLM |
| Other | Any service with an OpenAI-compatible or Anthropic-compatible API |

A key you paste is saved in `~/.agentsutra/secrets.json`, readable only by your user account. It is never sent back to the browser, never written to a transcript or log, and only sent to the address it was saved for. If you would rather not save it, leave the field empty and set the environment variable the form names. **Test** checks the key and lists the service's models.

The addresses come from each service's documentation and none has been called from here yet, so expect to correct some. Every address is editable. Details are in [the models guide](docs/models.md).

## Review

In a session's **Changes** panel you can comment on any line of the diff and send all comments to the agent as one message. **Publish branch…** shows what it will do, then commits and pushes the session's own branch to your remote. **Create pull request…** shows the title, text, base branch and repository before anything is sent, and **Merge pull request…** shows the state of the checks and asks you to confirm. Both go through the GitHub command-line tool (`gh`), which must be installed and signed in; so does the panel's view of checks and reviews for the current head commit. Failing checks and review comments can be sent to the agent after you have seen the message, marked as other people's text. With **Follow-up** on for a session, the app does that by itself for a limited number of rounds, and pushes the branch afterwards only if you turned that on too. AgentSutra writes to GitHub only when you click Create or Merge, or through a follow-up push you turned on. It posts no comments, never force-pushes, pushes only the session's own branch and never reads "no checks" as passing. Publish is refused for a repository whose own Git config names a program to push with. See [the review guide](docs/review.md).

## From your phone

```sh
node agentsutra.mjs ui --port 4517 --remote --public-host mypc.tail1234.ts.net
tailscale serve --bg --https=443 http://127.0.0.1:4518
```

Remote access is off unless you pass `--remote`, and it needs an encrypted way in that you provide: a tunnel such as Tailscale that serves the name, or your own certificate. You pair a device with an eight-character code made at the computer. A paired device can read sessions and diffs, answer approvals one at a time, send messages and stop an agent. Everything else is refused on the server, including starting sessions, settings, keys, the Commands panel and any permission that lasts. Read [the remote access guide](docs/remote.md) before turning it on; it lists what this does and does not protect against. No real tunnel or phone has been used to test it yet.

## In the background

```sh
node agentsutra.mjs serve              # the app with no browser window
node agentsutra.mjs link               # print the private link of the running instance
node agentsutra.mjs service install    # write a unit that starts it when you log in
```

Automations need the app to be running. `serve` runs it without a window, and `service install` writes a systemd user unit, a launchd agent or a Task Scheduler task, which it enables only with `--enable`. One AgentSutra runs per data folder: a second `ui`, `serve` or desktop app on the same folder is refused with a message that names the first. Each automation can limit its runs per day, wait for its previous run, and catch up once after the app was closed or the computer slept. Daily and monthly spending limits hold back scheduled runs. They count the cost agents report for every session, including ones you start by hand; sessions that report no cost count as zero. The dashboard shows usage for today, 7 days and 30 days. Besides a schedule, an automation can start from a webhook (`POST /hooks/<id>`, signed with a secret shown once), a new labelled GitHub issue, or failed checks on a branch; these run at most 24 times a day unless you change that. What a trigger brings is quoted to the agent as outside text and never chooses the agent, the folder or the mode. See [the automations guide](docs/automations.md). The macOS and Windows service files have not been loaded on a real system yet.

## Benchmarks

`bench/` is a small kit for running the same coding tasks with different agents and keeping the raw measurements, including runs that did not work ([guide](docs/benchmarks.md)). Each run gets its own temporary Git repository and worktree session, and the runner records the change, the time, the approvals and the result of the task's check as one JSON file. The files that make up each check are restored from the starting commit before the check runs, and a run whose agent changed them is flagged and never counted as a clean pass. Records name no folder on your machine and hide keys. The report ranks nothing: the sample is small, and the published results come from the offline demo agent and say nothing about any real agent.

## Desktop app

The desktop app is the same interface in its own window, built with Electron. It adds a tray or menu-bar item with live counts, a badge for sessions that need approval, and notifications that keep arriving while the window is closed to the tray.

```sh
cd desktop
npm install
npm start          # run it
npm run dist       # build an installer for the system you are on
```

Installers are built for macOS (`.dmg`), Windows (`.exe`) and Linux (`.AppImage`, `.deb`). They are **not code signed** yet, so macOS and Windows warn before the first launch. The build workflow signs and notarises once certificates are added, and a signed build can download an update, check that it comes from the same signer and is newer, and install it when you agree; none of that has run on a real signed build. [The desktop guide](docs/desktop.md) explains what you will see and how to run from source instead. All three are built by a workflow on GitHub; only the Linux build has been started and tested.

The web app can also be installed from the browser as a standalone window (Chrome and Edge: *Install AgentSutra* in the address bar). It still needs `agentsutra ui` running.

An npm package (`npx agentsutra`), a Homebrew formula and a winget manifest are prepared but not published. [The install guide](docs/install.md) says which ways work today.

## Studio

Studio is the smaller task board released as [1.2.0-beta.1](https://github.com/kevinsh25/AgentSutra/releases/tag/v1.2.0-beta.1). It gives several agents the same task as a one-shot command, runs the same check on every result, and lets you select a patch, hand it to another agent or copy a review brief with a digest. It never applies a patch to your checkout.

```sh
node agentsutra.mjs studio --demo                       # two scripted fixes for a checkout bug, offline
node agentsutra.mjs studio /path/to/project --parallel 2
```

The app now has the same four things: a project check that runs on each candidate, a pick, hand-off to another agent, and a downloadable patch with a review brief. See [checks, picks and hand-offs](docs/compare.md). Studio and the app still do not share sessions, and Studio stays available as `agentsutra studio` for now. See [the Studio guide](docs/studio.md) and [the design notes](docs/field-notes.md).

## Trust and safety

- The app serves `127.0.0.1` only. The link printed at startup carries a random token, which becomes an `HttpOnly` cookie. Requests without it, from another site, or addressed to another host name are refused.
- Agents run with your operating system permissions, exactly as they do in a terminal. A worktree protects your checkout from half-finished edits. It is not a sandbox. A project's optional container sandbox covers the commands the app runs for it, not the external agents themselves ([guide](docs/sandbox.md)).
- *Full access* removes every prompt. Use it for work you would be comfortable running unattended.
- Remote access is off by default. With it on, a paired device can approve what an agent asks for, so pair only devices you control and keep *Ask first* for work you answer away from the desk.
- The Commands panel, the Terminal panel and project checks run programs on your computer with no sandbox, unless the project has one; the terminal never does. Only you can type a command or set a check; nothing an agent writes becomes one. A paired device has no terminal, no file view and no commands.
- Running Claude Code or Codex on a model connection gives that connection's key to that program. It is off until you turn it on.
- MCP secrets are read from environment variables when a process starts; only the variable names are stored. Model keys can come from environment variables too, or be saved in `~/.agentsutra/secrets.json`, which is not encrypted and is readable only by your user account, or in the system keychain if you choose that under Settings. [The keys guide](docs/keys.md) says what each protects against.
- A webhook automation adds one address, `/hooks/<id>`, that answers without the launch token. It accepts only a body signed with that automation's secret, and it is reachable from outside your computer only if you run remote access and switch that on for the automation.
- Text from issues, review comments, check names and webhook bodies was written by other people. It is shown as plain text and quoted to agents as outside text; it cannot set a command, a mode or a setting.
- A team's lead agent can start worker sessions without asking you each time, within the limits you set when starting the team. Workers never get a mode more permissive than the one you chose.

Read [SECURITY.md](SECURITY.md) for the full model and how to report a problem.

## MCP from the terminal

The original manifest commands are unchanged and work without the app.

| Command | Result |
| --- | --- |
| `check FILE` | Validate a manifest and the environment variables it names, without printing secrets |
| `probe FILE [--json]` | Start each enabled server, negotiate MCP, list its tools and shut it down |
| `export FILE TARGET` | Print client settings that start each server through the launcher. Targets: `codex`, `claude`, `claude-code`, `vscode`, `gemini`, `antigravity`, `opencode`, `hermes`, `kiro`, `zed` |
| `run FILE NAME` | Launch one server for a host over stdio |
| `catalogue preview`, `import`, `undo`, `diff TARGET` | Add the servers of the original Go catalogue (`~/.mcp_orchestrator`) to a manifest, switched off, with a backup and an undo, and show what `export` would change in a client's settings file. See [the catalogue guide](docs/catalogue.md) |

```sh
node agentsutra.mjs probe examples/demo.json
```

See the [client guide](CLIENT_INSTALLATION_GUIDE.md) for manifest details. The app keeps its own manifest at `~/.agentsutra/mcp.json` in the same format.

## Known limits

- The app is developed on Linux. macOS and Windows run the same test suite in CI and must pass. Nobody has used the app by hand on Windows yet.
- No model service in the catalogue has been called live. Addresses and model names are taken from documentation, and a model that cannot call tools can answer but not edit files.
- Automations run only while the app is running, in a window or with `agentsutra serve`. A run that was due while it was closed is skipped unless the automation is set to catch up once.
- Remote access has been tested by sending requests the way a tunnel would. No real tunnel, proxy or phone has been used. The background service has not been started through systemd, launchd or Task Scheduler.
- Publishing a branch, creating and merging a pull request, reading its status, and the GitHub issue and failed-check triggers are tested against a local Git remote and a stand-in for `gh`, not against GitHub. Linear and Jira have been called only through stand-in servers.
- Spending limits count only the cost an agent reports. Many agents and model services report none.
- A worktree starts from the last commit, so uncommitted changes in your project are not visible to the session. The app tells you when that applies.
- A dev server started as an action keeps running if the app is killed instead of closed; after a restart it shows as stopped and its port may still be taken.
- Codex asks for approval only through its app-server. Where that is missing or cannot start, *Ask first* and *Auto-edit* are refused. This was checked with Codex 0.178.0 and no account.
- The Commands panel is not a terminal; a program that needs input or a TTY belongs in the Terminal panel. The terminal needs `python3` or `script` on macOS and Linux and is not available on Windows yet.
- The desktop installers are unsigned, and only a signed build updates itself. Nothing is published to npm, Homebrew or winget yet. The macOS and Windows installers build, but have not been started yet. There is no phone app.
- The system keychain option has been tested with stand-ins for the macOS, Linux and Windows tools, not with a real keychain.
- Checkpoints cover files Git does not ignore, in a Git repository, up to a size limit. Ignored files such as `node_modules` are neither saved nor restored.
- The container sandbox was checked with a real Docker engine on Linux for the ways out that the review found; day-to-day use, Podman, macOS and Windows are untested. It does not cover external agents, MCP servers, the built-in agent's file tools or the terminal. As root it runs only if you tick a box that says so.
- Importing was checked against the shape of real Claude Code files; the Codex importer was written from the known format and has not met a real file. Resuming an imported conversation was tested with stand-ins for both programs.
- A project that was not a Git repository when you added it stays that way for the app. After `git init`, remove the project and add it again.
- Team runs were tested with a scripted lead. Claude Code lists the team tools; no real model has led a team yet.
- Pull requests from the app, checkpoints, the Files and Terminal panels, triggers, issue intake, the keychain option and team runs have been run on Linux only. CI has not yet run them on macOS and Windows.
- One app runs per data folder. Starting the desktop app while `agentsutra ui` or `serve` uses the same folder is refused; use `agentsutra link` to open the one that is running.
- The earlier [Go backend](mcp_orchestrator) and [macOS app](mcp_orchestrator_ui) for the MCP catalogue remain in the repository as separate, experimental components. `catalogue import` brings their servers into the shared manifest, but cannot carry over a server's working folder or any secret value: it lists the variable names for you to set.

## Project

- [Roadmap](ROADMAP.md) and [release notes](CHANGELOG.md)
- Guides: [agents](docs/agents.md), [the built-in agent](docs/sutra.md), [models and keys](docs/models.md), [checks, picks and hand-offs](docs/compare.md), [review and pull requests](docs/review.md), [search, export, long conversations and attachments](docs/sessions.md), [commands panel](docs/commands.md), [dashboard](docs/dashboard.md), [automations and running in the background](docs/automations.md), [remote access](docs/remote.md), [benchmarks](docs/benchmarks.md), [importing the Go catalogue](docs/catalogue.md), [desktop app](docs/desktop.md) and [Studio](docs/studio.md)
- [Contributing](CONTRIBUTING.md): the whole test suite runs offline with `npm test`
- [Third-party notices](THIRD_PARTY_NOTICES.md) for the two small libraries bundled with the web interface

Maintained by [Kevin Shah](https://github.com/kevinsh25). Released under the [MIT licence](LICENSE).
