> The app now has the same checks, picks, hand-offs and review briefs: see [checks, picks and hand-offs](compare.md).

# Compare coding agents in AgentSutra Studio

Studio is a single-user local web app. It uses the Git and Node.js executables on your computer. The app has no build step, hosted account, telemetry SDK or npm dependencies.

## Run the example first

Use Node.js 22 or newer and Git with worktree support. From the extracted release or repository root, run

```sh
node agentsutra.mjs studio --demo
```

Open the **full private link** printed in the terminal, including the fragment after `#`. The link grants control of this local session. Keep the terminal open. The browser removes the fragment from the address bar after storing it in session storage.

Two deterministic scripts fix a discount bug in separate worktrees of a temporary storefront. The baseline lets a discount of 200 reduce a price of 120 to −80. One solution uses `Math.max`, the other a guard clause. The same three tests exercise partial, full and excessive discounts. Expect two green checks and different patches. The demo uses no model or provider account.

1. Read **Diff**, then switch to **Logs** and **Files**. Download a patch to inspect the exact Git diff.
2. Click **Select patch** to save your preference. **All tasks** shows the task in the Selected column. Undo or switch the selection at any time. Selection never applies code.
3. Open **Integrations** and click **Discover tools** to inspect two offline MCP servers. Switch export clients and compare the configurations.
4. Press Ctrl+C in the terminal to stop Studio and remove the temporary demo. Downloaded files remain on your computer.

## Compare real agents

Use a trusted local repository with at least one commit. Install and authenticate the agents separately. Put your trusted profiles outside the target repository. Start Studio from the AgentSutra directory.

```sh
node agentsutra.mjs studio /path/to/project --parallel 2 --timeout 900
```

The Integrations page checks for executables. An available executable can still have missing credentials, unsupported flags, permission prompts or a provider outage. A real task may send code to a provider or incur charges. Review your agent's settings and project trust rules before starting.

| Built-in profile | Executable and non-interactive request |
| --- | --- |
| Codex | `codex exec --sandbox workspace-write -` reads stdin |
| Claude Code | `claude -p --output-format text` reads stdin |
| Gemini CLI | `gemini -p` takes one prompt argument |
| OpenCode | `opencode run` takes one prompt argument |
| Hermes | `hermes-agent --query` takes one prompt argument |

AgentSutra does not grant automatic approvals. Some agents will request permission or decline to edit in non-interactive mode. Check the log and actual diff. An agent can exit successfully with no changes. Programs with prompt arguments can reveal their task text in local process listings. Never include credentials or private customer data in tasks or project notes.

### Set the same check for every candidate

For example, in a Node.js project where `node --test` works from a clean checkout, save the following as `profiles.local.json` outside the project. The example also shows a custom agent entry. Omit `agents` if you only need a check.

```json
{
  "agents": {
    "custom": {
      "name": "My CLI",
      "command": "/absolute/path/to/my-cli",
      "args": ["run", "{prompt}"],
      "envVars": ["MY_CLI_MODEL"]
    }
  },
  "check": {
    "command": "node",
    "args": ["--test"]
  }
}
```

```sh
node agentsutra.mjs studio /path/to/project --config /path/to/profiles.local.json --manifest examples/demo.json
```

- Use a bare executable name on PATH or an absolute path. Arguments are passed literally. Omit `{prompt}` to use stdin. An element equal to `{prompt}` receives the whole task as a single argument. Checks take fixed arguments.
- Use distinct lowercase profile IDs beginning with a letter. Letters, numbers, underscores and hyphens are allowed up to 32 characters. Built-in names are reserved.
- On Windows use an executable or `node` with the full path of the CLI's JavaScript entry point. Batch files and PowerShell shims are unsupported. The program never expands shell syntax.
- `envVars` lists additional variable names. Keep their values out of files. See [the provider definitions](../studio/providers.mjs) for the base environment and per-agent variable names. Each subprocess can still read files accessible to your OS user, including local credential stores.
- Checks run candidate code automatically after a successful agent exit. Worktrees start without ignored dependencies or the original checkout's uncommitted changes. Choose a check that works under those conditions. Studio does not install packages or copy secrets.
- Add `--manifest` only for a trusted MCP file. Discovery executes its server commands. Exporting settings prints a configuration for manual review. It does not register tools automatically with launched agents. See [client setup](../CLIENT_INSTALLATION_GUIDE.md).

