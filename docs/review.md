# Review: comments, publishing and the pull request

This page covers four things in a session's **Changes** panel: comments on lines of the diff that you send back to the agent, publishing the session's branch, the pull request's checks and reviews on GitHub, and creating, merging and following up on that pull request from the app. Publishing needs the session to run in its own worktree. Comments work for any session that has a Git diff.

## Comment on lines and send them to the agent

1. Open a session and click **Changes**. Hover a line of the diff, or Tab to it, and click the **+** next to its line number. The button is named "Comment on line N of FILE", so a screen reader announces where it is.
2. Write the comment and click **Add comment**, or press Ctrl+Enter (Command+Enter on a Mac). Esc cancels. You can comment on added lines, removed lines and unchanged lines around a change.
3. Each comment shows under its line with **Edit** and **Delete**.
4. Click **Send N comments to the agent**. The app writes one message that lists each file, then each commented line in quotation, then your comment, and sends it the same way a message typed in the box is sent. The comments that were sent are removed.

The button is off while the agent is working or waiting for an approval, and the server refuses with "The agent is working. Wait for it to finish, or stop it, then send the comments." A queued message is lost when the queue is dropped (Stop, or a restart), and the comments would go with it, so a comment is only ever removed after a message that started a turn at once. Only one send runs at a time for a session (a second gets "These comments are already being sent."), and a comment you edit while the message is being made stays, unsent. If the comments together make a message of more than 400,000 characters, the app says how many characters over it is: delete or shorten some, then send again.

Comments are saved on the server with the session, in `comments.json` in the session's data folder, readable only by you. They survive a reload and a restart. A comment can be up to 4,000 characters, and a session holds up to 200.

Each comment stores the file, the side (the old file for a removed line, the new file otherwise), the line number, the text of that line, and the text of the line just before and just after it on the same side, as far as the diff shows them (empty at the edge of the diff or of a changed region). A trailing carriage return of a CRLF file is not part of the text. The comment is outdated unless the line and both neighbours still have the same text at the same line number. So inserting lines above a comment does not leave it pointing at a different but identical line, such as another `}`, as long as the lines around it differ.

This is a text comparison, not a tracker: a comment is never moved to where its line went, a line that moved is outdated, and a neighbour that enters or leaves the diff's context (the few unchanged lines shown around a change) can make a comment outdated although nothing at its line changed. Comments saved before neighbours were kept are judged by their line alone. Outdated comments are listed under **Outdated comments** with the line they were written on. They are not sent unless you tick **Include outdated comments**. A comment whose line and neighbours come back unchanged stops being outdated.

A diff that is too large to show cannot be commented on.

## Publish the branch

**Publish branch…** in the Changes panel asks what it will do before it does it: it commits the changes, pushes the branch to the project's remote, then gives you the link to create a pull request. Nothing is merged. You can change the commit message (it defaults to the session title) and, if the project has more than one remote, choose which. The default is `origin`.

Behind the button is `POST /api/sessions/:id/publish`, with an optional `message` and `remote`.

What it does:

- Commits pending changes in the session's worktree with your message. The dialog lists those files first (`GET /api/sessions/:id/publish` returns up to 200 of them with their status and how many more there are). Files that the changes panel cannot show in full, because they are too large or binary, are marked and a warning says how many will be published without you having seen them in the panel.
- Pushes `refs/heads/BRANCH:refs/heads/BRANCH` to the remote, where BRANCH is the session's own branch, with `--no-follow-tags --recurse-submodules=no`, so a `push.followTags` or `push.recurseSubmodules` setting cannot add tags or submodules.
- Remembers `published: { remote, branch, head, url, at }` on the session.
- Returns an address for the pull request page when the remote is on GitHub, GitLab or Bitbucket, in the https or ssh spelling. For GitLab this is the merge request page. For any other host it returns no address and says the branch was pushed. The dialog shows the address as a link to click, and only if it is https and on the remote's own host. The address and the pull request lookup below come from the remote's push address, the one the push went to. For a fork (you push to your fork and open the pull request against upstream) the panel looks only at the repository you pushed to, so a pull request opened against upstream is not found there.

