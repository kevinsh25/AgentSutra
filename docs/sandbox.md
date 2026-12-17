# Sandbox

A project can have a **sandbox**. With it on, some of the commands the app runs for that project's sessions run inside a container instead of directly on your computer. The container is made with your own `docker` or `podman`. AgentSutra does not install, start or download anything for it.

Without the setting, nothing changes: every command runs on your computer as you, as before. A worktree is not a sandbox.

## What runs in the container

- The built-in agent's shell tool (`bash`), including when a sub-agent uses it.
- The project's check.
- The project's [setup command](setup.md) and [actions](actions.md).
- The Commands panel.

## What does not

Say this to yourself before you rely on it:

- **External agents** (Claude Code, Codex, Gemini CLI, opencode, Goose, Hermes and ACP agents) still run on your computer, because they need their own sign-in files. The sandbox does not contain them.
- **The built-in agent's file tools** (read, write, edit, list, search) read and write the session's folder directly from the app. They already ask before touching a path outside it.
- **MCP servers** run on your computer.
- **The per-session terminal** is not sandboxed. It is your own shell, as you.
- Remote sandboxes (SSH, Modal, Daytona) do not exist. Only a local docker or podman.

## Turn it on

On the dashboard, in the project list, choose **Sandbox…** next to the check.

| Setting | Meaning |
| --- | --- |
| Engine | `docker` or `podman`, found on your `PATH`. |
| Image | A name such as `node:22` or `ghcr.io/acme/tools:1`. It must already be on your computer. |
| Network | **Off** (default): the container has no network. Package installs and downloads fail, so the image should hold the toolchain. **On**: the engine's default bridge network. The container can reach the internet and, usually, other machines on your local network. |
| Memory, CPUs, most processes | Limits for each container. Defaults: 2048 MB, 2 CPUs, 512 processes. |

**Check** runs `<engine> version` and `<engine> image inspect <image>` and tells you what it found. If the image is missing it shows the exact line to run yourself, for example `docker pull node:22`. The app never pulls an image, because that downloads and trusts code from the network.

### Choosing an image

Use an image that already holds what your commands need: the language, the package manager and the tools. With the network off, nothing can be installed while a command runs. Build or pull the image yourself, then use **Check**. Commands run with your own user id and group id (the ones AgentSutra runs as), whatever user the image names, with every Linux capability dropped, so tools that need root will not work.

### Running as root

If AgentSutra itself runs as root (user id 0), commands in the container would run as root too, and files they make in the session's folder would belong to root. The sandbox then refuses to start, and **Check** says so, unless you tick **Run as root in the container** in the project's sandbox settings (`"runAsRoot": true` in the API). Even then every capability is dropped and `no-new-privileges` is set, but root in a container is closer to root on the computer than any other user, so start AgentSutra as your own user when you can. On Windows the setting does nothing.

`devcontainer.json`, `Dockerfile` and similar files in a repository are **not read**. A repository could then choose its own image or mounts, and run code you did not pick. Only you set the sandbox, in the app.

## What the container gets

Each command runs in a fresh container that is removed when it ends:

```
run --rm -i --init --name agentsutra-<random> --pull never
    --label agentsutra.session=<id> --label agentsutra.home=<hash of the data folder>
    --workdir /work --mount type=bind,src=<session folder>,dst=/work
    --network none|bridge --cap-drop ALL --security-opt no-new-privileges
    --pids-limit N --memory Nm --cpus C --user <uid>:<gid>
    --env HOME=/tmp --env TERM=dumb --env LANG=C.UTF-8
    <image> /bin/sh -c <your command>
```

- **Mounts.** The session's folder (the worktree, or the project folder for a session that works there directly) at `/work`, read and write. What is laid over it depends on the folder:
  - **A worktree.** Its `.git` file is laid over it read-only, and the main repository's Git folder is mounted read-only at its own path, so `git status`, `git diff` and `git log` work.
  - **The top of a repository** (a session that works in the project folder). Its `.git` folder is laid over it read-only.
  - **A folder with no `.git` at its top** (a project that is not a repository, or a subfolder of one). An empty, read-only folder of the app's is laid at `/work/.git`, so `git init` at the top of `/work` fails and nothing there can look like a repository. To mount over it, the engine makes an empty `.git` folder in the session's folder; the app removes it again when the container ends, if it is still empty.
  - A `.git` at the top that is a link is refused.

  Nothing else: not your home folder, not the AgentSutra data folder, not the engine's socket.
