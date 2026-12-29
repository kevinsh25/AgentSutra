# Third-party notices

AgentSutra has no package dependencies. The web interface bundles `web/vendor/preact-htm.mjs` and the terminal emulator described below, so the app runs without a build step or a network connection. `preact-htm.mjs` is the standalone build published with htm 3.1.1 and contains two libraries.

| Library | Version | Licence | Copyright |
| --- | --- | --- | --- |
| [Preact](https://github.com/preactjs/preact) | 10.x, as bundled in htm 3.1.1 | MIT, see [web/vendor/LICENSE-preact](web/vendor/LICENSE-preact) | Jason Miller |
| [htm](https://github.com/developit/htm) | 3.1.1 | Apache 2.0, see [web/vendor/LICENSE-htm](web/vendor/LICENSE-htm) | Google Inc. |
| [xterm.js](https://github.com/xtermjs/xterm.js) (`@xterm/xterm`) | 6.0.0 | MIT, see [web/vendor/LICENSE-xterm](web/vendor/LICENSE-xterm) | The xterm.js authors, SourceLair Private Company, Christopher Jeffrey |
| [xterm.js fit addon](https://github.com/xtermjs/xterm.js) (`@xterm/addon-fit`) | 0.11.0 | MIT, see [web/vendor/LICENSE-xterm-addon-fit](web/vendor/LICENSE-xterm-addon-fit) | The xterm.js authors |

`preact-htm.mjs` is unmodified. To update it, replace it with `preact/standalone.module.js` from a newer htm release and run the tests.

The terminal panel uses xterm.js: `web/vendor/xterm.mjs` and `web/vendor/xterm.css` are `lib/xterm.mjs` and `css/xterm.css` from the published `@xterm/xterm` 6.0.0 package, and `web/vendor/xterm-addon-fit.mjs` is `lib/addon-fit.mjs` from `@xterm/addon-fit` 0.11.0. The only change is that the last line of each `.mjs` file, a comment pointing at a source map that is not shipped here, is removed. To update them, run `npm pack @xterm/xterm @xterm/addon-fit` in an empty folder, copy those files over, and run `test/files-terminal.test.mjs` and look at the terminal panel in a browser: the fit addon reaches into xterm's internals, so the two versions must be updated together.

The desktop app in `desktop/` is the exception to "no dependencies". It is built with [Electron](https://github.com/electron/electron) (MIT) and packaged with [electron-builder](https://github.com/electron-userland/electron-builder) (MIT), installed from npm when you build it and pinned in `desktop/package-lock.json`. A built installer contains Electron, which includes Chromium and Node.js; their licence texts ship inside the installer as `LICENSE.electron.txt` and `LICENSES.chromium.html`. Nothing from Electron is committed to this repository.

The agents AgentSutra can drive, such as Claude Code, Codex and Gemini CLI, are separate programs under their own terms. AgentSutra starts the copies you installed and does not include or redistribute them. Product names are used only to say what the app works with.
