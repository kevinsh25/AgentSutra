# Packaging

Templates and a small script for the ways to install AgentSutra that are not "clone the repository": npm and `npx`, Homebrew and winget. Nothing here is published yet. The steps below are what the repository owner does once, and what is untested is listed at the end. How people install is described in `docs/install.md`.

| File | Used for |
| --- | --- |
| `homebrew/agentsutra.rb` | Formula template for a Homebrew tap. Installs the npm package with Homebrew's Node. |
| `winget/*.yaml` | Three winget manifests (version, installer, locale) for the Windows installer. |
| `update.mjs` | Fills in version and SHA-256 and prints what to submit where. |

## 1. Publish to npm (needed first)

Both Homebrew (the formula downloads the npm tarball) and `npx agentsutra` depend on this.

1. On npm, create an automation access token that may publish `agentsutra` (a granular token limited to that package is better). If the name `agentsutra` is taken, change `name` in `package.json`, and in the formula and this README, before the first publish.
2. In the GitHub repository, Settings, Secrets and variables, Actions: add the secret `NPM_TOKEN`.
3. Make sure `version` in `package.json` is the one to release (it must also equal `VERSION` in `core/util.mjs`).
4. Actions, **Publish to npm**, Run workflow from `main`. Leave **Dry run** ticked the first time: it runs the tests, packs and runs `npm publish --dry-run`. Then run it again with Dry run unticked and the same version. A version with a `-` (such as `2.0.0-alpha.1`) is published under the tag `next`, not `latest`, so `npx agentsutra` keeps working for stable releases only; use `npx agentsutra@next` for a prerelease.
5. Check: `npx agentsutra@<version> --version` on a clean machine, and the "Provenance" badge on the npm page.

## 2. Homebrew (your own tap)

Homebrew's main repository wants notable projects; a tap is yours today.

1. Create a repository named `homebrew-agentsutra` under the same GitHub account (the name must start with `homebrew-`). It needs a `Formula/` folder.
2. After the npm version is live, run:

   ```sh
   npm pack agentsutra@<version>                       # writes agentsutra-<version>.tgz
   node packaging/update.mjs --version <version> --tarball agentsutra-<version>.tgz
   ```

   If the hash of the tarball you packed may differ from what the registry serves, pass the registry address instead: `--tarball https://registry.npmjs.org/agentsutra/-/agentsutra-<version>.tgz`. The script downloads it over https and hashes it.
3. Copy `packaging/dist/<version>/homebrew/agentsutra.rb` to `Formula/agentsutra.rb` in the tap, commit and push.
4. On a Mac or Linux machine with Homebrew: `brew tap <account>/agentsutra && brew install agentsutra`, then `brew test agentsutra` and `brew audit --strict --new <account>/agentsutra/agentsutra`.

People then install with `brew install <account>/agentsutra/agentsutra`.

## 3. winget

winget installs the Windows desktop installer, so a release must exist first, and it should be a **signed** one (see `docs/desktop.md`). The community repository may reject installers that SmartScreen flags.

1. Run the desktop release workflow (**AgentSutra desktop release**) and publish the draft. It attaches `AgentSutra-<version>-win-x64.exe` and `SHA256SUMS`.
2. Download the installer and `SHA256SUMS` from the published release, then:

   ```sh
   node packaging/update.mjs --version <version> --installer AgentSutra-<version>-win-x64.exe --sums SHA256SUMS
   ```

   It stops if the installer does not match `SHA256SUMS`. Add `--tarball` in the same call to fill the Homebrew formula too.
3. On Windows, validate: `winget validate --manifest packaging\dist\<version>\winget\manifests\k\kevinsh25\AgentSutra\<version>`, and test an install with `winget install --manifest <that folder>` (needs `winget settings --enable LocalManifestFiles`).
4. Submit: fork `microsoft/winget-pkgs`, copy the `kevinsh25/AgentSutra/<version>` folder to `manifests/k/kevinsh25/AgentSutra/<version>/`, and open a pull request. `wingetcreate submit <folder>` does the same from the command line. Their bot validates the pull request; fix what it reports. Later versions are the same steps with the new version.

## What has not been tested

- The npm publish workflow and provenance: the registry and a token were not available. The package itself is tested (`test/package.test.mjs` packs it, unpacks it and starts it).
- The Homebrew formula: no Homebrew was available. It follows the standard pattern for npm packages without dependencies (`std_npm_args`), but `brew audit`, `brew install` and its `test do` block have not been run.
- The winget manifests: no Windows machine, so `winget validate` and a test install have not been run. The installer type (`nullsoft`) and the silent switch `/S` are the electron-builder NSIS defaults and have not been checked against a built installer. The installer is not signed until signing secrets exist.
- `update.mjs` is tested offline with local files and a fake download (`test/packaging.test.mjs`); a real download from the registry or GitHub was not run.