What it never does:

- It never forces a push, and never pushes the base branch or any branch other than the session's.
- It never waits for a password. Git runs without a terminal prompt, without a credential window and with a time limit of two minutes. ssh is told not to ask questions (`BatchMode`) unless you have set how ssh runs, in `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand` (in the repository or your global Git settings), in which case your setting is used and the time limit alone ends a prompt. When the time is up, the push and the programs Git started for it are ended together, so it cannot finish after you were told it stopped. If Git needs credentials, nothing is pushed and the message tells you to push once from a terminal, which saves them. Then publish again.
- It never merges, and never creates the pull request. Publishing only pushes. Creating and merging are separate buttons in the pull request panel (below), or you can use the page the link opens.

While it runs, the session is locked: a discard, Commit, Merge, a message, a check, a hand-off, deleting the session and a second publish all answer "This session's branch is being published. Wait for it to finish." The lock ends when the publish ends, whatever the outcome.

It refuses, and says why, when the agent is working, a check is running, the session is being removed, the session has no worktree, the worktree is on a different branch than the session's, the project has no remote or no remote with that name, or there is nothing to push. If the push fails after the commit, the commit stays.

Remote addresses can contain a password or token. AgentSutra removes the credentials before it stores, logs, shows or returns an address, and the pull request address never contains them. In Git's error messages too, every address loses what is before the last `@` ahead of the host (a password may contain `@`) and everything from a `?` or `#`. Git itself still reads the remote from your repository settings, where you put it.

## Pull request status

