# AgentSutra roadmap

The first beta focuses on making local servers repeatable across clients. This page describes proposed work, without delivery dates.

## Next

- **Client compatibility.** Record the client, runtime and OS versions used in reproducible desktop smoke tests. Track discovery separately from successful tool calls. Start with the offline text and digest servers.
- **Troubleshooting.** Distinguish configuration errors, process launch failures, initialization timeouts and tool pagination failures in machine-readable diagnostics. Preserve the existing nonzero exit status.
- **Manifest editing.** Publish a JSON Schema with examples and test it against the CLI's actual validation rules.
- **Native UI.** Address Swift concurrency and decoding warnings. Check first launch and shutdown with the Go backend on Apple silicon and Intel Macs before distributing a native installer.

## Later

- Preview differences between a manifest and existing Codex, Claude Desktop or VS Code settings without modifying the user's files.
- Evaluate a shared manifest for the portable launcher and the original Go catalogue. Preserve current installations and make migration reversible.
- Investigate version pinning and provenance for catalogue integrations. Consider signed macOS packages after installation and rollback tests.

## Feedback

[Share a compatibility result or issue](https://github.com/kevinsh25/AgentSutra/issues/new/choose). Include your OS, client version and whether the demo worked before trying third-party servers. Never include API keys or client configuration files.
