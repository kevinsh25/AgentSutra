# Actions

A project can keep a few named programs that you run in a session's folder with one click: **Test**, **Lint**, **Dev server**. They are called actions. They sit in a strip above the conversation, one button each, with the state of the last run and its output.

An action is the same kind of thing as the project's [check](compare.md) and its [setup command](setup.md): one program with fixed arguments. The difference is that you start it, whenever you like, in whichever session you are looking at, and that a project can have up to 12.

## Set them

1. Open the **Dashboard** and find the project under **Projects**. Click **Add actions…** (or **Actions…** if some are set).
2. Click **Add an action**. Give it a name, such as `Test`.
3. Type the program in the first box: a name such as `npm`, or a full path. Put each argument on its own line, for example `test`.
4. Set a time limit (1 to 7200 seconds, 900 by default), or tick **Keeps running** for a program that does not end by itself (see below).
5. Reorder with **Move up** and **Move down**, remove with **Remove**, then **Save**.

The rules are the ones a check has, and the same code enforces them. The program must be a plain name or a full path; a relative path with a slash is not accepted in the settings. The program is started directly, not through a shell, so quotes, `&&`, pipes and variables mean nothing special and each line is passed as one argument. To run several steps, put them in a script in the repository and run that, for example `node` with `scripts/lint.mjs`. On Windows a `.cmd` or `.bat` program cannot take an argument containing `" % ! ^ & | <` or `>`.

The program is given your environment without the app's own secrets (saved keys, keys read from environment variables your model settings name, the launch token and a team's capability), as the terminal and the Commands panel are. It is looked up in your `PATH` without empty and relative entries and started by the absolute path found; a program that is not installed is refused with "not found on your PATH" and never replaced by a file of the same name in the folder. In a sandbox the lookup happens inside the container, with the image's own `PATH`.

**An action runs a program on your computer under your user**, in the session's folder, unless the project has a [sandbox](sandbox.md): then it runs in the container, with the same mounts, limits and environment as a check. It runs whatever the repository's own scripts do. Only you can set or change actions, in the app's project settings.

### Nothing is imported from the repository

The app does not read `package.json`, a `Makefile`, a `justfile` or any other file in a repository to find actions, and it never will. A file in a repository is written by whoever wrote the repository, or by an agent, and it must never turn into a command the app runs with your permissions. If you want your `npm run test`, type it here once.

For the same reason no session, hand-off, automation, team, issue, webhook, agent or model request can carry or change an action. The app reads them from its own settings and from nowhere else.

## Run one

Click an action's button. It starts in the session's folder, which is the worktree for a session that has one, and the strip shows **Running**, then **Exit 0**, **Exit 3** (the code), **Stopped**, **Timed out** or **Did not start**. Click **Output** to read what it printed, live; the app keeps the last 48,000 characters of combined output in `action-<id>.log` in the session's data folder, readable only by you. Saved API keys, and the keys read from the environment variables your model settings name, are replaced with `[key hidden]` before the output is stored or shown. Other secrets that a program prints are not recognised.

- One instance of each action runs per session at a time. Different actions can run together.
- **Stop** ends the program and everything in its process group. A program that detaches itself (`docker compose up -d`, a daemon that calls `setsid`) is not in that group and keeps running, and nothing portable can find it. When the app can tell that the port of a server is still in use after Stop, the strip says so. Stop such programs yourself.
- Actions are your own, like the Commands panel and the terminal. You can run them while the agent works and while files are shown or changed.
- If you remove an action, or change its program, arguments or whether it keeps running, while it runs, the app stops that run in every session of the project and waits for it to end before it answers the save. A removed action that still runs is listed so you can stop it, and a plain one still holds up commits.
- You cannot start one while the session's [setup](setup.md) is running or waiting for your answer (it failed, was stopped, or was held back, also after a restart), while files are being restored, or while the session's branch is being published.
- A restore of files to an earlier message is refused while an action is running, as it is for a terminal. A commit, a merge, a hand-off and publishing wait for an action that is not a server to end, as for a check; a server that keeps running does not hold them up.
- Deleting the session, discarding its worktree and closing the app stop what is running first, and wait for it to end before a folder is removed.
- After a restart an action that was running shows as stopped. It is not started again by itself. If the app was killed instead of closed, a server it started can still be running; stop it yourself.

## A dev server that keeps running

Tick **Keeps running** for a program such as `npm run dev`. It has no time limit and keeps running across turns until you press **Stop**, delete or discard the session, or close the app.

Each session's instance is given a free port on this computer's loopback address in the environment variable `PORT` (and, with the same value, `AGENTSUTRA_PORT`). The app picks a different port for each session and action, so several worktrees can run the same dev server side by side. While it runs, the strip shows a link next to the button, and the session's header has a **Preview** button that shows the page in a frame (see [preview](preview.md)). The link is `http://localhost:<port>` when the app is open at `127.0.0.1`, and `http://127.0.0.1:<port>` when it is open at `localhost`: never the name the app itself is on, because the app's cookie would be sent to the program. Whether there is a link is decided when the action starts; changing the sandbox's network setting meanwhile does not change a running one.

- **The port is picked, then released.** The app asks the system for a free port and closes it again before the program starts, so another program can take it in between. The action then fails to bind and shows its own error; start it again.
- **The program has to read `PORT` itself.** Many dev servers do; some need a flag, which you can put in the arguments, but the app does not put the port into the arguments for you.
- **The app does not check that the program listens on that port.** If it listens somewhere else, the link will not open anything.
- Only an action that keeps running is given `PORT`. A plain action gets the environment as it is.

### In a sandbox

A program in a container is not reachable from this computer unless a port is published. The app publishes exactly one port, the one it picked, and only when the project's sandbox network setting is **On**, as `127.0.0.1:<port>:<port>`: this computer only, never your network. With the network **Off** (the default), nothing is published, the strip says that there is no link, and the program still gets `PORT`. The program has to listen on all addresses inside the container (for example `0.0.0.0`). No sandbox default is changed for an action: no extra capabilities, no extra mounts and no environment from your computer. See [sandbox](sandbox.md).

## Agents do not run actions

In this version agents are not told that actions exist, cannot start or stop them, and cannot read their output through the app. An agent with a shell can still run any program its permission mode allows, as before.

## Paired devices

A paired device cannot see an action, its command line or its port, cannot run or stop one, and cannot set them. These routes are closed to devices, and a device is not sent the project's actions or the sessions' action state.

## For scripts

These use the same private link and cookie as the rest of the app. Requests without the token, from another site or with a different host name are refused.

| Request | What it does |
| --- | --- |
| `PATCH /api/projects/:id` with `{ "actions": [{ "id", "name", "command", "args", "timeoutSeconds", "longRunning" }] }` or `{ "actions": null }` | Replaces the project's actions. The only request that can set them. `id` can be left out for a new action. `timeoutSeconds` is `null` for an action that keeps running, and only for such an action. At most 12. |
| `GET /api/sessions/:id/actions` | Returns `{ actions: [{ id, name, longRunning, status, exitCode, startedAt, finishedAt, port, reach }] }`. `status` is `idle`, `running`, `passed`, `failed`, `stopped` or `error`. `reach` is `local`, `published` or `none` for a running server. No command lines. |
| `GET /api/sessions/:id/actions/:actionId` | Returns `{ action, output }`. |
| `POST /api/sessions/:id/actions/:actionId` | Starts the action. The body is ignored: it cannot name a program. |
| `DELETE /api/sessions/:id/actions/:actionId` | Stops it and what it started. |
