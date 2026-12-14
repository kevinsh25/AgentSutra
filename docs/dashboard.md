## Dashboard

The dashboard (`#/home`, "Dashboard" in the sidebar) is the page AgentSutra opens when you already have sessions. It answers three questions: what is running, what needs you, and which worktrees are using disk space.

- **Summary.** Working, Needs you, Ready to review and Worktree disk use. Click one to jump to its section.
- **Needs you.** Sessions waiting for an approval are listed first, with what the agent is asking for and a link to the session.
- **Sessions.** A board with five columns. *Working*: the agent is running. *Needs you*: an approval is pending. *Ready to review*: the session has a worktree that is not merged and has uncommitted files or commits ahead of its base. *Failed*: the last turn ended in an error. *Done*: everything else that is not archived. A session with unmerged work is shown under Ready to review even if it also failed. A comparison run is one card, placed in its most urgent column, and links to the comparison. With more than one project you can filter the page by project.
- **Worktrees.** One row per session worktree: branch, uncommitted files, commits ahead, size, last activity. Sort by size or by last activity. *Discard* deletes the worktree folder and, if the branch is not merged, the branch too; the confirmation says how many uncommitted files and commits would be lost. The session stays in the list, closed. Running sessions and sessions waiting for approval cannot be discarded.
- **Cleanup.** "Remove merged worktrees" discards every merged worktree (the merged branches are kept). "Delete leftover folders" removes folders in the worktrees folder that no session refers to. Only folders inside AgentSutra's own worktrees folder are ever deleted.

Sizes are the total size of the files in each folder, measured in the background without following symlinks and cached for about a minute. A folder with very many files may show "measuring" for a moment; the page fills it in by itself. **Refresh** measures again.

The page updates as sessions change state and when a turn ends, and checks again every 30 seconds while it is visible.

The API behind it is `GET /api/dashboard` (add `?fresh=1` to skip the size cache) and `POST /api/dashboard/cleanup` with `{ "target": "merged" }`, `{ "target": "orphans" }` or `{ "target": "sessions", "ids": [...] }`.