### Work through a task

1. Save project conventions in **Project notes** if needed. Each new task sends a snapshot of those notes to every selected agent. Keep them short and non-sensitive.
2. Enter a specific outcome and acceptance criteria. Select one to six agents. Each task pins one committed revision and each agent gets a fresh detached worktree. The default is two concurrent runs. Set `--parallel` from 1 to 6. The waiting queue is limited to 20 runs.
3. Monitor active runs, inspect errors and cancel where needed. `--timeout` accepts 1–7200 seconds, applied separately to each agent and check. Cancellation attempts to stop the process group on Unix and the direct child on Windows. Detached descendants may survive.
4. Compare results. **Ready** means the agent exited successfully and any configured check passed. **No check** means there was no automatic test. A failed check leaves its candidate available for inspection and repair. The board keeps active groups in progress until every candidate stops. A group with at least one ready candidate enters review. A group without a ready candidate needs attention.
5. **Select patch** saves one preference per task. **Continue from here** applies a successful or check-failed patch to a new worktree at its original base. Choose a different agent to review or refine it. The next patch includes inherited edits. This transfers files and current project notes. Chat history, process state, ignored files and private credentials are excluded. **Run again** creates a new task. A fresh task without a parent uses the current HEAD.
6. Inspect the saved patch and the working tree. Test it independently. When ready, use a clean review branch at the displayed base commit. Substitute your downloaded filename in the following commands.

```sh
git apply --stat /path/to/candidate.patch
git apply --check /path/to/candidate.patch
git apply /path/to/candidate.patch
git diff
git status --short
```

The third command changes files. Inspect new files separately and run your checks before committing. AgentSutra never applies the selected patch to your main checkout, commits it, or pushes a branch for you.

### Ask a second account for an independent review

Click **Review brief** on a completed patch. Fill in the goal and copy the text. It includes the base commit, filename, SHA-256 digest, file count and check status. The original prompt, file paths, notes, logs and diff are omitted. **Download patch** saves the matching file. Inspect its contents and share only with a reviewer authorized to see the code and repository. A digest verifies the transferred bytes. It cannot establish whether a patch is safe. No data is automatically sent to another account. The offline demo creates a temporary base commit, so use a real project with a shared base for external review.

### Optional Ollama review

Pass `--ollama MODEL` using the exact name of a model already configured in Ollama. When you confirm **Review with Ollama**, Studio sends the selected text patch and a fixed review instruction to `http://127.0.0.1:11434/api/chat`. It excludes the original task and logs. The patch itself can contain sensitive data. Verify the model runs locally if that matters to you. Cloud-backed models may forward data. No redirect is followed. Binary patches and patches over 48,000 characters are refused. Treat the response as advice and verify findings independently.

## Storage, trust and recovery

- The local HTTP listener binds to `127.0.0.1` on a random port. Use `--port` to choose one. Keep it private. Phone-sized layouts support small screens, with no remote service or cross-device login. Do not expose the server to a network.
- Worktrees separate file edits. They share Git metadata and offer **no OS isolation**. A trusted CLI, hook, dependency, check or server runs under your OS user and could change other files or contact a network. Use an isolated development environment for untrusted work.
- Real runs remain under `~/.agentsutra/<project-hash>/`, keyed by the absolute project path. This directory contains plaintext tasks, notes, choices, patches, logs and worktrees. Protect it and its backups. Redaction is best effort. Keep secrets out of all input and output. Use one Studio instance per project.
- Stop with Ctrl+C. Restart on the same project to reopen saved results. Unfinished runs after an unexpected shutdown are marked interrupted. Inspect the worktree before retrying. Live sessions are not resumed.
- Check disk usage periodically. Inspect `git worktree list` and the path in **Files**. Save wanted edits, then use `git worktree remove <path>` on individual clean candidate worktrees from the original project. Git will refuse a dirty worktree. Review its contents instead of forcing deletion. Removing a worktree does not erase saved run records. With Studio stopped, remove only that project's corresponding state files if you want to erase local history.
- The log retains the last 48,000 characters. Changes are captured against the base with a temporary Git index and include new non-ignored files. A preview is refused above 500 changed files, on some private-looking filenames, or if the Git diff exceeds 2 MiB. Larger browser previews are abbreviated and labeled. Always check the worktree if capture fails. The preview checks cannot identify all sensitive content.
