# Commands

The **Commands** panel in a session runs a command line you type in that session's folder and shows its output as it arrives. Use it for what you would otherwise open another window for: `git status`, `npm test`, `ls`. Open it from the **Commands** button in the session header, next to **Changes**.

## What it is, and what it is not

It is not a terminal. A real terminal needs a pseudo-terminal, which Node cannot open without a native module, and AgentSutra has no dependencies. So each command runs on its own:

- **Input is closed.** There is no keyboard input while a command runs. A program that asks a question, such as a password prompt or `git commit` with no message, fails or exits.
- **There is no TTY.** Programs that need one (`vim`, `less`, `top`, a REPL) do not work. Colours are turned off: the app sets `NO_COLOR=1` and `TERM=dumb`, and any escape sequences a program prints anyway are removed.
- **Nothing carries over between commands.** `cd`, `export` and shell variables last only for the one command line. Use `cd sub && npm test` in a single line.

## What runs, and where

- The command runs in the session's folder: its worktree if it has one, otherwise the project folder.
- On Linux and macOS it runs through your shell, `$SHELL` if that is an absolute path to an executable file and `/bin/sh` if not, as `shell -lc "your command"`. On Windows it runs as `cmd.exe /d /s /c "your command"`.
- Shell syntax works: `&&`, pipes, redirects, variables. That is the difference from a project check or setup command, which are one program with fixed arguments and no shell. Here you typed the line yourself, in the app, so it is yours.
- It gets the environment the app was started with, the same as a check and as agents do, minus `NODE_OPTIONS` and the `CLAUDECODE` variables that would confuse a nested agent, plus `NO_COLOR=1` and `TERM=dumb`. The app stores its saved API keys in a separate file and does not put them in this environment.

**A command runs as you, on your computer, with no sandbox.** It can read and change anything you can. When it runs in a worktree it can also run files an agent wrote there, such as an install script, so read them first if you do not know what is in them.

Only you can start a command, by typing it into the panel. An agent cannot run one, and nothing an agent or model wrote can fill the box or run it: not a transcript, a diff, a comment, a pull request, a search result or an attachment. The box is filled only by what you type or paste, and by the up and down arrow keys, which recall lines you ran earlier. Paired remote devices have no Commands panel, and the app refuses their requests for it.

## Using the panel

- Type a line and press Enter, or click **Run**. Output appears while it runs, with the exit status and how long it took when it ends.
- **Stop** ends the command and everything it started, such as a dev server. Deleting the session, discarding its worktree, or closing the app does the same, and waits for the programs to end before removing any folder.
- Up and down arrows in the box step through earlier command lines. Escape closes the panel.
- You can run a command while the agent is working. It runs in the same folder, so what it does can interfere with the agent's work.
- Committing, merging and publishing from the Changes panel wait while a command runs, so they do not take half-written files along. Stop the command first.

## Limits

- One command at a time per session, and four at a time across all sessions.
- A command line can be up to 4,000 characters. There is no time limit: stop it yourself.
- The app keeps the last 48,000 characters of a command's output while it runs. The panel says when the start was cut off.
- The last 20 commands of a session are kept, each with up to the last 20,000 characters of its output, in the session's data folder (`commands.json`, readable only by you). Deleting the session deletes them. A command still running when the app closes is stopped, and is not in the history after a restart.
- Saved API keys, and the keys read from the environment variables your model settings name, are replaced with `[key hidden]` in the output and in the stored command line before anything is stored or shown. Other secrets that a command prints are not recognised, so do not print them.
- Control characters other than line breaks and tabs are removed, and a carriage return redraws the line, so a progress bar shows only its last state. Output is shown as text, never as HTML.