- **Committing is done by the app** (the Commit button). `git commit` inside the container fails, because the Git folder is read-only. It is read-only on purpose: a process that could write hooks or configuration there could try to make Git run its program on your computer.
- **The app's own Git does not trust the folder.** Each Git command the app runs names the repository it recorded when the project was added or the worktree was made, and never looks for one in the folder, so a Git folder made later by a container (or by anything else) in a subfolder, or at the top of a folder that was not a repository, is not used. The diff panel then says "A Git folder appeared in this session's folder after it started. AgentSutra does not use it." See [Git commands the app runs](#git-commands-the-app-runs).
- **Folder names.** The engine reads each `--mount` as one line of comma-separated `key=value` fields, the way a CSV file is read: a comma starts a new field, a double quote starts a quoted one, and a line break ends the line. A folder whose path held one of these could add a field, such as a second source folder or a missing `readonly`. So the sandbox refuses to start, and says why, when a folder it would mount has a comma, a double quote, a line feed or a carriage return in its path, or starts with `-`. Rename the folder or one above it. `=` and `:` are allowed: each field is split at its first `=` only, and `--mount` does not split at colons.
- **Refused folders.** The sandbox will not start when the session's folder is, or holds, your home folder, the data folder (`~/.agentsutra`) or the root of a drive, or when a link points there.
- **Environment.** The container gets no environment from your computer: no model keys, no `AGENTSUTRA_` variables, no tokens. Only `HOME=/tmp`, `TERM` and `LANG`.
- **Your command is one argument.** The line you or the agent wrote is passed after `-c` as one argument to the engine, which is started without a shell. A check's program and arguments are passed as they are, with no shell at all.
- **Time limits, output limits and key hiding** are the same as without a sandbox.

## A dev server's port

A [long-running action](actions.md) is given a port in the environment variable `PORT` (and `AGENTSUTRA_PORT`), as it is without a sandbox. That number is the only thing added to the container's environment, and it is the app's own, not read from your computer.

- **Network off (the default):** nothing is published. The container cannot be reached from your computer, so the app shows no link and says so. Turn the network on if you want to open the server in your browser.
- **Network on:** the app publishes that one port with `--publish 127.0.0.1:<port>:<port>`, so only this computer can open it. The program must listen on all addresses inside the container (for example `0.0.0.0`), because a program that listens only on the container's own loopback address cannot be reached through a published port.

Nothing else about the container changes for an action.

## When it cannot start

The command is refused, with a message that says what to do, and is never run on your computer instead. That covers: no `docker` or `podman` on `PATH`, the engine not running, the image not on this computer, a folder the sandbox refuses (including a path with a comma, a double quote or a line break), AgentSutra running as root without **Run as root in the container**, or a container that fails to start (the engine reports exit code 125).

## Stopping

Stop, a time limit, deleting the session and closing the app end the container with `<engine> kill <name>`, not only the engine's client program. If the app is killed, containers it left behind are removed the next time it starts. They are found by the labels above and only those; containers without both labels are never touched.

## Limits

- It is not a guarantee. A flaw in the kernel or in the engine can let a program out.
- Rootful Docker means the engine itself runs as root. A person who can use the Docker socket already has full control of the computer. Rootless Docker or podman is safer.
- With the network on, a container can reach your local network and anything on it.
- Files a container writes in the session folder are still files in your worktree. A build script, a `Makefile` or a Git folder it made in a subfolder runs when **you** run it from a terminal. The app's own Git does not use such a Git folder, but your terminal, your editor and their plugins can. Review what a session changed, as you do now.
- A `.gitattributes` file in the worktree can name a filter, a diff driver or a merge driver for its files, but only by name: the program behind a name comes from Git configuration, which a container cannot write. The app runs no external diff or text conversion. A filter or merge driver that **you** configured in your own Git settings does run when the app's Git checks files out, merges, or reads the worktree for a diff or a commit, so a session can choose which of your own filters applies to its files.
- The sandbox settings are not shown to paired remote devices beyond a yes or no for the project.
- Windows and macOS path sharing is untested. On Windows, the engine must be able to mount the worktree folder.
- `podman` is run with `--userns keep-id` so files keep your user id. Untested.
- Project benchmarks (`bench/`) do not use the sandbox.

