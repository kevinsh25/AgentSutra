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
- Help, Check for updates opens the releases page. There is no automatic update.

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

`.github/workflows/desktop.yml` builds all three systems on `workflow_dispatch` and on tags that start with `v`, runs the smoke test on Linux, and keeps the installers as workflow artifacts. It does not publish a release and needs no secrets.

### Smoke test

```sh
cd desktop
npm run smoke                 # on Linux without a display: xvfb-run -a npm run smoke
SMOKE_PACKAGED=dist/linux-unpacked/agentsutra npm run smoke   # test a built app instead
```

It starts the app with Playwright's Electron support, a throwaway data folder and the demo agent, waits for the interface, runs a demo session to the end, checks that an MCP server started with `node` answers a probe, checks the menu, blocked navigation, the close prompt, clipboard writes, that a second launch keeps the same origin and saved settings, and (in `signal-smoke.mjs`) that SIGTERM, SIGINT and File > Quit end the app and a later launch starts normally, and fails on any console error. Playwright must be installed (`npm install --global playwright`; the browsers are not needed). Set `SMOKE_SCREENSHOT=file.png` to keep a picture of the window.

## The builds are not signed

The installers are not code signed and not notarized. There is no certificate behind them, so your system will warn you the first time you open one. That is expected for these builds; it does not mean they are damaged.

- macOS: Gatekeeper says the app "cannot be opened because the developer cannot be verified" (or that it is damaged, on recent versions, for a downloaded unsigned app). Open System Settings, Privacy & Security, scroll to the message about AgentSutra and choose Open Anyway. For a zip or dmg you trust, `xattr -dr com.apple.quarantine /Applications/AgentSutra.app` also works.
- Windows: SmartScreen shows "Windows protected your PC". Choose More info, then Run anyway.
- Linux: no warning. Make the AppImage executable (`chmod +x`) or install the `.deb` with `sudo apt install ./file.deb`. On Ubuntu 24.04 and newer you may need to allow unprivileged user namespaces for the AppImage, or run it with `--no-sandbox` (not recommended).

If you would rather not trust an unsigned installer, run from source as described above. You get the same app.

## Known limits

- Unsigned, no auto-update (see above).
- The agent command line tools are not bundled and must be installed separately.
- Tray behaviour differs by system. Some Linux desktops (GNOME without an extension) have no tray; the app still works, but "keep running in the tray" then leaves a window you can only bring back by starting AgentSutra again, which focuses the running instance.
- The Dock badge works on macOS and on Linux desktops that support it. Windows shows the count in the tray tooltip only.
- Notifications come from the operating system through the web Notification API. On macOS the first notification may need to be allowed in System Settings, Notifications.
- Only macOS and Linux read the login shell's PATH. On Windows the app uses the PATH Windows gives it.
