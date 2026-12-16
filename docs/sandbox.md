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

Use an image that already holds what your commands need: the language, the package manager and the tools. With the network off, nothing can be installed while a command runs. Build or pull the image yourself, then use **Check**. The image runs as your user id with every Linux capability dropped, so tools that need root will not work.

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

- **Mounts.** The session's folder (the worktree, or the project folder for a session that works there directly) at `/work`, read and write. The repository's own `.git` entry is laid over it read-only. For a worktree, the main repository's Git folder is mounted read-only at its own path, so `git status`, `git diff` and `git log` work. Nothing else: not your home folder, not the AgentSutra data folder, not the engine's socket.
- **Committing is done by the app** (the Commit button). `git commit` inside the container fails, because the Git folder is read-only. It is read-only on purpose: a process that could write hooks or configuration there would run code on your computer the next time anyone runs Git.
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

The command is refused, with a message that says what to do, and is never run on your computer instead. That covers: no `docker` or `podman` on `PATH`, the engine not running, the image not on this computer, a folder the sandbox refuses, or a container that fails to start (the engine reports exit code 125).

## Stopping

Stop, a time limit, deleting the session and closing the app end the container with `<engine> kill <name>`, not only the engine's client program. If the app is killed, containers it left behind are removed the next time it starts. They are found by the labels above and only those; containers without both labels are never touched.

## Limits

- It is not a guarantee. A flaw in the kernel or in the engine can let a program out.
- Rootful Docker means the engine itself runs as root. A person who can use the Docker socket already has full control of the computer. Rootless Docker or podman is safer.
- With the network on, a container can reach your local network and anything on it.
- Files a container writes in the session folder are still files in your worktree. You and the app's Git read them later: a build script or a Git setting it wrote can run when you run it. Review what a session changed, as you do now.
- The sandbox settings are not shown to paired remote devices beyond a yes or no for the project.
- Windows and macOS path sharing is untested. On Windows, the engine must be able to mount the worktree folder.
- `podman` is run with `--userns keep-id` so files keep your user id. Untested.
- Project benchmarks (`bench/`) do not use the sandbox.

## API

Only the person, through the app, sets it. No session, hand-off, automation, team, issue, webhook or agent request carries or changes it, and paired devices cannot use these routes.

| Route | What it does |
| --- | --- |
| `PATCH /api/projects/:id` with `{ "sandbox": { "engine": "docker", "image": "node:22", "network": "none", "memoryMb": 2048, "cpus": 2, "pidsLimit": 512 } }` | Sets it. `engine` and `image` are required; the rest default as shown. |
| `PATCH /api/projects/:id` with `{ "sandbox": null }` | Turns it off. |
| `POST /api/projects/:id/sandbox` with `{ "sandbox": { ... } }` or `{}` | Check button: reports the engine, the image and the pull line. Changes and saves nothing. |

Values are checked strictly. An image must look like a registry reference, at most 200 characters, with no spaces or control characters and not starting with `-`. Memory is 64 to 262144 MB, CPUs 0.1 to 128, processes 16 to 65536.

The Commands panel and the check result say `ran in <image>`, the shell tool call in the transcript says the same, and a sandboxed session shows a **Sandboxed commands** mark in its header. `AGENTSUTRA_DOCKER` can name a replacement program for the engine (used by the tests with a fake).
