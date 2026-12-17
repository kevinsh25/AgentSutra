# Preview

When a session has an [action](actions.md) that keeps running (a dev server), a **Preview** button appears in the session's header, next to **Files** and **Terminal**. It opens a panel that shows that server in a frame, so you can look at what the agent built without leaving the app. The button and the panel exist only while such an action runs for the session. When you press **Stop**, or the program ends, they go.

## What the panel has

- An **address bar** for a path on that server, such as `/about`. Press **Go**. You can also paste the full address of the same server. Anything else is refused and the frame stays where it was: another host or port, `//host/path`, `javascript:`, `data:`, a backslash, a space or a control character. To see another address, use **Open in browser**.
- **Phone** (390 pixels), **Tablet** (768) and **Full** (the whole panel).
- **Reload**, which loads the page again.
- **Open in browser**, which opens the current path in a new tab.

The panel needs the port to be reachable from this computer. In a [sandboxed](sandbox.md) project the port is published only when the sandbox's network setting is **On**. With it **Off**, the panel says so and shows no frame; turn the network on and start the action again. The panel is for this computer only. A paired device has no Preview button, because the port is on this computer's loopback address and not reachable from the device. In the desktop app the same rules hold.

## The page in the frame is not trusted

The program behind the port is written by an agent, or at least by your project. Its pages run scripts. The panel is built so that such a page cannot reach the app, and so that the app's cookie is not sent to it. What is guaranteed, and what is not, is listed here.

**The problem.** The app signs you in with a cookie holding the private launch token. A cookie belongs to a host name, not to a port, so any server on the same name receives it. A preview or link at `http://127.0.0.1:<port>` would hand the cookie to the program, which could use it to call the app as you. The earlier **Open** link of the actions strip did exactly that.

**The name.** The server is shown at `http://preview.localhost:<port>`. Browsers resolve `*.localhost` to this computer, and a host-only cookie of `127.0.0.1` or `localhost` is not sent to a subdomain, whichever AgentSutra set it: another running instance, an earlier run, or remote mode's `https://localhost`. The app never answers under the preview name (its Host check refuses it). The preview is offered only when the app is open at `http://127.0.0.1` or `http://[::1]`. Under `localhost` (also remote mode's address, which is `https://localhost`) or any other name there is no frame and no link, and the panel says why, because a cookie of another instance could sit on that name. The rule is `serverOrigin` in `web/preview-host.mjs`, used by the strip's link, the panel and Open in browser.

**One loopback name per run.** A run serves its pages and accepts its cookie under exactly one loopback name, the one it prints (`127.0.0.1` by default). A page asked for under another loopback name is redirected to the printed name, keeping `?token=` for a first open, and sets no cookie; an API request under it is refused with a message naming the right address. Webhooks do not use the cookie and are not affected. In remote mode the rule is not applied and the owner's address is `https://localhost` (see above). The desktop app opens `http://127.0.0.1:<port>`, so the rules above hold there; `--host` with another loopback name makes that name the printed one, and the preview is then not offered unless it is `127.0.0.1` or `::1`.

**Links in text.** A link made from text that an agent, a file or a stranger wrote is checked in one place, `linkTarget` in `web/preview-host.mjs`, which the Markdown renderer uses for conversation messages, plans and rendered files. A link to this computer, in any spelling the browser reads as such (`127.0.0.1`, `127.1`, `[::1]`, `localhost`, upper case, a trailing dot, decimal or hex forms, `0.0.0.0`, IPv4-mapped), on any port, is rewritten to the preview name; an `https` link to this computer, a link to the app's own port, and any link while the app is not on `127.0.0.1` or `[::1]` are shown as text. Other places that make a link (pull request and check addresses) accept only `https://github.com` or the project's own forge host. **Not covered:** links a program prints in the Terminal panel (the terminal is your own shell, and a link there is yours to judge), and an address you type or paste into the browser yourself.

Three more layers, each tested:

