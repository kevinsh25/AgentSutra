# Preview

When a session has an [action](actions.md) that keeps running (a dev server), a **Preview** button appears in the session's header, next to **Files** and **Terminal**. It opens a panel that shows that server in a frame, so you can look at what the agent built without leaving the app. The button and the panel exist only while such an action runs for the session. When you press **Stop**, or the program ends, they go.

## What the panel has

- An **address bar** for a path on that server, such as `/about`. Press **Go**. You can also paste the full address of the same server. Anything else is refused and the frame stays where it was: another host or port, `//host/path`, `javascript:`, `data:`, a backslash, a space or a control character. To see another address, use **Open in browser**.
- **Phone** (390 pixels), **Tablet** (768) and **Full** (the whole panel).
- **Reload**, which loads the page again.
- **Open in browser**, which opens the current path in a new tab.

The panel needs the port to be reachable from this computer. In a [sandboxed](sandbox.md) project the port is published only when the sandbox's network setting is **On**. With it **Off**, the panel says so and shows no frame; turn the network on and start the action again. The panel is for this computer only. A paired device has no Preview button, because the port is on this computer's loopback address and not reachable from the device. In the desktop app the same rules hold.

## The page in the frame is not trusted

The program behind the port is written by an agent, or at least by your project. Its pages run scripts. The panel is built so that such a page cannot reach the app.

**The problem.** The app signs you in with a cookie holding the private launch token. A cookie belongs to a host name, not to a port. If the preview were at `http://127.0.0.1:5173` while the app is at `http://127.0.0.1:4517`, the browser would send the app's cookie to the dev server on every request, and a server written by an agent could use it to call the app as you. The **Open** link that the actions strip showed used to be `http://127.0.0.1:<port>` and had exactly this problem when the app was open at the same name.

**The fix.** The server is never shown under the name the app itself is on. The app at `127.0.0.1` shows the server at `http://localhost:<port>`, and the app at `localhost` shows it at `http://127.0.0.1:<port>`. Both are this computer's loopback address, but the browser treats them as different sites: it keeps cookies, storage and requests apart, and the app's cookie (which is `SameSite=Strict` and has no `Domain`) is not sent to the other name. The **Open** link in the strip and **Open in browser** in the panel use the same rule. If the app was opened under any other name (a public host, a network address), there is no link and no frame, and the panel says to open the app at `http://127.0.0.1` or `http://localhost`. The rule is one function, `serverOrigin` in `web/preview-host.mjs`.

Three more layers, each tested:

- The frame has `sandbox="allow-scripts allow-forms allow-same-origin"`. There is no `allow-top-navigation`, so the page cannot replace the app; no `allow-popups`, so a window it opens would not inherit the restrictions; no `allow-modals` and no `allow-downloads`. `allow-same-origin` lets the page use its own storage and its own server as a normal site would; it is safe only because that origin is never the app's, which is what the host name rule guarantees. The frame also has `referrerpolicy="no-referrer"` and no permissions policy features.
- The app's own pages say `frame-src http://localhost:*` (or `http://127.0.0.1:*` when opened as `localhost`) and nothing else, so a page in the frame that navigates itself to another site is stopped by the browser.
- The app's pages cannot be framed: every page, script, JSON answer and picture it sends carries `X-Frame-Options: DENY`, and pages and pictures also `frame-ancestors 'none'`. The page shown to a visitor without the private link used to lack both; it has them now.

Nothing sets, changes or pre-fills a command from the preview. It runs no program and adds no route: the frame loads from the port, and the app's API is not involved. A paired device is refused every action route as before.

Tests start a real Chromium and check that the app's cookie reaches the server under the app's own name (so the test can fail) and does not under the other name, that the frame's page cannot read the app, fetch from it, open a popup or navigate the app, and that the app cannot be framed by it.

## What it does not do

- **Picking an element in the preview and sending it to the agent is not offered.** It would need the app to sit in front of the page as a proxy on the page's own origin, so that the app's script could look inside the frame. That is the opposite of the rule above, so it is out of scope.
- The address bar cannot follow links you click inside the page. A page can link to another path of the server and the frame follows it, but the bar keeps what you typed. A link to another site is stopped by the frame policy.
- It does not check that the program listens on the port it was given; if not, the frame shows the browser's error page. See [actions](actions.md).
- Untested on Windows, and `localhost` and `127.0.0.1` are both assumed to reach this computer's IPv4 loopback, which is where a dev server started with `127.0.0.1` listens. A server that listens only on IPv6 (`::1`) may not answer as `localhost` in every browser.

## Files: Markdown and pictures

The [Files](terminal.md) panel shows a Markdown file (`.md`, `.markdown`) rendered, with a **Rendered** and a **Source** button to switch. It uses the renderer of the conversation (`web/markdown.mjs`). It builds elements directly, never HTML, and has no element that loads anything: no `<img>`, no frame, no script, no style, and no `fetch`. `![alt](url)` and `<img src="...">` in a file are shown as text, a bare address becomes a link, and a link is an anchor that opens in a new tab with `rel="noopener noreferrer"` only when you click it and only for `http` and `https`. The text of a link can differ from its address, as in any Markdown, so look at the address before you click a link in a file you did not write. A test puts image tags and scripts in a Markdown file and checks that nothing is requested and nothing runs.

A file over 200,000 characters, or a long file that was cut at 512 KB, is shown as source with a note. SVG and HTML are shown as text, never drawn or run.

PNG, JPEG, GIF and WebP pictures, and BMP and ICO, are shown as pictures from a route that checks the first bytes and sends them with their exact content type, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`. Every guard of the file route stays: inside the folder, no links out, 10 MB for a picture, and a read from one open descriptor. PDF is not shown.

## Dropping files on the message box

Dragging a file onto the message box attaches it, with the same limits as the paperclip button (up to 5 files, text up to 256 KB, pictures up to 3.75 MB, no empty files). It works for the built-in agent only; for another agent the app says that attachments are not supported for it yet. This was already so; a test now covers it.
