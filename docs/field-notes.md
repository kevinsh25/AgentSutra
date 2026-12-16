# What coding-agent forks are shipping

Snapshot taken on 14 December 2026. This is a sample of public GitHub projects. It focuses on workflows that a maintainer of a small repository can try and verify independently.

## How we checked the signal

We searched GitHub for forks and checked the upstream repository relationship, public changes, release notes and individual release assets. The table shows one named application asset per release. GitHub counts downloads, including retries and automation. These numbers cannot establish unique users, retention or product quality. Asset counts and stars change over time. Updater manifests, checksums and block maps are excluded.

| Fork and upstream | Stars at snapshot | Example release asset downloads | Product lesson |
| --- | ---: | --- | --- |
| [Blackfish](https://github.com/saltyfireball/orca/blob/main/FORK.md) from [Orca](https://github.com/stablyai/orca) | 380 | [v1.4.309001](https://github.com/saltyfireball/orca/releases/tag/v1.4.309001) · 88 Apple Silicon Mac ZIP | Document deviations from upstream and keep a repeatable release process. |
| [MobileFork Agent](https://github.com/adybag14-cyber/hermes-agent) from [Hermes Agent](https://github.com/NousResearch/hermes-agent) | 258 | [v0.13.162](https://github.com/adybag14-cyber/hermes-agent/releases/tag/v0.13.162) · 1,931 universal Android APK | Make offline use and small screens first-class test cases. An Android app is a separate undertaking. |
| [T3 Kanban](https://github.com/what1f/t3kanban) from [T3 Code](https://github.com/pingdotgg/t3code) | 31 | [v0.1.2](https://github.com/what1f/t3kanban/releases/tag/v0.1.2) · 26 Windows x64 EXE | Let a task keep its candidates, history and review decision together. |
| [AronPerez's fork](https://github.com/AronPerez/agent-orchestrator) of [Agent Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator) | 4 | [v0.15.10-fork.1](https://github.com/AronPerez/agent-orchestrator/releases/tag/v0.15.10-fork.1) · 4 versioned Apple Silicon Mac ZIP | A local workflow can be valuable without a hosted login. Evidence for adoption here is limited. |

For example, two updater metadata files alone accounted for 9,304 requests on T3 Kanban v0.1.2. Its Windows installer had 26. Adding all its asset counters together would greatly overstate what the public data can tell us.

[Campfire](https://github.com/astraly-labs/campfire), another T3 Code fork, is useful for studying shared machines and team sessions. It lacked comparable published release assets at the time of this review. Other relevant comparisons include [Emdash](https://github.com/generalaction/emdash), [Paseo](https://github.com/getpaseo/paseo) and [Agent Deck](https://github.com/asheshgoplani/agent-deck).

## Decisions for AgentSutra

- **T3 Code and T3 Kanban** put coding agents inside a workspace. Studio keeps the whole task together with its attempts, test outcomes, downloadable patches and a reversible choice.
- **Orca** demonstrates parallel agents and separate working directories. Studio ties several candidates to the same base commit and runs the same configured check in each. A later agent can start from the exact saved patch.
- **Agent Orchestrator** connects tasks to pull requests and CI. Our next step is a read-only view of checks and reviews tied to the correct head commit. Publishing and merging still require a separate decision.
- **Hermes** makes context reusable. Studio has explicit, editable project notes and optional local model review. A portable review brief leaves out conversation history, notes and source code.

Use the [offline exercise](studio.md) to verify the implemented parts. It demonstrates the workflow with deterministic scripts. It cannot compare the reasoning quality of AI models. Live provider coverage, remote access, notifications and shared sessions are still work to do.

## How to compare future releases

Pick a small public repository and pin one revision. Prepare the same tasks and a clean environment for every tool. Include a bug with a regression test, an edit spanning multiple files, a failed check, an interrupted run and a patch transfer to a different agent. Record the model, CLI version, OS, permission mode, time limit and any manual intervention.

Measure time to the first reviewable patch, independent tests passed, unrequested files touched, successful restarts, successful handoffs and total reported cost per accepted patch. Record unavailable cost data as unknown. Keep the acceptance tests outside the candidate checkout where practical. Publish raw, redacted observations and failures with any future comparison. This release makes no head-to-head performance claim.
