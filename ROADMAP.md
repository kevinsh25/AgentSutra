# AgentSutra roadmap

The [Studio beta](docs/studio.md) covers local task tracking, parallel worktrees, patch comparison, handoffs and MCP configuration. Our first goal is to reduce the time between assigning a task and accepting a tested change. See [the fork review and benchmark plan](docs/field-notes.md) for the reasoning behind these priorities.

## Next

| Priority | Outcome | Evidence required |
| --- | --- | --- |
| 1. Agent compatibility | A maintainer can quickly tell which local CLIs can actually run a task | Record CLI version, OS and permission mode. Run a documented edit on a disposable repo, verify the patch and distinguish approval failures from missing executables. |
| 2. Worktree lifecycle | A maintainer can safely reclaim space and recover a stopped task | Show disk use, distinguish saved patches from later edits, refuse automatic cleanup of changed worktrees and test recovery after termination. |
| 3. GitHub review | A selected candidate can be followed through pull request review and CI | Start with explicit, read-only import of a single PR. Tie checks to the head commit and show stale, unknown, pending, failing and successful states. Never infer approval from absent checks. |
| 4. Reproducible comparisons | Users can compare reliability across agent versions | Publish fixtures, acceptance criteria and raw measurements for a small set of tasks. Include unsuccessful runs, manual steps and costs when available. |
| 5. MCP compatibility | Users can identify what works in an actual editor | Test discovery and tool calls separately. Start with [VS Code](https://github.com/kevinsh25/AgentSutra/issues/3). Track startup, handshake and pagination errors in machine-readable reports. |

## Later investigations

- Explore remote supervision after defining authentication, revocation, transport protection and per-project access. The local listener must stay private.
- Evaluate opt-in issue tracker inputs and notifications after the GitHub workflow works end to end. Exclude source, prompts and secrets from notifications by default.
- Preview changes to existing client configurations, make migration reversible and evaluate a shared manifest with the Go catalogue.
- Resolve Swift concurrency and decoding warnings. Verify startup, shutdown and rollback on Apple silicon and Intel Macs before distributing a native installer.

[Share a compatibility result or issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose). Include the OS, client version and whether the offline demo worked. Never include API keys, session links or client settings.