- The frame has `sandbox="allow-scripts allow-forms allow-same-origin"`. There is no `allow-top-navigation`, no `allow-popups`, no `allow-modals` and no `allow-downloads`. `allow-same-origin` lets the page use its own storage and server as a normal site would; it is safe only because that origin is never the app's.
- The app's pages say `frame-src` and `connect-src` for `http://preview.localhost:*` and nothing else of that kind (the second lets the panel check that the port answers), so a page in the frame that navigates itself to another site is stopped by the browser.
- The app's pages cannot be framed: every page, script, JSON answer, redirect, event stream and picture it sends carries `X-Frame-Options: DENY`, and pages and pictures also `frame-ancestors 'none'`. The 401 page used to lack both, and so did the webhook, remote-mode and team answers.

**What is not guaranteed.** The browser keeps what a page stores under a port (cookies of the preview name, local storage, service workers), and a later session that gets the same port sees it; the app avoids handing a project a port another of its sessions had lately when a free one exists, which lowers the chance and does not remove it. Safari may not open `*.localhost` names. A person who types the program's `127.0.0.1:<port>` address into a browser that holds the app's cookie sends it there; the app cannot prevent that. Nothing here protects the app from a program that reads files you can read.

Nothing sets, changes or pre-fills a command from the preview. It adds no route.

The desktop app only grants notifications and clipboard writes to the app's own page in the window's main frame (`details.isMainFrame` and `details.requestingUrl` are checked), not to a frame inside it. That change was written from Electron's documentation and has not been run here.

Tests (`test/preview.test.mjs`) start a real Chromium, hold the app's cookie under `localhost` as well, and read what the program received: no cookie on the page, on later `fetch` calls or on Open in browser; the frame's own requests to the app carry no cookie and get 401. They click links in every spelling in a rendered Markdown file and in an agent's message. They check that the app cannot be framed by the page. CI runs this file in the `browser` job with `AGENTSUTRA_REQUIRE_BROWSER=1`, where a missing browser fails; elsewhere, without Playwright, these tests are skipped.

## What it does not do

- **Picking an element in the preview and sending it to the agent is not offered.** It would need the app to sit in front of the page as a proxy on the page's own origin, so that the app's script could look inside the frame. That is the opposite of the rule above, so it is out of scope.
- The address bar cannot follow links you click inside the page. A page can link to another path of the server and the frame follows it, but the bar keeps what you typed. A link to another site is stopped by the frame policy.
- It checks that something answers on the port when the panel opens or reloads, and if not it says so and names the address. A program that listens only on `[::1]` may not be reached under `preview.localhost` in every browser; make it listen on `127.0.0.1` or on all addresses.
- Untested on Windows and macOS.

## Files: Markdown and pictures

The [Files](terminal.md) panel shows a Markdown file (`.md`, `.markdown`) rendered, with a **Rendered** and a **Source** button to switch. It uses the renderer of the conversation (`web/markdown.mjs`). It builds elements directly, never HTML, and has no element that loads anything: no `<img>`, no frame, no script, no style, and no `fetch`. `![alt](url)` and `<img src="...">` in a file are shown as text, a bare address becomes a link, and a link is an anchor that opens in a new tab with `rel="noopener noreferrer"` only when you click it and only for `http` and `https`. The text of a link can differ from its address, as in any Markdown, so look at the address before you click a link in a file you did not write. A test puts image tags and scripts in a Markdown file and checks that nothing is requested and nothing runs.

The renderer limits what a hostile text can do: quotes and lists nest at most 20 levels (the rest is text), text over 4,000 characters in one piece is not searched for emphasis or links, and if drawing fails for any reason the text is shown as it is. A file over 200,000 characters, or one cut at 512 KB, is shown as source with a note. SVG and HTML are shown as text, never drawn or run.

PNG, JPEG, GIF and WebP pictures, and BMP and ICO, are shown as pictures from a route that checks the first bytes and sends them with their exact content type, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`. Every guard of the file route stays: inside the folder, no links out, 10 MB for a picture, and a read from one open descriptor. PDF is not shown.

## Dropping files on the message box

Dragging a file onto the message box attaches it, with the same limits as the paperclip button (up to 5 files, text up to 256 KB, pictures up to 3.75 MB, no empty files). It works for the built-in agent only; for another agent the app says that attachments are not supported for it yet. This was already so; a test now covers it.
