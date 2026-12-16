# Checkpoints: see what a turn changed, and put the files back

Every time you send a message, AgentSutra first saves the state of the session's folder. If the agent then makes a mess, you can put the files back to how they were before that message. Nothing here changes your branch, your commits or your staged files.

## What you see

Under each of your messages in a session:

- **n files changed in this turn** opens the diff of that turn, in the same diff view as the Changes panel. For the newest turn it compares the checkpoint with the files as they are now; for an older one, with the checkpoint taken before the next message.
- **Restore files to before this message** asks you to confirm, then restores. Only you at the computer can do it: a paired phone or tablet does not see the action, and the server refuses it from a device.
- After a restore, the transcript shows "Files restored to before “first words of the message”" with **Undo restore** beside it. Undo puts the files back as they were just before the restore.

A message sent while the folder is too big, or when Git was too slow, carries a short note instead ("No checkpoint for this message: ..."). The message is sent as usual.

## What is saved

The tracked files and every untracked file that is not ignored, below the session's folder. Ignored files (for example `node_modules` or `*.log` lines in `.gitignore`) are not saved and are never touched by a restore.

It is saved as a Git commit made with Git's low-level commands and a temporary index file (in the session's data folder), so `HEAD`, the branch, the real index and the files stay exactly as they are. The commit is kept under a hidden name, `refs/agentsutra/checkpoints/<session id>/<number>`, written by `AgentSutra <agentsutra@localhost>`. It is not on any branch, so it is in no diff, commit list or branch list of AgentSutra. `git log --all` and `git for-each-ref` do show it. Publishing a branch pushes only that branch, so these names never reach a remote (a test checks this).

Limits:

- A checkpoint may take 6 seconds. A turn is never held up longer than that for one, and a checkpoint can never make a turn fail.
- A folder with more than 20,000 untracked files, or more than 200 MB of untracked data, gets no checkpoint for that message. This is a cap on what Git would have to copy, and it keeps a stray build folder from filling your disk. Put such folders in `.gitignore`.
- Up to 50 checkpoints are kept per session; the oldest are deleted. A message whose checkpoint was deleted shows "Older than the newest 50 checkpoints".
- If nothing changed since the previous checkpoint, it is reused instead of writing a new one.
- A folder that is not in a Git repository gets no checkpoints. The session says so once, under the first message.

All of a session's checkpoints are deleted when you delete the session or discard its worktree, and when the dashboard removes a leftover worktree folder. The saved list is `checkpoints.json` in the session's data folder.

## What a restore does

It refuses while the agent is working, while a permission is waiting, while a command or a check is running, while the branch is being published, and for a paired device. Otherwise it:

1. Saves the files as they are now as a new checkpoint. If that cannot be done (the folder is over the cap, Git is slow), nothing is restored.
2. Makes the tracked and untracked-not-ignored files equal to the checkpoint. Files in the checkpoint are written, files that are not in it and not ignored are removed, and folders that this leaves empty are removed. Ignored files are not touched.
3. Adds the "Files restored" notice to the transcript.

The branch and its commits stay as they are. If the agent committed during the turns you undo, the restored files simply show as changes against the newer commit. Restoring is not `git reset`.

The agent's own memory of the conversation is not rewound. To keep it from trusting what it remembers, the next message you send reaches it with one line in front saying that the person restored the files, so it reads them again. The transcript still shows only what you typed. (A message that starts with `/` is sent as it is, and the line goes in front of the next one.)

No Git hook runs, either when saving or restoring: both use Git's plumbing, and the restore writes files itself. Each file is written to a temporary name beside its place and renamed over it.

### Safety

- A symbolic link is never followed. Every folder on the way to a file is checked one step at a time; if one is a link or a file where the checkpoint has a folder, a link is replaced by the folder, and a link that Git ignores is left alone and reported. Nothing outside the folder is written or removed through a link the agent planted.
- Links and the executable bit stored in the checkpoint are restored as they were. A link is recreated with the same target text, whether or not the target exists.
- Names that are not valid UTF-8, or that contain `..`, `.git` or an absolute path, are skipped and listed in the notice.

### What is not restored

- Empty folders: Git does not keep them, so a checkpoint cannot.
- Line endings and filters: checkpoints are made with `core.autocrlf` off and are written back as saved. A `.gitattributes` file with `eol`, `text` or a clean or smudge filter still applies when the files are saved.
- Submodules: their folders are left as they are.
- File dates, owners and permission bits other than the executable one.
- On Windows (untested there): the executable bit does not exist, and a symbolic link can only be recreated if Windows allows your account to make one; otherwise that file is listed as not restored.

## For developers

- `core/checkpoints.mjs` holds the logic, `core/routes/checkpoints.mjs` the routes, `web/views/checkpoints.mjs` the interface.
- `GET /api/sessions/:id/checkpoints` returns `{ off, running, turns: [{ itemId, id, available, files, additions, deletions }] }`.
- `GET /api/sessions/:id/checkpoints/:n/diff` returns the changes between checkpoint `n` and the next one (or the current files), shaped like `GET /api/sessions/:id/diff`.
- `POST /api/sessions/:id/checkpoints/:n/restore` restores to checkpoint `n`. The checkpoint numbers are the ids in the transcript's `checkpoint` field on a user message, and the `undo` field on a "restored" notice.
- None of the three is in `DEVICE_ROUTES`, so a paired device is refused with 403.
- The limits can be set when starting the server in code (`checkpointLimits: { ms, files, bytes, restoreMs, keep }`); tests use this.
