# Third-party notices

AgentSutra has no package dependencies. The web interface bundles one file, `web/vendor/preact-htm.mjs`, so the app runs without a build step or a network connection. That file is the standalone build published with htm 3.1.1 and contains two libraries.

| Library | Version | Licence | Copyright |
| --- | --- | --- | --- |
| [Preact](https://github.com/preactjs/preact) | 10.x, as bundled in htm 3.1.1 | MIT, see [web/vendor/LICENSE-preact](web/vendor/LICENSE-preact) | Jason Miller |
| [htm](https://github.com/developit/htm) | 3.1.1 | Apache 2.0, see [web/vendor/LICENSE-htm](web/vendor/LICENSE-htm) | Google Inc. |

The file is unmodified. To update it, replace it with `preact/standalone.module.js` from a newer htm release and run the tests.

The desktop app in `desktop/` is the exception to "no dependencies". It is built with [Electron](https://github.com/electron/electron) (MIT) and packaged with [electron-builder](https://github.com/electron-userland/electron-builder) (MIT), installed from npm when you build it and pinned in `desktop/package-lock.json`. A built installer contains Electron, which includes Chromium and Node.js; their licence texts ship inside the installer as `LICENSE.electron.txt` and `LICENSES.chromium.html`. Nothing from Electron is committed to this repository.

The agents AgentSutra can drive, such as Claude Code, Codex and Gemini CLI, are separate programs under their own terms. AgentSutra starts the copies you installed and does not include or redistribute them. Product names are used only to say what the app works with.
