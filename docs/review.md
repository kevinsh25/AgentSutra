# Review: comments, publishing and pull request status

This page covers three things in a session's **Changes** panel: comments on lines of the diff that you send back to the agent, publishing the session's branch so you can open a pull request, and a read-only view of that pull request's checks and reviews on GitHub. Publishing needs the session to run in its own worktree. Comments work for any session that has a Git diff.

## Comment on lines and send them to the agent

1. Open a session and click **Changes**. Hover a line of the diff, or Tab to it, and click the **+** next to its line number. The button is named "Comment on line N of FILE", so a screen reader announces where it is.
2. Write the comment and click **Add comment**, or press Ctrl+Enter (Command+Enter on a Mac). Esc cancels. You can comment on added lines, removed lines and unchanged lines around a change.
3. Each comment shows under its line with **Edit** and **Delete**.
4. Click **Send N comments to the agent**. The app writes one message that lists each file, then each commented line in quotation, then your comment, and sends it the same way a message typed in the box is sent. If the agent is busy, the message waits and is sent when it finishes. The comments that were sent are removed.

Comments are saved on the server with the session, in `comments.json` in the session's data folder, readable only by you. They survive a reload and a restart. A comment can be up to 4,000 characters, and a session holds up to 200.

Each comment stores the file, the side (the old file for a removed line, the new file otherwise), the line number and the text of that line. When the diff changes and that line no longer has the same text at the same place, the comment is marked outdated instead of pointing at a different line. Outdated comments are listed under **Outdated comments** with the line they were written on. They are not sent unless you tick **Include outdated comments**. A comment on a line that comes back unchanged stops being outdated.

A diff that is too large to show cannot be commented on.

## Publish the branch

**Publish branch…** in the Changes panel asks what it will do before it does it: it commits the changes, pushes the branch to the project's remote, then opens the page to create a pull request. Nothing is merged. You can change the commit message (it defaults to the session title) and, if the project has more than one remote, choose which. The default is `origin`.

Behind the button is `POST /api/sessions/:id/publish`, with an optional `message` and `remote`.

What it does:

- Commits pending changes in the session's worktree with your message.
- Pushes `refs/heads/BRANCH:refs/heads/BRANCH` to the remote, where BRANCH is the session's own branch.
- Remembers `published: { remote, branch, head, url, at }` on the session.
- Returns an address for the pull request page when the remote is on GitHub, GitLab or Bitbucket, in the https or ssh spelling. For GitLab this is the merge request page. For any other host it returns no address and says the branch was pushed. The page opens only if the address is https and on the remote's own host. If your browser blocks it from opening, the dialog shows a link.

What it never does:

- It never forces a push, and never pushes the base branch or any branch other than the session's.
- It never waits for a password. Git runs without a terminal prompt, without a credential window and with a time limit of two minutes. If Git needs credentials, nothing is pushed and the message tells you to push once from a terminal, which saves them. Then publish again.
- It never merges, and never creates the pull request. You do that on the page that opens.

It refuses, and says why, when the agent is working, a check is running, the session is being removed, the session has no worktree, the worktree is on a different branch than the session's, the project has no remote or no remote with that name, or there is nothing to push. If the push fails after the commit, the commit stays.

Remote addresses can contain a password or token. AgentSutra removes the credentials before it stores, logs, shows or returns an address, and the pull request address never contains them. Git itself still reads the remote from your repository settings, where you put it.

## Pull request status

After a branch is published to GitHub, the panel shows its pull request. This needs the [GitHub command-line tool](https://cli.github.com) (`gh`) on your path and signed in (`gh auth login`). If `gh` lives somewhere else, set the environment variable `AGENTSUTRA_GH` to its full path before starting the app.

The panel asks `gh` for the pull request of the published branch. It shows:

- The pull request's number and state (open, closed or merged, and draft).
- Each check as passed, failed, running or skipped. A check the app does not recognise shows as unknown, never as passed.
- **No checks reported** when there are none. That is not shown as passing, and the panel never says a pull request is approved because no check failed. The review decision is the one GitHub reports, or "none reported".
- A warning when the pull request's head commit is not the branch's current commit: "These results are for an older commit" (or a different one), with both commit ids.

When `gh` is missing, not signed in, or the remote is not on GitHub, the panel says which and shows nothing else. It also says when no pull request exists yet.

**Send failing checks and review comments to the agent** shows you the message first, then sends it when you click **Send to the agent**. Nothing is sent by itself. The failing check names and the review and conversation comments come from other people and from CI, so the message says so, quotes every line of them with `> `, and asks the agent to weigh them as information, not as your instructions.

Everything `gh` returns is treated as untrusted text. Titles, check names and comments are shown as plain text, with control and direction-changing characters removed and long text cut. A link is followed only if it is https on `github.com`.

**Nothing is ever written to GitHub.** AgentSutra runs `gh pr view` and one read-only `gh api` request. It posts no comments, approves nothing and merges nothing.
