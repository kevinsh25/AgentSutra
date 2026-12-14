# Security and privacy

## Report privately

Please keep credentials and technical details of security problems out of public issues. Use **Security → Report a vulnerability** on [the repository](https://github.com/kevinsh25/AgentSutra/security) if that option is enabled. Otherwise use the public contact on the [maintainer profile](https://github.com/kevinsh25). If neither is available, open an issue asking only for a private reporting channel. Leave out the vulnerability details.

Include the revision or release, operating system, component, observed impact and a minimal example using dummy data. Never include live credentials, real customer records or your complete configuration. If a credential has been shared, revoke it through its provider.

## Scope

The current beta and the main branch are the focus for fixes. Earlier snapshots are development builds. There is no guaranteed response time.

- A local MCP server runs with your OS permissions. Review its code, source and arguments. A manifest can launch arbitrary programs. Only use manifests and installation directories you control.
- The portable launcher forwards selected environment variables and a base environment. It is not an isolation boundary. Upstream programs may make network calls. Treat their responses and logs as untrusted.
- Client exports print local paths and variable names. Treat the output as private. Never commit credentials, generated client settings or local manifests.
- The optional catalogue can download third-party code and run build scripts. Check the publisher and dependencies first. The Go service stores settings locally, including plaintext environment files. Protect your user account and backups.
- Keep the original API and WebSocket ports on loopback. Other local processes may reach these services. Do not proxy them to a network or use them on a shared, untrusted machine.
