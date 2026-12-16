# Setup commands

A session that runs in its own worktree starts from a fresh checkout of the last commit. It has no `node_modules`, no virtual environment and no build output, so an agent's first command, or the project's [check](compare.md), can fail only because nothing was installed. A setup command is one program the app runs in each new worktree before the agent is sent anything, for example `npm ci`.

## Set one

1. Open the **Dashboard** and find the project under **Projects**, or open **New session** and choose the project. Click **Add setup…** (or **Edit setup…** / **Setup…** if one is set).
2. Type the program in the first box: a name such as `npm`, or a full path. Put each argument on its own line, for example `ci`.
3. Set a time limit (1 to 7200 seconds, 900 by default).

The rules are the ones a check has, and the same code enforces them. The program is started directly, not through a shell, so quotes, `&&`, pipes and variables mean nothing special and each line is passed as one argument. To run several steps, put them in a script in the repository and run that, for example `node` with `scripts/setup.mjs`. On Windows a `.cmd` or `.bat` program cannot take an argument containing `" % ! ^ & | <` or `>`.

**A setup command runs a program on your computer under your user, with no sandbox.** It runs inside the new worktree, so it also runs whatever the repository's own install scripts do. Only you can set or change it, in the app's project settings. No agent or model can: the app reads it from its own settings and from nowhere else, so a file in a repository, a prompt, a hand-off or an automation cannot add or alter one.

## When it runs

- Once for each new session that gets its own worktree: a single session with **Worktree** on, every candidate of a comparison, and the new session a hand-off creates. In a hand-off it runs after the candidate's changes have been applied, so an install sees the changed manifest.
- In the session's folder, which is the project's folder inside the worktree.
- Before the first message reaches the agent. The message is shown as held, and it is sent as soon as setup ends with exit code 0. Messages you add meanwhile wait behind it.
- Not for sessions that work in the project folder directly, and not again on later turns.

Each candidate of a comparison runs its own setup at the same time as the others. An install that is heavy on disk or network is heavy once per candidate.

## What you see

The session opens with a setup block above the conversation: the command, whether it is running, finished or did not finish, and its output. The block is open while setup runs and whenever it needs you; click its heading to open or close it. The app keeps the last 48,000 characters of combined output in `setup.log` in the session's data folder, readable only by you. Saved API keys, and the keys read from the environment variables your model settings name, are replaced with `[key hidden]` before the output is stored or shown. Other secrets a program prints are not recognised.

## When it does not finish

If the program exits with another code, runs past its time limit or cannot be started, the block says which, with the output, and the agent is not started. The session is listed under **Needs you** and nothing is sent until you choose:

- **Run setup again** runs the project's setup command as it is now, so you can correct the command in the project settings first, or fix what it needed.
- **Continue without setup** sends the held message to the agent in the folder as it is. The failed result stays on the session.

**Stop setup** ends a running setup and the programs it started, then asks the same question. The session's own **Stop** button ends setup and drops the messages that were waiting, as it does for a turn; the next message you send is held again until you have answered.

While setup runs, or waits for your answer, the session takes no check, commit, merge or hand-off. Deleting the session, discarding its worktree or closing the app stops setup and everything it started first, and waits for the programs to end before a folder is removed. After a restart, a setup that was running shows as stopped and asks before anything is sent.

## How it works with the rest of the app

- **Sandbox.** When the project has a [sandbox](sandbox.md), setup runs in the container, with the same mounts, limits and environment as a check, and the program and its arguments are passed as they are. It needs the network: with the sandbox's network off, an install that downloads packages fails, and the image should already hold what the install needs. If the container cannot start, setup does not run on your computer instead; it ends as not finished and asks you.
- **Checkpoints.** The first message is held while setup runs, and its [checkpoint](checkpoints.md) is taken after setup has ended, right before the agent is given the message. "Restore to before this message" therefore keeps what setup installed and undoes what the agent did. A restore is refused while setup is running or waiting for your answer, and setup is refused while files are being restored.
- **Team runs.** The lead and each worker start in new worktrees, so setup runs for each. A worker's first message is held like any other. While a worker's setup runs, the lead's tools show the worker as `waiting_for_setup`, not `working` and not finished. If it did not finish, they show `needs_person`, and the team page lists the worker as **Needs you** with the reason. Only you can run setup again or continue without it: the lead has no tool for either, and cannot change the setup command.
- **Automations and triggers.** A session an automation starts in a worktree is set up too. If setup fails nobody is there to answer, so the run is recorded in the run history as "Setup did not finish", the session waits under **Needs you**, and **No overlap** counts it as not finished, so the next run does not start on top of it until you answer. Runs started by a webhook or an issue work the same way.
- **Pull request follow-up.** No follow-up turn is sent while setup is running or waiting for your answer.
- **Send now.** While setup runs or waits, a queued message cannot be sent now; the app says why. It goes out when setup is done.
- **Imported sessions.** An imported session works in the project folder, not a worktree, so setup does not run for it. The same holds for a session started with **Worktree** off.
- **Terminal, Files and Commands.** They are your own and stay available while setup runs.
- **Bulk cleanup.** A session whose setup is running is busy, like one running a command.
- **Paired devices.** A device sees whether setup is running, failed or passed, because that is part of the session's state. It is not shown the program or its arguments, and it cannot read the setup output, run it again or continue without it: those routes are closed to devices. A device can use **Stop**, which it can already use to stop an agent; that ends setup the same way and drops the messages that waited.
- **Issue intake, hand-offs, comparisons.** Sessions started from an issue go through the same new-session path, and a hand-off or a comparison runs setup in each new worktree, as described above.

## For scripts

These use the same private link and cookie as the rest of the app. Requests without the token, from another site or with a different host name are refused.

| Request | What it does |
| --- | --- |
| `PATCH /api/projects/:id` with `{ "setup": { "command", "args", "timeoutSeconds" } }` or `{ "setup": null }` | Sets or removes the project's setup command. The only request that can. |
| `GET /api/sessions/:id/setup` | Returns `{ setup, output }`. |
| `POST /api/sessions/:id/setup` with `{ "action": "retry" }` or `{ "action": "continue" }` | Runs setup again, or lets the agent start without it. |
| `DELETE /api/sessions/:id/setup` | Stops a running setup. |
