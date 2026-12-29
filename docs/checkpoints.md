# Checkpoints: see what a turn changed, and put the files back

Every time you send a message, AgentSutra first saves the state of the session's folder. If the agent then makes a mess, you can put the files back to how they were before that message. Nothing here changes your branch, your commits or your staged files.

## What you see

Under each of your messages in a session:

- **n files changed in this turn** opens the diff of that turn, in the same diff view as the Changes panel. For the newest turn it compares the checkpoint with the files as they are now; for an older one, with the checkpoint taken before the next message.
- **Restore files to before this message** asks you to confirm, then restores. Only you at the computer can do it: a paired phone or tablet does not see the action, and the server refuses it from a device.
- After a restore, the transcript shows "Files restored to before “first words of the message”" with **Undo restore** beside it. Undo puts the files back as they were just before the restore.

A message sent while the folder is too big, or when Git was too slow, carries a short note instead ("No checkpoint for this message: ..."). The message is sent as usual.

## What is saved

The tracked files and every untracked file that is not ignored, below the session's folder, byte for byte as they are on disk. Ignored files (for example `node_modules` or `*.log` lines in `.gitignore`) are not saved. A folder that is another Git repository (with or without commits) and a submodule are not saved and are never touched by a restore.

Each file is read as it is: no `.gitattributes` line, line-ending setting (`text`, `eol`, `core.autocrlf`) or filter (such as Git LFS) changes what is saved, and a restore writes those same bytes back. A file the agent did not touch therefore stays byte-identical, and a Git LFS file stays the real file, not its pointer. A symbolic link is saved as the text it points to, and never opened.

It is saved as a Git commit made with Git's low-level commands and a temporary index file (in the session's data folder), so `HEAD`, the branch, the real index and the files stay exactly as they are. The commit is kept under a hidden name, `refs/agentsutra/checkpoints/<session id>/<number>`, written by `AgentSutra <agentsutra@localhost>`. It is not on any branch, so it is in no diff, commit list or branch list of AgentSutra. `git log --all` and `git for-each-ref` do show it. Publishing a branch pushes only that branch, so these names never reach a remote (a test checks this).

Limits:

- A checkpoint may take 6 seconds. On a test machine a folder with 20,000 small files took about half a second (1.7 seconds the first time, when the files are new to Git). A turn is never held up longer than that for one, and a checkpoint can never make a turn fail.
- A folder with more than 20,000 untracked files, or more than 200 MB of untracked data, gets no checkpoint for that message. This is a cap on what Git would have to copy, and it keeps a stray build folder from filling your disk. Put such folders in `.gitignore`.
- Up to 50 checkpoints are kept per session; the oldest are deleted. A message whose checkpoint was deleted shows "Older than the newest 50 checkpoints".
- If nothing changed since the previous checkpoint, it is reused instead of writing a new one.
- A folder that is not in a Git repository gets no checkpoints. The session says so once, under the first message.

A file that was ignored is not saved. But if the agent un-ignores a file (for example it removes `.env` from `.gitignore`) and a checkpoint is then taken, that file's contents are stored in the repository's local Git objects, under `.git/objects`, until Git prunes them. These objects are never pushed: publishing pushes only the session's branch. To remove them once the session is deleted (which deletes its checkpoints), run `git gc --prune=now` in the repository.

All of a session's checkpoints are deleted when you delete the session or discard its worktree, and when the dashboard removes a leftover worktree folder. The saved list is `checkpoints.json` in the session's data folder.

## What a restore does

It refuses while the agent is working, while a permission is waiting, while a command or a check is running, while the branch is being published, while a terminal of the session is open ("Close the session's terminals first: a program running there may be writing to these files."), and for a paired device. While it runs, everything else that could write to the folder is refused with a message saying files are being restored: sending a message, starting a command or a check, publishing, creating or merging the pull request, committing, opening or typing into a terminal, and deleting the session. Otherwise it:

1. Saves the files as they are now as a new checkpoint. If that cannot be done (the folder is over the cap, Git is slow), nothing is restored.
2. Removes files that stand where the checkpoint has a folder (or inside a folder where it has a file), then writes every file of the checkpoint that differs from what is on disk, its `.gitignore` files among them.
3. Removes the files that are not in the checkpoint, except files that the ignore rules now in place ignore. A file is removed only if neither the ignore rules from before the restore nor the restored ones ignore it, so a file that was ignored when the checkpoint was taken (say `.env`) is kept even if the agent un-ignored it. Folders this leaves empty are removed.
4. Adds the "Files restored" notice to the transcript.

If some files cannot be written or removed (a read-only folder, a file Git ignores in the way), the others are still restored and the notice says "Files partly restored", with each file that was not and why. Undo restore then puts every file back as it was just before the restore.

The branch and its commits stay as they are. If the agent committed during the turns you undo, the restored files simply show as changes against the newer commit. Restoring is not `git reset`.