## Git commands the app runs

The diff panel, the dashboard, the files panel, Commit, Publish, checkpoints, hand-offs, teams, scheduled runs, imports, cleanup and benchmarks all run Git through one helper (`core/git.mjs`; checkpoints use the same settings through their own runner). With or without a sandbox:

- **The repository is named, never found.** When a project is added, the app records whether its folder is in a Git repository and where that repository's Git folder is. When it makes a worktree, it checks the worktree's `.git` file by reading it, without running Git there: it must be a plain file that points at exactly one entry in the repository's own list of worktrees, and that entry must point back at the worktree. Every Git command then gets `GIT_DIR` and `GIT_WORK_TREE` from that record. A folder that was not a repository when it was added stays "not Git"; to start using Git there, remove the project and add it again. A worktree whose `.git` no longer matches gets no Git at all, with the message "The .git entry in this session's folder does not point to the project's repository, so the app will not run Git there."
- **Settings that name a program are switched off on the command line**, which wins over every config file: hooks point at an empty folder of the app's (no hook runs, including for Commit and Publish), `core.fsmonitor=false`, no pager, no editor, `commit.gpgSign=false`, `tag.gpgSign=false`, `push.gpgSign=false`, `submodule.recurse=false`, `core.untrackedCache=false`, `gc.auto=0`, `maintenance.auto=false`. Diffs use `--no-ext-diff --no-textconv`, and status and diff use `--ignore-submodules=all`. Commands that do not use the network get `protocol.allow=never` and no credential helper.
- **Environment.** `GIT_*` variables that would point Git somewhere else or name a program (`GIT_DIR`, `GIT_CONFIG`, `GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`, `GIT_ASKPASS` and the rest) are dropped from the environment Git gets. Your own global and system config files are still read.
- **Hooks named in config.** Newer Git versions can run hooks listed by name in the config (`hook.<name>.command`), which the hooks folder setting does not cover. The app refuses Commit, Merge, Publish and making a worktree in a repository whose config has such a line, and says why.
- **Config that includes a file in the worktree.** A repository whose config uses `include.path` or `includeIf` to read a file inside the work tree gets no Git in the app, because a session could write that file.

What is still possible:

- **Without a sandbox, an agent runs as you.** It can write the repository's real `.git/config` (or the main repository's, from a worktree), for example a `filter.<name>.clean` command together with a `.gitattributes` line, and the app's next diff or commit then runs that program, as you. The settings above do not cover filters and merge drivers, because switching them off would change the files Git writes for projects that use them (Git LFS, for example). Any agent that runs as you can also run programs directly, so this adds nothing it could not already do; it is the reason to use the sandbox for agents you do not trust.
- **With a sandbox**, the container cannot write any Git config or hook the app reads. It can still pick, by name in `.gitattributes`, one of the filters or merge drivers configured in **your** global Git settings.
- A Git folder made by a container in a subfolder is used by your own terminal and editor if you run Git there.

## API

Only the person, through the app, sets it. No session, hand-off, automation, team, issue, webhook or agent request carries or changes it, and paired devices cannot use these routes.

| Route | What it does |
| --- | --- |
| `PATCH /api/projects/:id` with `{ "sandbox": { "engine": "docker", "image": "node:22", "network": "none", "memoryMb": 2048, "cpus": 2, "pidsLimit": 512 } }` | Sets it. `engine` and `image` are required; the rest default as shown. `"runAsRoot": true` allows the sandbox when AgentSutra runs as root. |
| `PATCH /api/projects/:id` with `{ "sandbox": null }` | Turns it off. |
| `POST /api/projects/:id/sandbox` with `{ "sandbox": { ... } }` or `{}` | Check button: reports the engine, the image and the pull line. Changes and saves nothing. |

Values are checked strictly. An image must look like a registry reference, at most 200 characters, with no spaces or control characters and not starting with `-`. Memory is 64 to 262144 MB, CPUs 0.1 to 128, processes 16 to 65536.

The Commands panel and the check result say `ran in <image>`, the shell tool call in the transcript says the same, and a sandboxed session shows a **Sandboxed commands** mark in its header. `AGENTSUTRA_DOCKER` can name a replacement program for the engine (used by the tests with a fake).
