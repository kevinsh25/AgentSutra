# Files and terminal

Two panels in a session, next to **Changes** and **Commands**: **Files** to read what is in the session's folder, and **Terminal** for a real shell there. Both are closed to paired remote devices: a phone has neither button, and the server refuses its requests for them.

## Files

**Files** shows the session's folder as a tree, one folder at a time: a folder is read when you open it. Folders come first, then files, each sorted by name. Git's own folder (`.git`) is not listed and cannot be opened. A listing shows at most 2,000 entries and says when it was cut.

Click a file to read it.

- **Text** is shown with line numbers and no colouring, up to 512 KB. A longer file shows its first part and says so. Control characters other than a line break and a tab, and invisible text-direction marks, are shown as `\uXXXX` so a file cannot hide or reorder what you read. File and folder names get the same treatment, with line breaks and tabs escaped too. A listing reads at most 10,000 entries of a folder and shows 2,000; it says when it stopped early. A backslash in a name is an ordinary character except on Windows.
- **Pictures** (PNG, JPEG, GIF, WebP, BMP, ICO) are shown as pictures, up to 10 MB. The server sends them with a fixed type taken from the file name's extension, and only after checking that the first bytes really are that kind of picture. A file called `.png` that is something else is shown as text. SVG and HTML are always shown as text, never run or drawn, because they can carry script.
- **Markdown** (`.md`, `.markdown`) opens rendered, with a **Source** button to switch. The renderer cannot load or run anything; see [preview](preview.md).
- **Anything else** says "Binary file" and how big it is.
- A file that changed in this session (the same list as the **Changes** panel) is marked **M** and has a **Show diff** button that opens that file in the Changes panel. This matches the path the diff uses, so in a project that sits in a subfolder of its Git repository the mark may be missing.

The panel only reads. It cannot create, change or delete anything. Paths are relative to the session folder and no reply names an absolute path.

What it refuses, with a 403:

- Any path that leaves the folder: `..` in any spelling, an absolute path, a drive letter.
- **Symbolic links that leave the folder.** They are listed as "link, not followed" and are never opened, whatever the link points at. A link that stays inside the folder is shown as the file or folder it points to.
- **Anything that is not a regular file**, such as a FIFO, a socket or a device. A file is opened once, without waiting and without following a link, and everything is decided from that open file: it must be a regular file, the same one the path names, and still inside the folder and outside the data folder. A swap between the check and the read cannot show another file or block the server.
- **A file with more than one name (a hard link)** unless Git tracks it in this folder, and always when it is one of the top-level files of the data folder. This stops `ln ~/.agentsutra/instance.json some/file` in a worktree, which no path check can see. It does not stop a hard link to a file deeper in the data folder that the agent has also added to Git; there the file is shown. It also refuses untracked files that legitimately have two names, such as many files in a pnpm store.
- AgentSutra's own data folder (`~/.agentsutra`, or the folder `AGENTSUTRA_HOME` names), including through a link. When a project folder contains the data folder, it is not listed.
- `.git`, in any case, and links into it.

A session in a worktree shows that worktree. A session that runs in the project folder shows the project folder, including files Git ignores, such as `node_modules` and `.env`. The panel runs as you, on your own computer, so it can show what you can read; do not share your screen with it open on a folder that holds secrets.

## Terminal

**Terminal** is a shell in the session's folder, as you, with no sandbox. It is your login shell: `$SHELL` if that is an absolute path to an executable file, otherwise `/bin/sh`. It gets your environment, with what AgentSutra uses for itself taken out: the launch token, the key it passes to some agents, any variable whose value holds a key you saved in AgentSutra, and the variables that mark a nested agent. `TERM` is `xterm-256color`.