The agent's own memory of the conversation is not rewound. To keep it from trusting what it remembers, the next message you send reaches it with one line in front saying that the person restored the files, so it reads them again. The transcript still shows only what you typed. (A message that starts with `/` is sent as it is, and the line goes in front of the next one.)

No program named in the repository's Git configuration runs, when saving, showing or restoring. AgentSutra uses only Git commands that do not apply filters (`ls-files`, `hash-object --no-filters`, `update-index --index-info`, `write-tree`, `commit-tree`, `update-ref`, `cat-file`, `ls-tree`, `diff-tree`, `check-ignore`, `config`), and gives each one settings on its command line, which win over every config file: hooks point at an empty folder of AgentSutra's (no `pre-commit`, `post-index-change` or `reference-transaction` hook), `core.fsmonitor` is off, the attributes file is an empty one, signing, the pager and credential helpers are off, and fetching is not allowed (so a partial clone cannot fetch a missing object). Diffs are made with `--no-ext-diff` and `--no-textconv`. Newer Git versions can also run hooks listed by name in the config (`hook.<name>.command`), which the hooks folder setting does not cover; a repository whose config has such a line gets no checkpoints, and the note under the message says why. Your own global and system Git configuration is read as usual, as by the rest of AgentSutra, but the same command-line settings override it. Like every Git command of the app, checkpoints name the repository recorded for the session's folder and never look for one in the folder.

The restore writes files itself. Each file is written to a new temporary name beside its place (created exclusively, never through a link), the folders on its way are checked again, and then it is renamed over the old one.

### Safety

- A symbolic link is never followed, when saving or restoring. Every folder on the way to a file is checked one step at a time; if one is a link or a file where the checkpoint has a folder, a link is replaced by the folder, and a link that Git ignores is left alone and reported. Nothing outside the folder is read, written or removed through a link the agent planted.
- A folder that has become another Git repository is not written into; files the checkpoint has there are reported as not restored.
- What remains: between the last check of the folders on a file's way and the rename, a program running as your user could swap a folder for a link at exactly that moment. That is why a restore is refused while the agent, a command, a check or a terminal of the session is running; a program started elsewhere is not stopped.
- Links and the executable bit stored in the checkpoint are restored as they were. A link is recreated with the same target text, whether or not the target exists.
- Names that are not valid UTF-8, or that contain `..`, `.git` or an absolute path, are not written and not removed; each is listed in the notice. (A name that is not valid UTF-8 is also not saved.)

### What is not restored

- Empty folders: Git does not keep them, so a checkpoint cannot.
- Submodules and nested repositories: their folders are left as they are.
- File dates, owners and permission bits other than the executable one.
- Untested: macOS, Windows, case-insensitive file systems (where a restore that only changes the case of a name may not behave as expected), and repositories using SHA-256 object names.
- On Windows: the executable bit does not exist (it is kept from the index), and a symbolic link can only be recreated if Windows allows your account to make one; otherwise that file is listed as not restored.

## For developers

- `core/checkpoints.mjs` holds the logic, `core/routes/checkpoints.mjs` the routes, `web/views/checkpoints.mjs` the interface.
- `GET /api/sessions/:id/checkpoints` returns `{ off, running, turns: [{ itemId, id, available, files, additions, deletions }] }`.
- `GET /api/sessions/:id/checkpoints/:n/diff` returns the changes between checkpoint `n` and the next one (or the current files), shaped like `GET /api/sessions/:id/diff`.
- `POST /api/sessions/:id/checkpoints/:n/restore` restores to checkpoint `n`. The checkpoint numbers are the ids in the transcript's `checkpoint` field on a user message, and the `undo` field on a "restored" notice.
- None of the three is in `DEVICE_ROUTES`, so a paired device is refused with 403.
- `POST .../restore` returns `{ ok, partial, written, removed, failed: [{ path, reason }], failedCount, undo }`; the transcript notice carries `partial`, the first 50 of `failed`, and `failedCount` when there are more.
- The limits can be set when starting the server in code (`checkpointLimits: { ms, files, bytes, restoreMs, keep }`); tests use this, and `pause`, a function a restore waits for before it writes.

## Fork from a message

A checkpoint can also start a new session: **Fork from here**, beside **Restore files to before this message**, makes a new session in a new worktree whose files are that checkpoint, with the conversation above the message as read-only history and the message in the message box. Nothing is restored in the session you forked from, and it is not changed. See "Fork a conversation from a message, and continue with another agent" in [sessions.md](sessions.md) for what the new agent is told, the limits, and how setup and permissions behave.

The files are written with the same code as a restore, into a fresh worktree at the session's starting commit, so a file Git ignores is not in the fork, and a folder that is another Git repository is not either. If any file cannot be written, nothing is made. A message whose checkpoint is not kept (the oldest, beyond 50) cannot be forked. A paired device cannot fork.

