# AgentSutra desktop app

The desktop app is the same AgentSutra you get from `node agentsutra.mjs ui`, in its own window. It runs the same server inside the app, with the same private link, the same cookie and the same checks on every request, then shows it in a window. Nothing about the access model changes. The app makes no network requests of its own; the spellchecker (which would download dictionaries) is turned off, and in six launches with a full network log, only loopback addresses were seen.

It adds a few things a browser tab cannot do: a tray or menu-bar item with a live count, a badge for sessions that need approval, one window per machine, and system notifications that keep working while the window is closed to the tray.

## Run it from source

You need Node 22 or newer and Git. The desktop app lives in `desktop/` with its own dependencies; the rest of the repository still has none.

```sh
cd desktop
npm install
npm start
```

Useful variables, all optional:

| Variable | Effect |
| --- | --- |
| `AGENTSUTRA_HOME` | Data folder. Defaults to `~/.agentsutra`, the same folder the command line uses. |
| `AGENTSUTRA_DEMO=1` | Show the offline demo agent even when real agents are installed. |
| `AGENTSUTRA_USER_DATA` | Where Electron keeps its own files (window position, local storage). |

The agent command line tools (`claude`, `codex`, `gemini` and the others) are not bundled. Install them as usual; the app finds them on your PATH. When it is started from Finder or a desktop launcher, which do not pass on your shell's PATH, the app asks your login shell for its PATH once at startup (macOS and Linux) so those tools are still found. If that fails, it carries on with the PATH it has.

## How it relates to the command line

- Both use `~/.agentsutra`, so sessions, settings and projects are shared. Do not run the app and `node agentsutra.mjs ui` against the same folder at the same time; two servers writing one folder is not supported. Use `AGENTSUTRA_HOME` to keep them apart.
- The MCP commands (`check`, `probe`, `export`, `run`) stay in `agentsutra.mjs`. Agents started by the desktop app launch MCP servers through the same `agentsutra.mjs`, bundled inside the app.
- Inside Electron, `process.execPath` is the Electron binary, not Node. Children that are meant to be Node (the demo agent, the MCP launcher, MCP servers started with the command `node`) are started with `ELECTRON_RUN_AS_NODE=1`; this is set for the one child whose command is `process.execPath` (in `core/proc.mjs` and `cli/manifest.mjs`), only when `process.versions.electron` is set. Agents themselves do not get it. MCP exports (`/api/mcp/export`) and each agent's MCP configuration state it explicitly for the launcher.
- The app keeps the same local port between launches (saved as `port.json` in its data folder; a new random one is used if it is taken), so the page's own saved settings, such as the notification choice, are kept.
- Copy buttons work: the app's own page may write to the clipboard. Every other browser permission except notifications is refused.
- Quitting by any route (menu, tray, SIGTERM, SIGINT) stops the agents, saves state and exits within a few seconds.

## Using it

