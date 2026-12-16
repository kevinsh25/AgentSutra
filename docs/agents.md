# Agents

AgentSutra drives each agent through the interface that agent offers. This page covers what differs between them. The Models page and `docs/models.md` cover running Claude Code or Codex on a saved model connection.

## Codex asks before edits and commands

Codex used to run as one `codex exec --json` process per turn. That interface cannot ask, so AgentSutra picked a sandbox from the permission mode instead. When the installed Codex has an app-server, AgentSutra now keeps one `codex app-server` process for the session and answers Codex's approval requests itself:

- A command Codex wants to run appears as a permission request with the command. A patch appears as a permission request with a diff of each file. Allow, Deny and Always allow for this session (for a command, the answer `acceptForSession`) work as for Claude Code.
- **Deny** tells Codex the request was declined and the turn carries on, so it can try something else. **Stop** answers any open request with a cancel, which ends the turn, and then asks Codex to interrupt it.
- The session keeps its Codex thread id. After AgentSutra restarts, the next message resumes the thread. If Codex cannot reopen it, the session says so and starts a new thread.

How the four modes map to Codex's approval policy and sandbox:

| Mode | Approval policy | Sandbox | Effect |
|---|---|---|---|
| Ask first | `untrusted` | workspace-write | Asks before any command except a few known read-only ones, and before every file change |
| Auto-edit | `on-request` | workspace-write | File changes inside the workspace go through. Commands run in the sandbox. Codex asks when it wants to go outside it |
| Plan only | `never` | read-only | Nothing is written and nothing is asked |
| Full access | `never` | danger-full-access | No sandbox and no prompts |

The mode is sent with every turn, so changing it in the middle of a session applies to the next turn.

### How AgentSutra chooses between the app-server and `exec`

On each scan the app runs `codex app-server --help` (the same way a session starts Codex, so a Windows `.cmd` file works) and uses the app-server only if that succeeds and describes the subcommand. A command you configured with your own arguments on the Agents page is not assumed to be Codex and keeps using `codex exec`, unless you set `appServer` to `true` for the Codex agent in `settings.agents` (the Settings API accepts it; `false` forces `exec`).

`codex exec` cannot ask before edits and commands, so it is only used where no approvals are involved:

- **Plan only** and **Full access** run with `codex exec` whenever the app-server cannot be used (a Codex without one, a failed start, a handshake that is rejected or does not answer within 30 seconds). A failure is noted in the transcript.
- **Ask first** and **Auto-edit** never run silently without asking. If the app-server cannot be used, the turn ends with an error that says why, that Codex cannot ask without it, and what to do: send the message again, or switch the session to Full access or Plan only. The same holds for a Codex that has no app-server at all.
- A failure is not remembered. Every turn tries the app-server first, so a start that failed once does not decide for the whole session.
- **Stop** during the handshake ends the process and the turn, and closing or deleting a session during it starts nothing afterwards.

### What has and has not been checked

Checked against the real Codex 0.178.0 on Linux, with a local server standing in for the model and no account: the handshake, starting and resuming a thread (also after restarting AgentSutra), a command that asks and is allowed, a patch that asks and is allowed (add, update and delete, with the diff), a request that is declined, Stop during a running command, mode changes between turns, and token counts. Also checked: "Always allow" for a command (answered as `acceptForSession`, which Codex honours although its list of choices does not name it; the same command was not asked about again) and the diff of a patch that Codex announces before it asks. Not checked against the real tool: a real model's behaviour, a ChatGPT sign-in, Windows and macOS, a patch that Codex streams with `item/fileChange/patchUpdated` (handled, but only the stand-in sends it), extra-permission requests, sub-agents and any Codex version other than 0.178.0. The test suite covers these paths with a scripted stand-in of the protocol, which cannot tell you whether the real tool changed.
