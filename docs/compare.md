# Checks, picks, hand-offs and patches

When several agents work on one task, the app can run the same check on each result, let you mark the one you prefer, hand a candidate to another agent, and export a candidate as a patch file with a short review brief. These came from [Studio](studio.md) and now work on the sessions in the app. Hand-offs and patches need the session to run in its own worktree, and so does the automatic check, so start a comparison or turn **Worktree** on.

A new worktree has nothing installed. If the check needs packages or a build, give the project a [setup command](setup.md), which runs in each new worktree before the agent starts. To run the check, or a linter or a dev server, by hand with one click in any session, give the project [actions](actions.md).

## Set a check

A check is one program with fixed arguments that runs in a session's folder. It is the same for every candidate in the project, so the results can be compared.

1. Open the **Dashboard** and find the project under **Projects**, or open **New session** and choose the project. Click **Set a check…** (or **Check…** if one is set).
2. Type the program in the first box: a name such as `npm` or `node`, or a full path. Put each argument on its own line, for example `test` on one line and `--silent` on the next.
3. Choose whether it runs automatically (off unless you turn it on), and set a time limit (1 to 7200 seconds, 900 by default).

The program is started directly, not through a shell. Quotes, `&&`, pipes and variables in the argument lines mean nothing special; each line is passed as one argument. On Windows a `.cmd` or `.bat` program has to be started through `cmd`, which reads some characters specially even inside quotes. A check that would pass such a program an argument containing `" % ! ^ & | <` or `>` is not started, and its output says why. Use the program's `.exe`, or `node` with the full path of its script.

**A check runs a program on your computer under your user, with no sandbox unless the project has one turned on ([sandbox](sandbox.md)).** It runs inside the candidate's folder, so it also runs whatever that candidate wrote, for example the test files an agent edited. Set a check only for a program you trust, and think about that before running `npm test` on code you have not read. Only you can set or change the check, through the app. An agent cannot.

**Running it automatically is your choice, and it is off by default.** With it on, the app runs code an agent has just written as soon as the turn ends, without asking, whatever permission mode the session is in. In a mode where the agent must ask before running commands, that is a way around the question. Leave it off and start the check yourself unless you are content with that.

### When it runs

- Automatically after a turn that finished without an error and was not stopped, if the session has its worktree and **Run it automatically** is on.
- By hand from a session's check chip: click it, then **Run the check**. This works for any session whose folder exists and that is not working.
- Sending a message to a session stops a running check first and clears the earlier result, because the files are about to change. Deleting a session, discarding its worktree, or closing the app stops it too, and waits for the program to end before any folder is removed.
- Stopping a check, or its time limit, also ends the programs it started, such as a test server. Committing and merging wait until the check has finished or been stopped.
- After a restart, a check that was running shows as stopped.

### What you see

Each candidate shows **Check passed**, **Check failed**, **Checking…**, **Check stopped** or **Check did not finish** (the program could not start or ran past its time limit). Candidates that have not been checked show **Not checked yet**, or **No check** when the project has none. Click the chip to read the output. The app keeps the last 48,000 characters of combined output in the session's data folder, readable only by you. Saved API keys, and the keys read from the environment variables your model settings name, are replaced with `[key hidden]` before it is stored. Other secrets that a program prints are not recognised, so avoid checks that print them.

A passed check means the program exited with code 0. It does not mean the change is correct or safe. The chip shows the last run. If files were edited by hand afterwards, run the check again; a review brief says so when the result was for different changes.

## Pick a candidate

In a comparison, **Pick this one** marks the candidate you prefer. Only one can be picked per run; picking another moves the mark. The pick is a saved preference. It does not apply, merge or commit anything. Use **Merge this one** when you are ready. A session that is not part of a comparison cannot be picked.

## Hand off

**Share → Hand off…** starts a new session in the same project with another agent, or the same one. The new session gets a new worktree at the same starting commit as the original, and the original candidate's whole change is applied there and left uncommitted: commits on its branch, uncommitted edits, new files that Git does not ignore, deletions and binary files. The new session's changes panel shows those edits as its own.

The agent is told that a previous candidate's changes are already in the folder and should be reviewed and built on, followed by your text. If you write nothing, it is asked to review the changes and fix any problems it finds. The conversation is not copied. The new session joins the comparison, and it shows which session it continues from. If the changes cannot be applied, the new worktree and branch are removed and nothing is created. A hand-off is refused when the session is working, has no worktree on disk, or has no changes.

The patch is built the same way whatever your own Git settings say, so a custom diff prefix or a text conversion filter does not change it. A folder that is a Git repository of its own, for example one a project generator made with `git init`, cannot travel in a patch: hand-off, download and brief are refused until its `.git` folder or the folder is removed.

## Download a patch and write a review brief

**Share → Download patch** saves the candidate's whole change relative to its starting commit as one `.patch` file. It is the same patch a hand-off applies. It includes binary files, and it can be applied to a clean checkout of the starting commit with `git apply`. Above 20 MB it is refused.

**Share → Review brief…** shows a short note you can copy and send with the file: the file name, the starting commit, the size, the number of files and lines changed, the check result and a SHA-256 digest. The check result is given only if the check ran on exactly these changes; otherwise the brief says it was run on different changes. Type the goal for the reviewer in the box. The brief leaves out your prompt, the names of the changed files, the conversation, any logs and the changes themselves. The file name is made from the session title, so it can echo a few words of your prompt; rename the file if that matters.

The digest is of exactly the bytes **Download patch** returns at that moment. If the session changes afterwards, the digest changes, so make the brief after the last edit.

## What each one does not do

- A pick applies nothing.
- A digest proves that the bytes a reviewer received are the bytes you described. It does not prove the patch is safe or correct. Read a patch before you apply it.
- A check is a program you chose, run with your permissions. Unless the project has a [sandbox](sandbox.md) turned on, it runs with no sandbox and no network restrictions.
- A hand-off does not copy the conversation, and it does not change or merge the original session.
- Nothing here sends anything anywhere. The patch and the brief stay on your computer until you share them yourself.

## For scripts

All of these use the same private link and cookie as the rest of the app. Requests without the token, from another site or with a different host name are refused.

| Request | What it does |
| --- | --- |
| `PATCH /api/projects/:id` with `{ "check": { "command", "args", "auto", "timeoutSeconds" } }` or `{ "check": null }` | Sets or removes the project's check. The same request takes `setup` ([setup commands](setup.md)) and `actions` ([actions](actions.md)). |
| `POST /api/sessions/:id/check` | Starts the check. |
| `DELETE /api/sessions/:id/check` | Stops it. |
| `GET /api/sessions/:id/check` | Returns `{ check, output }`. |
| `POST /api/sessions/:id/pick` with `{ "picked": true }` | Picks or unpicks. |
| `POST /api/sessions/:id/handoff` with `{ provider, model?, mode?, prompt? }` | Creates the new session. |
| `GET /api/sessions/:id/patch` | Downloads the patch. |
| `GET /api/sessions/:id/brief` | Returns the brief as JSON. |