- Closing the window while agents are working asks whether to keep running in the tray or quit and stop them. With nothing running, closing quits on Windows and Linux; on macOS the app stays in the Dock like other Mac apps (quit with Cmd+Q).
- The tray or menu-bar item shows how many sessions are working and how many need approval, and has Show, New session and Quit. The count that needs approval is also the Dock badge on macOS.
- A second launch focuses the running window.
- Cmd/Ctrl+N starts a new session. Links to other sites open in your default browser and never inside the app.
- **Check for Updates…** (in the app menu on macOS, under Help elsewhere) tells you whether a newer release exists. A signed build can then download and install it when you click; an unsigned build only opens the release page. See [Updates](#updates).

### Notifications

Turn them on in Settings, Notifications. The app never asks for permission before you do. You get a notification when a session starts waiting for approval, and when a session finishes or fails while the window is hidden or not focused. Clicking it brings the window forward and opens that session. You are not notified about the session you are looking at.

## Build installers

```sh
cd desktop
npm ci
npm run dist
```

`npm run dist` builds for the operating system you run it on and writes to `desktop/dist/`:

| System | Output |
| --- | --- |
| macOS | `.dmg` and `.zip`, for Intel and Apple silicon |
| Windows | `.exe` (NSIS installer), x64 |
| Linux | `.AppImage` and `.deb`, x64 |

Build only the unpacked app, which is quick and good for checking the layout, with `npx electron-builder --dir`.

The installer bundles `core/`, `web/`, `cli/`, `examples/`, `agentsutra.mjs` and `LICENSE` from the repository root next to the app (in `resources/`), so the app's relative imports (`../core/server.mjs`) work the same in a package as from source. The package does not use asar, because agents and MCP servers start `agentsutra.mjs` and the demo agent as ordinary files.

`.github/workflows/desktop.yml` builds all three systems on `workflow_dispatch` and on tags that start with `v`, runs the smoke test on Linux, and keeps the installers as workflow artifacts. It does not publish a release. It needs no secrets; if the signing secrets below exist it uses them.

`.github/workflows/desktop-release.yml` makes a release. Start it by hand from `main` with a version: it checks that the version equals `package.json`, `desktop/package.json` and `core/util.mjs`, builds the three systems, verifies the signatures when the build was signed, writes `SHA256SUMS` over every installer and creates a **draft** GitHub release `v<version>` with all of it attached (marked as a prerelease when the version has a `-`). Nothing is public until you open the draft and press Publish. If `releases/v<version>.md` exists it becomes the release notes, otherwise GitHub generates them.

### Smoke test

```sh
cd desktop
npm run smoke                 # on Linux without a display: xvfb-run -a npm run smoke
SMOKE_PACKAGED=dist/linux-unpacked/agentsutra npm run smoke   # test a built app instead
```

It starts the app with Playwright's Electron support, a throwaway data folder and the demo agent, waits for the interface, runs a demo session to the end, checks that an MCP server started with `node` answers a probe, checks the menu, blocked navigation, the close prompt, clipboard writes, that a second launch keeps the same origin and saved settings, and (in `signal-smoke.mjs`) that SIGTERM, SIGINT and File > Quit end the app and a later launch starts normally, and fails on any console error. Playwright must be installed (`npm install --global playwright`; the browsers are not needed). Set `SMOKE_SCREENSHOT=file.png` to keep a picture of the window.

## Updates

The app never checks for a new version by itself. **Check for Updates…** (the AgentSutra menu on macOS, Help elsewhere) asks GitHub for the latest published release of `kevinsh25/AgentSutra` and tells you whether a newer version exists. The request goes only to `api.github.com`, carries no cookies or identifiers and the generic user agent `AgentSutra-desktop`, follows no redirects, and gives up after 10 seconds or 1 MB.

**Check for updates when the app starts** is off by default. Turn it on and the app checks at most once a day, quietly, and speaks up only when something newer exists. The choice and the time of the last check are kept in `updates.json` in the app's data folder, next to `port.json`.

What happens after "a newer version exists" depends on the build you run.

- **Unsigned builds** (a copy run from source, or installers made without the signing secrets) cannot tell that an update really comes from the same publisher, so they install nothing. The dialog offers **Open release page**, which opens a release page of this repository taken from the reply, and that is the only address opened.
- **Signed builds** on macOS (Intel and Apple silicon) and Windows (x64) also offer **Download and install**. Nothing is downloaded until you click it. Linux builds are not signed and only open the release page.

What Download and install does, in this order, and stops at the first failure with nothing changed:

1. It works out the file for this system from the release version (`AgentSutra-<version>-mac-<arch>.zip` or `AgentSutra-<version>-win-x64.exe`) and refuses unless the running build is signed (checked now, not remembered), the release is newer than the running version (no downgrade, no reinstall) and its page is a release page of `kevinsh25/AgentSutra`.
2. It downloads `SHA256SUMS` and the file from `https://github.com/kevinsh25/AgentSutra/releases/download/<tag>/`. GitHub answers with a redirect to its own storage; each hop is checked by hand and only `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com` over https, with no credentials, are followed (at most five hops). Files above 800 MB are refused.
3. The SHA-256 of the file must equal its line in `SHA256SUMS` of the same release. A mismatch deletes the file.
4. The platform's own signature check, against the running app. Nothing is decided from text that the downloaded file could shape, and nothing from the download goes into the rule that is checked:
   - macOS: the zip is unpacked into an empty folder. The only entry at the top level must be `AgentSutra.app`, spelled exactly so, and `lstat` must say it is a real folder, not a symlink; any other entry (including `__MACOSX`) or a name with a control character refuses the install. The app must then pass `codesign --verify --deep --strict -R=<requirement>`, where the requirement is `anchor apple generic and identifier "io.github.kevinsh25.agentsutra" and certificate leaf[subject.OU] = "<team>" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`. That is a Developer ID Application certificate issued through Apple's Developer ID intermediate, for this bundle identifier, from the same team as the running app; a self-signed or ad-hoc app does not pass. `<team>` comes from the running app: its `codesign -dv --verbose=4` output must hold exactly one line `TeamIdentifier=` followed by ten capital letters or digits, and the running app must itself pass the same requirement before the value is used. Codesign evaluates the requirement; the program reads only its exit status. Then `plutil -extract CFBundleShortVersionString raw -o - Info.plist` must print exactly the announced version (and it must be newer than the running one); if it cannot be read, the install is refused. After the swap the app is verified against the requirement again and its version is read again, and the old app is put back if either fails.
   - Windows: one PowerShell call (started by its full path under `%SystemRoot%\System32\WindowsPowerShell\v1.0\`, with `-NoProfile -NonInteractive`, the file path passed in an environment variable, not in the script text) reads `Get-AuthenticodeSignature` and the file's version resource. The status must be `Valid`; the signer certificate's subject, issuer and the SHA-256 of its public key must all equal those of the running program, read the same way; and `ProductVersion` must be exactly the announced version while `FileVersion` must be that version, optionally followed by `.<digits>` (electron-builder's NSIS target writes the full version string, prerelease included, into `ProductVersion`, and into `FileVersion` the same plus the build number when one is set; this was read in `app-builder-lib` 26.18, not seen on a real installer). A missing, older, or differently spelled version refuses the install, so a genuine older installer cannot be offered as an update. If the publisher renewed the certificate, issuer or key differ and the update is refused: download that release by hand.
5. It asks a second time, **Restart and install**, because installing stops running sessions. On macOS it copies the new app next to the old one, swaps them, verifies the result again, and puts the old app back if anything fails; then the app relaunches. On Windows it starts the verified installer, which shows its wizard, and the app quits.

The hash comes from the same release as the file, so on its own it only catches a damaged or swapped download; the signature check is what stops a file made by someone else.

### Why this is not `electron-updater`

`electron-updater` was considered first and read, not just assumed. On Windows it checks the installer's signature only when `publisherName` is set in the build configuration, and that name has to be known before the first signed build exists; without it the check is skipped without a message. It checks its own `latest.yml` hash, not `SHA256SUMS`. It cannot be run without a signed, installed app, so none of its behaviour could be tested here. The small module in `desktop/installer.mjs` has no Electron imports, takes the signature checks as plain functions, and is covered by `test/desktop-installer.test.mjs` with a fake GitHub and fake `codesign`, `ditto` and PowerShell. The cost is that the code that swaps the app and starts the installer is ours to maintain. **That code has not been run on a real Mac or Windows machine with a real signed build.**

## Signing and notarising

To have signed builds, the repository owner adds secrets to **Settings, Secrets and variables, Actions** and runs the desktop workflow again. Nothing in the code changes. **This path has not been run with real certificates and is untested until they are added.**

| Secret | What it is | Where to get it |
| --- | --- | --- |
| `CSC_LINK` | The macOS "Developer ID Application" certificate with its private key, exported as a `.p12` file and encoded with `base64 -i cert.p12` (a link or file path also works) | Apple Developer Program (about 99 USD a year): create the certificate under Certificates, Identifiers & Profiles, install it in Keychain Access, then export it |
| `CSC_KEY_PASSWORD` | The password you chose when exporting the `.p12` | You set it at export |
| `APPLE_ID` | The Apple ID of the developer account | Your Apple Developer account |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for notarisation, not the account password | appleid.apple.com, Sign-In and Security, App-Specific Passwords |
| `APPLE_TEAM_ID` | The ten-character team identifier | developer.apple.com, Membership details |
| `WIN_CSC_LINK` | A Windows code-signing certificate with its private key as a `.pfx` file, base64-encoded (or a link or path) | A certificate authority that issues code-signing certificates. Recent rules require the key to live on hardware or a cloud signing service, so a plain `.pfx` may not be offered; check with the authority |
| `WIN_CSC_KEY_PASSWORD` | The password of that `.pfx` | You set it when exporting |

The workflow passes only the secrets that are set, and only to the system that uses them (the first five to macOS, the last two to Windows). The release workflow has an input `require_signed`, on by default: the macOS job fails with a clear message when `CSC_LINK` is empty and the Windows job when `WIN_CSC_LINK` is empty, before anything is built. Start it with `require_signed` off to build unsigned files on purpose; then a missing secret changes nothing, as in `desktop.yml`: with no certificate the build is unsigned, and with a certificate but no Apple credentials the macOS app is signed but not notarised. The macOS build turns on the hardened runtime with an entitlements file (`desktop/build/entitlements.mac.plist`) that grants only what Electron needs to run its JavaScript engine. Notarisation starts when the three `APPLE_*` values are present. Secrets stay on the runner and are not available to pull requests from forks.

The release workflow also checks the signatures on the runner after building (`codesign --verify --deep --strict` on macOS, `Get-AuthenticodeSignature` on Windows) and fails when a signed build does not verify. A build is "signed" for this check when the certificate secret is present.

Entitlements, one by one (`desktop/build/entitlements.mac.plist`): `allow-jit` lets Chromium's JavaScript engine generate machine code while running. `allow-unsigned-executable-memory` is kept because electron-builder's own default entitlements list it next to `allow-jit`; whether Electron 39 still runs without it could not be tested here, so it was not removed. Nothing else is granted: no library-validation exception (electron-builder's default file adds one; this one does not), no network or file entitlements, no sandbox (the app is not sandboxed).

### A known trade-off of signed builds

The app starts agents, the demo agent and the MCP launcher by running its own binary as Node, with `ELECTRON_RUN_AS_NODE=1`. Once a build is signed, any program running as the same user on the same machine can do the same: start the app's binary with that variable and a script of its choice, and that script then runs under the app's signature and identity. The signature proves who built the files, not what a local process asks them to do. The hardened runtime does not forbid this and the app cannot work without it, so this is accepted as a limit of the design, not fixed. It is no more access than that program already has as your user, but it does mean the signature is no proof that code running inside the app's binary is the app's own code.

When you add secrets, check the first signed build: on macOS `codesign --verify --deep --strict AgentSutra.app` and `spctl --assess --type execute AgentSutra.app`, on Windows the Digital Signatures tab of the installer's properties. Windows signing here covers the installer; SmartScreen reputation for a new certificate still takes time to build.

## What has never been run on a real system

Nothing in the install path has run on a real Mac or Windows machine, with a real certificate or a real signed build. The tests use fakes for `codesign`, `plutil`, `ditto` and PowerShell that check the arguments they get, so the program's logic is tested and the tools' real behaviour is not. In particular, never run for real:

- `codesign --verify --deep --strict -R=<requirement>` accepting a Developer ID app and refusing a self-signed or other-team one (the requirement text and the certificate extension numbers are written from Apple's documentation, not checked against a real certificate);
- `codesign -dv --verbose=4` printing a `TeamIdentifier=` line in the form the parser expects;
- `plutil -extract CFBundleShortVersionString raw -o -` on a real `Info.plist`. electron-builder writes the full version, prerelease included, into that field (read in `app-builder-lib` 26.18); if a newer version shortens a prerelease there, prerelease updates are refused, and nothing here would notice before it happens;
- `ditto` unpacking the release zip to exactly one `AgentSutra.app` and nothing else (a zip with another entry is refused);
- the app swap, the relaunch and the rollback;
- PowerShell's `Get-AuthenticodeSignature`, the public key hash, and `VersionInfo` of a real NSIS installer, and the installer itself running;
- notarisation, and the release workflow's signing steps.

Every check refuses when its answer is missing or not exactly what is expected, so a wrong guess in this list makes the update fail with a message and leaves you to download by hand; it should not make a bad update install. Treat the first signed release as the real test.

## Unsigned builds

Unless the secrets above have been added, the installers are not code signed and not notarized. There is no certificate behind them, so your system will warn you the first time you open one. That is expected for these builds; it does not mean they are damaged.

- macOS: Gatekeeper says the app "cannot be opened because the developer cannot be verified" (or that it is damaged, on recent versions, for a downloaded unsigned app). Open System Settings, Privacy & Security, scroll to the message about AgentSutra and choose Open Anyway. For a zip or dmg you trust, `xattr -dr com.apple.quarantine /Applications/AgentSutra.app` also works.
- Windows: SmartScreen shows "Windows protected your PC". Choose More info, then Run anyway.
- Linux: no warning. Make the AppImage executable (`chmod +x`) or install the `.deb` with `sudo apt install ./file.deb`. On Ubuntu 24.04 and newer you may need to allow unprivileged user namespaces for the AppImage, or run it with `--no-sandbox` (not recommended).

If you would rather not trust an unsigned installer, run from source as described above. You get the same app.

## Known limits

- Unsigned unless signing secrets are added. Only a signed macOS or Windows build installs updates, and only when you click; every other build only tells you that a newer version exists (see above). The signing, notarisation and install paths have not been run with real certificates.
- The agent command line tools are not bundled and must be installed separately.
- Tray behaviour differs by system. Some Linux desktops (GNOME without an extension) have no tray; the app still works, but "keep running in the tray" then leaves a window you can only bring back by starting AgentSutra again, which focuses the running instance.
- The Dock badge works on macOS and on Linux desktops that support it. Windows shows the count in the tray tooltip only.
- Notifications come from the operating system through the web Notification API. On macOS the first notification may need to be allowed in System Settings, Notifications.
- Only macOS and Linux read the login shell's PATH. On Windows the app uses the PATH Windows gives it.