After a branch is published to GitHub, the panel shows its pull request. This needs the [GitHub command-line tool](https://cli.github.com) (`gh`) on your path and signed in (`gh auth login`). If `gh` lives somewhere else, set the environment variable `AGENTSUTRA_GH` to its full path before starting the app.

The panel asks `gh` for the pull request of the published branch in `github.com/OWNER/REPO` (the host is named, so a `GH_HOST` setting does not redirect it). Review comments on lines are read newest first, 50 at most. It shows:

- The pull request's number and state (open, closed or merged, and draft).
- Each check as passed, failed, running or skipped. A check the app does not recognise shows as unknown, never as passed. Failed checks come first, then unknown, then running, and only then the rest. At most 100 are listed; the counts cover all of them and the panel says "N more checks not shown" for the others, so a failure cannot hide behind a hundred passes.
- **No checks reported** when there are none. That is not shown as passing, and the panel never says a pull request is approved because no check failed. The review decision is the one GitHub reports, or "none reported".
- A warning when the pull request's head commit is not the branch's current commit: "These results are for an older commit" (or a different one), with both commit ids.

When `gh` is missing, not signed in, or the remote is not on GitHub, the panel says which and shows nothing else. After the session's worktree is removed (a discard), the panel is hidden and the page says why. It also says when no pull request exists yet.

**Send failing checks and review comments to the agent** shows you the message first, then sends it when you click **Send to the agent**. Nothing is sent by itself. The failing check names and the review and conversation comments come from other people and from CI, so the message says so, quotes every line of them with `> `, and asks the agent to weigh them as information, not as your instructions.

Everything `gh` returns is treated as untrusted text. Titles, check names and comments are shown as plain text, with control and direction-changing characters removed and long text cut. A link is followed only if it is https on `github.com`.

Status and the message above are read-only. Writing to GitHub happens only in the three ways described next.

## Create the pull request

When the branch is published and no pull request exists for it, the panel shows a form: **Title** (the session's title), **Description** (one line per commit subject on the branch, and nothing else an agent wrote), **Base branch** (the branch the session started from, or `main`) and **Create as a draft**. Edit them and click **Create pull request**.

The server runs `gh pr create --repo github.com/OWNER/REPO --head BRANCH --base BASE --title=TITLE --body-file -` (plus `--draft` if ticked), with the description on standard input, never on the command line. OWNER/REPO is the repository the branch was pushed to, and BRANCH is the session's own published branch. Nothing else can be the head. It never uses `--fill` or `--web`, never names another repository, and never creates a pull request from a fork. It refuses, and says what to do, when:

- the base is not a valid branch name, or is the session's own branch;
- the title is empty, more than one line or over 256 characters, or the description is over 60,000 characters;
- the title or the description contains a key or credential saved in the app (the message names the field);
- a pull request already exists for the branch, or `gh` is missing or not signed in.

On Windows a fake or real `gh.cmd` cannot be given `%`, `!` or line breaks in an argument; a title with those fails with a message saying so. A real `gh.exe` has no such limit.

## Merge the pull request

**Merge pull request…** opens a confirmation that shows the commit, the checks summary and the review decision as the app sees them now. You choose **Merge commit** (the default), **Squash and merge** or **Rebase and merge**, and whether to delete the branch on GitHub (off by default).

The request carries the commit id you confirmed. The server reads the pull request again right before merging and refuses when it is not open, is a draft, has a different head commit than the one you confirmed, or has any failed check. A check that is running or has an unknown result also stops it, unless the dialog's second, separate box ("I understand that not every check has passed, and I want to merge anyway") is ticked, which sends `"evenIfChecksNotGreen": true`. A failed check is never overridden. The command is `gh pr merge NUMBER --repo github.com/OWNER/REPO --merge|--squash|--rebase --match-head-commit SHA`, with `--delete-branch` only if you ticked it. It never uses `--admin` or `--auto`.

After a merge the panel shows the pull request as merged. The session and its worktree are kept; delete them yourself when you are done. Whether a branch deletion on GitHub also works when the branch is checked out in a worktree is up to `gh`; if it fails the merge itself may already have happened, so refresh the panel.

## Follow up without clicking

Off by default. In the pull request panel, tick **When checks fail or a reviewer comments, send it to the agent**. It is stored on the session, set only by you through the app: an agent, a paired device, a session update or a new session cannot turn it on, and there is no default for new sessions.

While it is on and the app is running, the app asks `gh` about the session's pull request once a minute and, when the session is idle and there is something new, sends one message built by the same code as the **Send failing checks and review comments** message, so text from other people stays quoted and marked as theirs. Something new is:

- a check that failed on the pull request's current head commit and was not sent before;
- a review, review comment or conversation comment not sent before whose author's association with the repository is `OWNER`, `MEMBER` or `COLLABORATOR`. Comments from anyone else are never sent automatically; the panel counts them and you can send everything with the button as before.

Limits:

- At most 3 rounds per pull request by default; choose 1 to 10. The counter ("Round 1 of 3") is in the panel, with **Stop following up**.
- Never while a turn is running or a permission is waiting, never for a pull request that is closed or merged, and never when the session is in Full access mode unless you confirmed that when turning it on. If the mode becomes Full access afterwards, follow-up turns itself off and says so.
- Follow-up does not change the session's permission mode.
- Every round adds an item to the transcript saying what was sent and why.

A second setting, **Push the branch after each follow-up** (off by default), lets the app publish the session's branch after a round, with the same code as **Publish branch…** (never forced, only the session's own branch). Like Publish, it commits uncommitted changes in the worktree first, using the session title as the message. Without it, the panel says the agent's commits are waiting to be published.

## What is written to GitHub

AgentSutra writes to GitHub only when you click **Create pull request** or **Merge pull request**, or when you have turned on **Push the branch after each follow-up** for a session (a push, through Git). It posts no comments, approves nothing and never changes a pull request's settings. Creating, merging and both follow-up settings are closed to paired devices.
