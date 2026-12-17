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

### Hooks, signing and Git settings

The Commit button, **Publish branch…**, Merge and the follow-up push run **no Git hooks**: no `pre-commit`, `commit-msg`, `post-commit`, `pre-push`, `post-checkout` or any other, whether from `.git/hooks`, `core.hooksPath` or a tool such as Husky or pre-commit. Each Git command the app runs points the hooks setting at an empty folder of its own, because a hook is a program in the repository that a session's agent may have written. Run your hooks yourself from a terminal (`git hook run pre-commit`, `npx husky`, `pre-commit run --all-files`) before you publish, or rely on CI. On Git versions that can name hooks in config (`hook.<name>.command`), the app refuses to commit, merge or push in a repository whose config has such a line, and says so.

Commits the app makes are **not signed**, even if your Git settings ask for it (`commit.gpgSign`), because signing starts the program named in `gpg.program` or `gpg.ssh.program`. If your branch rules require signed commits, sign them yourself from a terminal (`git commit --amend -S` or `git rebase --exec 'git commit --amend --no-edit -S'`) and push from there. The editor, the pager, file system monitors, submodule recursion and automatic maintenance are switched off in the same way. See [the sandbox guide](sandbox.md#git-commands-the-app-runs) for the full list.

The push uses your remote, your credential helper, your `insteadOf` rewrites, your proxy settings and your `core.sshCommand`, from the repository or from your global settings, so a normal repository publishes as before. It refuses, before committing anything, when the **repository's own** config (not your global one) sets `remote.<name>.receivepack`, `remote.<name>.uploadpack`, `remote.<name>.vcs`, `core.gitProxy` or any `protocol.*` key, with: "This repository's own Git config sets KEY, which makes Git start a program or choose how it connects, so AgentSutra will not push with it. Push from a terminal, or remove the setting with "git config --unset KEY"." Only the https, http, ssh, git and file transports are allowed; a remote that uses `ext::` or another remote helper is refused by Git.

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
- an **open** pull request already exists for the branch, or `gh` is missing or not signed in.

If the session was started from an issue, the form also offers to link back to it; see [Starting a session from an issue](issues.md#linking-the-pull-request-back-to-the-issue).

A pull request that is closed or merged does not count: the panel shows it with **Create a new pull request…**, and the form says "Pull request #N for this branch is closed. This creates a new one."

The form names the repository the pull request will be created in, for example `me/widget` and the remote `fork`. That is the repository of the remote you published to, which for a fork is the fork, not the project it came from. AgentSutra does not create pull requests across repositories, so a pull request from a fork into the original project is opened on GitHub. The merge dialog names the same repository.

On Windows a fake or real `gh.cmd` cannot be given `%`, `!` or line breaks in an argument; a title with those fails with a message saying so. A real `gh.exe` has no such limit.

A new file the agent made is shown in the diff as a patch. A link is never followed: it is shown as Git shows it, with the text of the link (`new file mode 120000`) and not the contents of what it points to, and a file that has more than one name (a hard link) is not shown. This holds for everything built on the diff: the Changes panel, a paired device's view, hand-off patches and Draft.

## Draft the commit message or the pull request text with a model

The **Publish branch** dialog (commit message) and the **Create pull request** form (title and description) have a **Draft** button. It asks one of your model connections (the ones on the **Models** page) to write the text from this session's changes. The answer goes into the fields, which stay editable: nothing is committed, published or created until you press **Publish branch** or **Create pull request** yourself.

- **Your choice of connection.** The first time, you pick which connection to use; it is remembered as a setting (`draftConnection` in `state.json`, an id and never a key) and can be changed in the list next to the button. The button's tooltip names the connection that will be used. With none set up, the button says so and links to the Models page. A connection that is turned off or has no key is not offered.
- **What is sent.** The list of changed files, the diff cut to about 24,000 characters (at most 4,000 for one file, with a note to the model when anything was cut, and a line in the page saying the draft may miss changes), and the first and the latest few messages you typed in the session's message box, each cut to 1,200 characters. A message that a team lead, an automation, a trigger, an issue, a hand-off or an import put in the session, one that quotes outside material, and sessions saved before this version (their messages carry no mark) are not sent. Saved keys are removed from all of it first. It never sends keys, the environment, folders outside the worktree, other sessions or the agent's replies. It goes only to the address the connection was saved for, with the key that was saved for that address, and a redirect is not followed.
- **What comes back is untrusted.** The model reads text an agent wrote, so its answer is treated as a stranger's: escape sequences and hidden or direction-changing characters are removed, anything that looks like a saved key or a token (`sk-`, `ghp_`, `xox…`, and so on) is replaced with `[key hidden]`, the length is capped (a commit message at 72 characters for the first line and about 1,800 in all; a pull request title at 200 and the description at 8,000), and it is put in the fields as text, never as HTML. Lines that would close an issue (`Fixes #1`, `closes owner/repo#7`, `Resolved` with an issue address, in any letter case) are left out, and `@names` are put in backticks so that nobody is notified; a note under the button lists what was left out. Only the **Close issue** checkbox adds a closing line. If a field already holds text you wrote, the draft is shown beside it with **Replace what is in the fields** and **Keep my text**.
- **It costs money, and only on a click.** One request per press, one at a time for a session and at most six a minute. The answer is capped at 2,000 tokens. Tokens the service reported are counted even when the request fails midway; when it reported none, a line in the session says one request was not counted. Its tokens are added to the session's usage, and its cost too when the connection reports one (OpenRouter does; most services do not, and then only tokens are counted). It is not a turn. Nothing drafts on its own: no automation, trigger, team or follow-up uses it, and a paired phone or tablet cannot (the buttons say so, and the routes are closed to devices).
- **Limits.** A request that takes longer than 90 seconds is stopped. The built-in agent's model formats are used (Messages API and Chat Completions); a service that is not compatible fails with the message it sent. A draft is as good as the model and the diff it saw: read it before you use it.

## Merge the pull request

**Merge pull request…** opens a confirmation that shows the commit, the checks summary and the review decision as the app sees them now. You choose **Merge commit** (the default), **Squash and merge** or **Rebase and merge**, and whether to delete the branch on GitHub (off by default).

The request carries the commit id you confirmed. The server reads the pull request again right before merging and refuses when it is not open, is a draft, has a different head commit than the one you confirmed, or has any failed check. A check that is running or has an unknown result also stops it, and so does a pull request on which no check has reported yet ("No checks have reported yet"), unless the dialog's second, separate box ("I understand that not every check has passed, and I want to merge anyway") is ticked, which sends `"evenIfChecksNotGreen": true`. A failed check is never overridden. The command is `gh pr merge NUMBER --repo github.com/OWNER/REPO --merge|--squash|--rebase --match-head-commit SHA`, with `--delete-branch` only if you ticked it. It never uses `--admin` or `--auto`.

`gh pr merge` can exit successfully when GitHub has only accepted the request: the branch has a merge queue, or its rules wait for reviews or checks. So after `gh` answers, the app reads the pull request again and writes "Merged pull request #N" to the transcript only when GitHub reports it as merged. Otherwise the dialog and the panel say "GitHub accepted the request to merge pull request #N but has not merged it yet", the transcript says it was asked and has not merged, and the pull request stays shown as open. Refresh the panel later. This warning is kept only while the panel is open; the pull request's own state on GitHub is the record.

When `gh` refuses, the message keeps the line that carries GitHub's reason. Lines that advise `--auto` or `--admin` are left out, because the app never uses those flags. For the common cases it says what to do next: "GitHub's branch rules block this merge: required reviews or checks are not met. Merge on GitHub when they are", or that the branch conflicts with its base.

After a merge the panel shows the pull request as merged. The session and its worktree are kept; delete them yourself when you are done. Whether a branch deletion on GitHub also works when the branch is checked out in a worktree is up to `gh`; if it fails the merge itself may already have happened, so refresh the panel.

## Follow up without clicking

Off by default. In the pull request panel, tick **When checks fail or a reviewer comments, send it to the agent**. It is stored on the session, set only by you through the app: an agent, a paired device, a session update or a new session cannot turn it on, and there is no default for new sessions.

While it is on and the app is running, the app asks `gh` about the session's pull request once a minute and, when the session is idle and there is something new, sends one message built by the same code as the **Send failing checks and review comments** message, so text from other people stays quoted and marked as theirs. Something new is:

- a check that failed on the pull request's current head commit and was not sent before;
- a review, review comment or conversation comment not sent before whose author's association with the repository is `OWNER`, `MEMBER` or `COLLABORATOR`. Comments from anyone else are never sent automatically; the panel counts them and you can send everything with the button as before.

Failed checks are different from comments. A check or a commit status can be created by any installed GitHub app or by anyone with write access, and GitHub does not tell the app who. So **failed checks are sent whoever created them, while comments are filtered by author association**. To keep that narrow, the automatic message carries only each failed check's name (control characters removed, cut to 100 characters) and its link when it is https on `github.com`. It never carries a check's output, title, summary or description. They sit inside the same marked, quoted block as the comments.

Limits:

- At most 3 rounds, or the number you choose from 1 to 10, counted **per session**: a new pull request number does not reset the count. If the pull request for the branch changes while follow-up is on (the agent closed it and opened another, for example), follow-up turns itself off and says so. Turning it on again yourself starts a new count for the pull request that exists then. The counter ("Round 1 of 3") is in the panel, with **Stop following up**.
- A message has a size limit of about 30,000 characters. Items are added until the next one would not fit; only those are sent and recorded as sent, the message says how many were left out, and the rest go in the next round. Each round counts toward the limit.
- Never while a turn is running or a permission is waiting, never for a pull request that is closed or merged, and never when the session is in Full access mode unless you confirmed that when turning it on. If the mode becomes Full access afterwards, follow-up turns itself off and says so.
- Follow-up does not change the session's permission mode.
- Every round adds an item to the transcript saying what was sent and why.

A second setting, **Push the branch after each follow-up** (off by default), publishes the commits the agent made, with these rules:

- It pushes only to the remote you published the branch to, and only the session's own branch, never forced. It never pushes for a session you have not published, and it does not change where the branch is published.
- It never commits. If the worktree has uncommitted changes after a round, it does not push; the transcript says the changes are waiting for you to review and publish them with **Publish branch**.
- Before pushing, it reads what would go out (everything between the last published commit and the branch's head) and refuses, turns the setting off and says why when the change touches anything under `.github/` (workflows run with the repository's secrets), `.circleci/`, `.buildkite/`, `.githooks/` or `.husky/`, or a file named `.gitlab-ci.yml`, `azure-pipelines.yml` or `Jenkinsfile`, at any depth; when a changed file's name or content contains a key or credential saved in the app; when a file larger than 5 MB is added or changed; or when more than 200 files changed. Read the diff, then publish by hand. A manual **Publish branch** is not affected by these rules.
- A push that fails for a reason that may pass (the network, the server) is tried again on a later poll, up to 3 times per commit; then the transcript says to publish by hand. A refusal above is not retried.

Without it, the panel says the agent's commits are waiting to be published.

## Update the branch from its base

A session's worktree is made from the project's base branch once. When that branch moves on, the Changes panel says how many commits the session is behind (for example "3 commits behind main") and shows **Update from main**. The button merges the base branch into the session's branch. It is always a merge and never a rebase: the branch may already be published, and AgentSutra never rewrites history or force-pushes.

- **Before it starts**, AgentSutra saves a checkpoint of the folder (see [checkpoints](checkpoints.md)). A folder too large to save does not stop the update; the transcript says no checkpoint was taken. A checkpoint puts files back but does not undo a commit: to go back from a merge that stopped on conflicts, use **Abort update**.
- **Refused** while the agent is working, setup, an action that writes, a check, a command or a restore is running, while the branch is being published, and when the session has uncommitted changes (commit them first, so nothing of yours is in the way of the merge). The message says which.
- **Not available** for a team's lead or workers. A worker's changes are applied to the next worker against the team's own base, so moving a worker's base would break that.
- While an update (or a revert) runs, the session refuses messages, commits, merges, publishing, restores, commands, checks and hand-offs.
- Git's own settings such as `merge.ff` do not change how the update merges. A merge, cherry-pick, revert, rebase or bisect already under way in the session's folder refuses the update.
- After an update the Changes panel compares your work with the new base, so the diff shows only what the session itself changed.

### When the merge stops on conflicts

The worktree is left as Git wrote it, with conflict markers, and the panel lists the conflicted files. File names come from Git and are shown as text. Two buttons:

- **Abort update** runs `git merge --abort`. The branch is exactly as it was before.
- **Ask the agent to resolve** sends the session's agent a message written by AgentSutra, with fixed wording and the names of the files that still have markers (cleaned as text, at most 40). It is not marked as something you typed, so it cannot be sent ahead of the queue with "Send now". It tells the agent to edit each file and remove the markers, and not to commit or abort. It does not ask the agent to run Git: in a sandboxed project the Git folder is read-only for the agent.
- **Mark resolved** is for a conflict that leaves no markers in the file (deleted on one side and changed on the other, a binary file added on both sides). Only you can press it, and the panel says what will be committed for the file: the file as it is now, or its deletion.

**Finish update** appears when nothing is left to resolve: no conflicted file still holds a `<<<<<<<` line (seven or more characters, so a longer `conflict-marker-size` counts) together with a `>>>>>>>` line, and every conflict without markers is marked resolved. (A file that really contains both, such as a guide about merging, keeps the update open: abort, then update by hand.) Finishing stages only the conflicted files, each as it is now, and makes the merge commit through Git, with hooks turned off like every commit the app makes. If the agent changed other tracked files while the update was open, Finish is refused and lists them; **Include these N other changed files** is your explicit choice to put them in the merge commit. If the agent finishes or aborts the merge with Git itself, the panel notices and cleans up.

While an update is unfinished, **Commit**, **Merge into base**, **Publish branch**, creating or merging a pull request, **Hand over**, the patch export and the brief (the files hold markers) are refused with a message that says why. The state is saved with the session, so it survives a restart of AgentSutra: the files are still conflicted and the buttons are still there.

A paired device sees that an update is waiting ("3 commits behind main", or that one stopped on conflicts) but cannot start, abort, finish, ask or revert. Those are done at the computer.

## Undo a merge

After you merge a session into the base branch with **Merge into main**, the Changes panel shows **Revert this merge** for as long as that merge commit is still on the base branch. It adds a revert commit (`git revert -m 1`) on the base branch in the project folder. Nothing is removed from history.

- Only the merge of this session's own branch tip is offered: AgentSutra records the merge commit only when the merge made a new commit whose second parent is the branch, and checks that again before reverting. A merge that had nothing new in it ("Already up to date") has no commit of its own and cannot be reverted, and never reverts another session's merge.
- It is refused when the project folder has uncommitted changes to tracked files, when a merge, cherry-pick or revert sequence, rebase or bisect of your own is under way in the project (it never touches one, and a failed revert is rolled back only if it is the one it started), when the project is on another branch than the base, and when the revert would conflict with later work on the base branch (it is rolled back and says so).
- Only a real merge commit is covered. When the merge was a fast-forward, or the branch was already merged, there is no merge commit to revert and the button is hidden. Reverting a range of fast-forwarded commits is not supported. Sessions merged by an older version of AgentSutra do not show the button either.
- After a revert the button is replaced by a note. To merge the same branch again, revert the revert first: Git treats the reverted changes as already merged.
- While a revert or a merge runs in a project, other sessions' merges into it wait: they are refused with a message to try again.
- Stacked pull requests are not part of this.

## What is written to GitHub

**Draft** sends a request to your model connection, not to GitHub. AgentSutra writes to GitHub only when you click **Create pull request** or **Merge pull request**, or when you have turned on **Push the branch after each follow-up** for a session (a push, through Git, under the rules above). It posts no comments, approves nothing and never changes a pull request's settings. Creating, merging and both follow-up settings are closed to paired devices.