Programs that need a terminal work: `vim`, `less`, `top`, `git commit` with an editor, a Python or Node prompt, `ssh`. The emulator is [xterm.js](https://github.com/xtermjs/xterm.js), bundled in `web/vendor/` (see `THIRD_PARTY_NOTICES.md`), so the panel works with no network.

### What it needs

A terminal needs a pseudo-terminal, which Node cannot open without a native module, and AgentSutra has no native modules. The app uses, in this order:

1. **`python3`**, with its standard library, running `core/pty-helper.py`. This is the full terminal: it follows the size of the panel. The helper is started with `python3 -I`, so it ignores `PYTHON*` variables and never imports from the session's folder.
2. **The `script` tool** (util-linux, or the BSD one on macOS) with `stty`, when there is no `python3`. The terminal then has a fixed size of 100 columns by 30 rows and cannot be resized. The BSD form is untested.

`python3`, `script` and `stty` are looked up in your `PATH` without its relative and empty entries, and are started by the absolute path found, so a program planted in the session folder is never used. The shell you get keeps your own `PATH`.
3. **Nothing**, and always on Windows. The panel says so and points to the **Commands** panel. The Windows case is by design for now: a Windows pseudo-terminal needs a native module.

The panel shows which way is in use. On macOS, `/usr/bin/python3` is used only when `xcode-select -p` succeeds, so the panel never opens Apple's install dialog; without the tools, install them or Python and restart AgentSutra. This check is untested, as no Mac was available.

### Using it

- The panel opens a terminal when you open it. **New** opens a second one. Click a number to switch, and the small cross on it to close that terminal.
- The cross at the right edge only hides the panel. The shells keep running, and opening the panel again shows them, with the end of what they printed.
- **Keys go to the shell while the terminal has focus.** The app's own shortcuts (Ctrl+K search, `/`, Escape) do not fire there. Click outside the terminal to get them back. Tab goes to the shell; in most browsers F6 moves focus out of the page.
- **Copy and paste.** Select text with the mouse. Ctrl+C copies when something is selected and is the interrupt key (`^C`) when nothing is; on a Mac use Cmd+C. Paste with Ctrl+V, Ctrl+Shift+V or Cmd+V. Pasted text is sent as typed, in pieces of at most 16 KB, in order. When a program asked for bracketed paste, the text is wrapped, and control characters (including the end-of-paste mark) are removed from it first so a paste cannot break out. If input cannot be delivered the panel says so and drops the rest.
- The window size follows the panel. Resize the browser and `stty size` changes with it.
- Typing `exit` ends that terminal. The panel says so, and you open a new one.

### Who can type into it

Only you. The one way into a terminal is a request from your browser to the server, carrying the launch token, with the text you typed. No other part of the app writes to a terminal, and a test checks that. An agent cannot start one, type into one or read one through AgentSutra. Text in a transcript, a diff, a comment, a pull request or a message is never offered as something to run in a terminal, and there is no link or button that does. Everything an agent writes is shown as text.

What a program prints can still ask the emulator a question (what terminal is this, where is the cursor, what colour is the background), and an emulator normally answers by sending text back as if typed. A file an agent wrote could use that to put text on your prompt line. The panel prevents it twice: the questions are removed before xterm.js sees them (device attributes, status and cursor reports, colour queries, DECRQSS and XTGETTCAP, mode queries, window reports, terminal parameters and the keyboard protocol query), and anything xterm.js sends that was not caused by a key, a paste or a mouse action is dropped. Other terminal features still work; they just get no answer, so a program that waits for one waits for its own timeout. Mouse and focus reporting stay on when a program asks, since full-screen programs need them and they happen only when you click or move focus; they are turned off in the panel when the shell ends. A program that exits without turning them off leaves them on in the panel until you run `reset`.

An agent that has a shell on the same computer can of course do what you can do there, through its own tools; that is the same as before this panel existed.

### What is kept, and for how long

- **Nothing is written to disk.** What a terminal prints is not added to the transcript, an export, a log or the session's data folder. It is held in memory: the last 256 KB per terminal, so that a page reload or a lost connection can show the end of the screen again. A reconnect sends only what the browser has not seen yet.
- Output is sent to your browser only, never to a paired device.
- The scrollback you can scroll in the panel is 5,000 lines and lives in the page.
- A terminal that ended stays listed for a minute so a reconnect can read its last output, then it is forgotten.

### Limits and when terminals end

- At most 2 terminals per session and 8 in all. An ended terminal does not count.
- A terminal ends when you close it, when it exits, when you delete the session or discard its worktree, and when AgentSutra stops. The shell is sent a hang-up, and then what is left in its terminal's process group is killed. The app waits for the programs to end before it removes a folder. A program that started itself into another session, for example with `setsid` or `nohup` from a shell with job control, can survive. Stopping AgentSutra with a signal it cannot catch (for example `kill -9`): with python3, the helper notices that its input has closed and ends the shell; with the `script` tool, a small watchdog started with the shell checks once a second that AgentSutra is still running, and hangs up the shell (then kills it) when it is not.
- Closing the browser tab does not end a terminal. Close it, or delete the session.
- A terminal has no time limit.

### Untested

The Windows path (no terminal) and the BSD `script` form have not been run. Screen-reader use of xterm.js is not tested here.
