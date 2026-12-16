# Review: comments, publishing and pull request status

This page covers three things in a session's **Changes** panel: comments on lines of the diff that you send back to the agent, publishing the session's branch so you can open a pull request, and a read-only view of that pull request's checks and reviews on GitHub. Publishing needs the session to run in its own worktree. Comments work for any session that has a Git diff.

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
- It never merges, and never creates the pull request. You do that on the page the link opens.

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

**Nothing is ever written to GitHub.** AgentSutra runs `gh pr view` and one read-only `gh api` request. It posts no comments, approves nothing and merges nothing.
