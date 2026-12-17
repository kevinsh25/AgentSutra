# Commands

The **Commands** panel in a session runs a command line you type in that session's folder and shows its output as it arrives. Use it for what you would otherwise open another window for: `git status`, `npm test`, `ls`. Open it from the **Commands** button in the session header, next to **Changes**.

## What it is, and what it is not

It is not a terminal. For a real one, with a program such as `vim` or `less`, use the **Terminal** panel (see [Files and terminal](terminal.md)). The Commands panel runs each command on its own, with no pseudo-terminal, because Node cannot open one without a native module and AgentSutra has no dependencies:

- **Input is closed.** There is no keyboard input while a command runs. A program that asks a question, such as a password prompt or `git commit` with no message, fails or exits.
- **There is no TTY.** Programs that need one (`vim`, `less`, `top`, a REPL) do not work. Colours are turned off: the app sets `NO_COLOR=1` and `TERM=dumb`, and any escape sequences a program prints anyway are removed.
- **Nothing carries over between commands.** `cd`, `export` and shell variables last only for the one command line. Use `cd sub && npm test` in a single line.

## What runs, and where

- The command runs in the session's folder: its worktree if it has one, otherwise the project folder.
- On Linux and macOS it runs through your shell, `$SHELL` if that is an absolute path to an existing executable file and `/bin/sh` if not (unset, relative or missing), as `shell -lc "your command"`. On Windows it runs as `cmd.exe /d /s /c "your command"`, with `cmd.exe` taken from `ComSpec` if that is an absolute path and otherwise from `System32` under `SystemRoot`, never looked up by name in the session's folder, and with `NoDefaultCurrentDirectoryInExePath=1` set so a program in the folder is not run by a bare name. (The Windows part is written carefully but has not been run on Windows.)
- **The `-l` means your login profile runs first** (`.profile`, `.zprofile`, `.bash_profile`), every time. That is what gives a command the same `PATH` as your own terminal, for example Homebrew or a Node version manager. The price: a profile that starts something else (`exec fish`, `tmux attach`), asks a question, or changes folder can hang the command or change where it runs. If a command hangs with no output, stop it, and check what your login profile does when there is no terminal; move anything interactive into the files read only by interactive shells (`.bashrc`, `.zshrc`) or guard it with a check for a terminal. The time limit below ends a command that hangs for good.
- Shell syntax works: `&&`, pipes, redirects, variables. That is the difference from a project check or setup command, which are one program with fixed arguments and no shell. Here you typed the line yourself, in the app, so it is yours.
- It gets the environment the app was started with, the same as a check and as agents do, minus `NODE_OPTIONS` and the `CLAUDECODE` variables that would confuse a nested agent, plus `NO_COLOR=1` and `TERM=dumb`. The app stores its saved API keys in a separate file and does not put them in this environment.

**A command runs as you, on your computer, with no sandbox unless the project has one turned on ([sandbox](sandbox.md)).** It can read and change anything you can. When it runs in a worktree it can also run files an agent wrote there, such as an install script, so read them first if you do not know what is in them.

Only you can start a command, by typing it into the panel. An agent cannot run one, and nothing an agent or model wrote can fill the box or run it: not a transcript, a diff, a comment, a pull request, a search result or an attachment. The box is filled only by what you type or paste, and by the up and down arrow keys, which recall lines you ran earlier **in this run of the app**. That limit is deliberate: the history file lives in the session's data folder, which an agent with a shell can write to, so lines read from it are shown but are never offered for recall and never run. After the app restarts, the earlier commands are still listed in the panel, but the arrow keys do not bring them back. Everything shown from the file has control characters, text-direction marks and zero-width characters removed. A command line that contains a line break, a control character or such an invisible character is refused. Paired remote devices have no Commands panel, and the app refuses their requests for it.

## Using the panel

- Type a line and press Enter, or click **Run**. Output appears while it runs, with the exit status and how long it took when it ends.
- **Stop** ends the command and everything it started, such as a dev server. Deleting the session, discarding its worktree, or closing the app does the same, and waits for the programs to end before removing any folder.
- Up and down arrows in the box step through the command lines you ran since the app started; what you had typed is kept, and Down past the newest line brings it back. Escape closes the panel and returns to the **Commands** button.
- If a command ends because it was killed by a signal, the panel says "Killed (SIGKILL)" and so on instead of an exit number.
- You can run a command while the agent is working. It runs in the same folder, so what it does can interfere with the agent's work.
- These wait while a command runs, so they do not take half-written files along or pull a folder out from under it: committing, merging and publishing from the Changes panel, handing the session over to another agent, starting the project's check, and cleaning up worktrees from the dashboard. Stop the command first. Messages to the agent are not held back. Starting a command is refused while the session's branch is being published.
- **On Windows**, a program that a command starts in the background can outlive the command and keep the session's folder locked, so removing the worktree can fail until it is closed. On Linux and macOS everything the command started is ended with it.

## Limits

- One command at a time per session, and four at a time across all sessions.
- A command line can be up to 4,000 characters. A command still running after 60 minutes is stopped and recorded as "stopped: time limit".
- The app keeps the last 48,000 characters of a command's output while it runs. The panel says when the start was cut off.
- The last 20 commands of a session are kept, each with up to the last 20,000 characters of its output, in the session's data folder (`commands.json`, readable only by you). Deleting the session deletes them. A command still running when the app closes is stopped and recorded as stopped. If the app was killed instead, so it could not stop it, it writes the process id and start time of the running command into the session's data folder (`running.json`, readable only by you) and removes that when the command ends. At the next start, a leftover record is ended only when that process is certainly the same one (on Linux: same boot and same start time for that id). Elsewhere nothing is ended, because the id cannot be checked safely, and the history entry says so. Either way the history gets an entry "stopped: the app closed while this was running".
- Saved API keys, and the keys read from the environment variables your model settings name, are replaced with `[key hidden]` in the output and in the command line before anything is stored or shown, and again each time the history is read, so a key you save later is hidden in older entries too (the file is rewritten without it the next time a command ends). Other secrets that a command prints are not recognised, so do not print them.
- Control characters other than line breaks and tabs are removed, and a carriage return redraws the line, so a progress bar shows only its last state. Output is shown as text, never as HTML.
