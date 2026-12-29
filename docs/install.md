# Installing AgentSutra

AgentSutra needs nothing but Node.js 22 or newer for the command line, and Git for worktrees. The agent programs you want to run (`claude`, `codex`, `gemini` and others) are installed separately; none of the ways below includes them.

**Status today.** Only the first way works for everyone now. The others are prepared and tested as far as an offline machine allows, and go live when the repository owner publishes them (steps in `packaging/README.md`). The table says which is which.

| Way | Works today | Needs |
| --- | --- | --- |
| [From a clone](#from-a-clone) | Yes | Node 22+, Git |
| [npm and npx](#npm-and-npx) | **Not yet**: the package has not been published | Node 22+ |
| [Desktop installers](#desktop-app) | Built by the desktop workflow, unsigned; not yet on the releases page | none |
| [Signed desktop builds with updates](#desktop-app) | **Not yet**: needs signing certificates | none |
| [Homebrew](#homebrew) | **Not yet**: needs the npm package and a tap | Homebrew |
| [winget](#winget) | **Not yet**: needs a signed release and an accepted manifest | Windows 10 or 11 |

## From a clone

```sh
git clone https://github.com/kevinsh25/AgentSutra.git
cd AgentSutra
node agentsutra.mjs ui            # or: node agentsutra.mjs ui --demo   to try it with the offline demo agent
```

There is nothing to install: the app has no npm dependencies and no build step.

## npm and npx

Once the package is published:

```sh
npx agentsutra ui                 # run without installing
npm install --global agentsutra   # or install the command
agentsutra ui
```

A prerelease version is published under the tag `next`: `npx agentsutra@next ui`. The package contains the command line, the app, the web files, the Studio task board and the demo agent. It does not contain tests, documentation, screenshots, the benchmark kit (`bench/`, run it from a clone: `node bench/run.mjs`), the desktop app or the older Go and Swift code. Every command in `node agentsutra.mjs --help` works from the package; `test/package.test.mjs` packs it, unpacks it and starts the demo app from the unpacked copy to prove that.

The package is published with an npm provenance statement, which ties the tarball to the workflow run that built it.

## Desktop app

The desktop app is the same AgentSutra in its own window with a tray item and notifications. When a desktop release is published, download the installer for your system from the [releases page](https://github.com/kevinsh25/AgentSutra/releases): `.dmg` or `.zip` for macOS, `.exe` for Windows, `.AppImage` or `.deb` for Linux. Details, the warnings you get from unsigned builds and how updates work are in [desktop.md](desktop.md).

- Unsigned builds make your system warn you the first time; they never install updates by themselves.
- Signed builds (macOS, Windows) can download and install a newer version when you click **Download and install**, after checking the release checksum, the signature and the version. No signed build exists yet, and the install path has never run on a real Mac or Windows machine. If the publisher's certificate was renewed, the app refuses the update and you download the new installer by hand.

## Homebrew

Not yet available. When the owner has created the tap:

```sh
brew install <account>/agentsutra/agentsutra
agentsutra ui
```

The formula installs the npm package with Homebrew's Node.

## winget

Not yet available. When the manifest is accepted:

```powershell
winget install kevinsh25.AgentSutra
```

This installs the Windows desktop app, not the command line (use npm for that).

## Checking what you installed

`agentsutra --version` prints the version. For the desktop app, **Check for Updates…** shows it. To verify a downloaded desktop file by hand, compare its SHA-256 with the line in the `SHA256SUMS` file attached to the same release: `shasum -a 256 <file>` (macOS, Linux) or `Get-FileHash <file>` (Windows).

Until then you can build the installers yourself (`cd desktop && npm ci && npm run dist`) or take them from a run of the desktop workflow.
