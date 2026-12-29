# Phone and tablet

Remote access lets you answer approvals, read what an agent is doing and stop it from another device, for example from the sofa or on a train. It is off unless you start AgentSutra with `--remote`. Without that flag nothing described here exists: the app listens on `127.0.0.1`, accepts only local addresses, and every route on this page answers like an unknown route.

Anyone who gets in can have programs run on your computer by the agents. So three rules hold:

- A device is let in only by a code you create at the computer, in Settings.
- Every paired device is listed and can be removed, and removal takes effect at once.
- The connection is encrypted by software that already exists and is not ours. AgentSutra never serves plain HTTP to other machines.

## Get an encrypted connection

AgentSutra has no dependencies and cannot make a certificate. You bring the encryption in one of two ways, and `--remote` needs exactly one of them. With neither, it refuses to start and says so.

### A tunnel or proxy that serves HTTPS (`--public-host`)

A tool on this computer serves `https://NAME` with a real certificate and forwards to AgentSutra. AgentSutra keeps listening on `127.0.0.1` only, on two ports:

- **The computer's own port** (`--port`, 4517 by default), the one in the private link. It answers only to a local `Host`, and it is where the launch link and the administrator session work.
- **The tunnel's port** (`--tunnel-port`, by default the next port up, 4518). Point the tunnel or proxy at this one and nothing else. It answers only when `Host` is `NAME`, and whatever arrives there is treated as somebody else's device: the launch link and the administrator session are refused on it whatever `Host` the request claims.

The two ports exist because a tunnel connects from this computer. On a shared port, neither the connection nor the `Host` header could tell a visitor from you, and a proxy that rewrites `Host` to `localhost` would put every visitor on the administrator side. AgentSutra prints both addresses at startup. With `--public-host` the ports never move by themselves: if either one is taken, the app says which and stops, because a tunnel left pointing at a port something else now holds is worse than no start. With `--port 0` both ports are picked by the system, which is meant for tests, since a tunnel needs a port it can be given in advance.

With Tailscale Serve (the machine and the phone must be on the same tailnet, and HTTPS enabled for the tailnet in the admin console):

```
node agentsutra.mjs ui --port 4517 --remote --public-host mypc.tail1234.ts.net
tailscale serve --bg --https=443 http://127.0.0.1:4518
```

Use the machine's own name from `tailscale status`, and open `https://mypc.tail1234.ts.net/pair` on the phone. Use `tailscale serve`, not `tailscale funnel`: Funnel puts the app on the public internet. Cloudflare Tunnel and a reverse proxy work the same way if they pass the `Host` header through unchanged. A proxy that rewrites `Host` (nginx does by default; add `proxy_set_header Host $host;`) is refused on the tunnel's port with a message that says so, which is the safe failure.

Three things to keep to:

- Never point a tunnel or proxy at the computer's own port. As a second line of defence that port refuses requests carrying the headers proxies add (`Forwarded`, `X-Forwarded-For`, `-Host`, `-Proto`, `-Port` and `-Server`, `X-Original-Host`, `X-Real-IP`, `CF-Connecting-IP`, `CF-Ray`, `True-Client-IP`, `Tailscale-User-Login` and `Via`), but a proxy that adds none of them and rewrites `Host` would not be caught.
- Serve nothing else on the same name, on any port. Browsers send cookies to every port of a name, so another app on `NAME` would receive the device cookie and could replay it.
- Any program on this computer can reach both ports, as it always could reach the first.

An SSH tunnel is not an option for pairing. It does not terminate HTTPS and it carries `Host: localhost`. Forwarding the computer's own port over SSH is fine for you reaching your own computer with the launch link, and it does not need `--remote`.

### Your own certificate (`--tls-cert`, `--tls-key`)

```
node agentsutra.mjs ui --remote --tls-cert pc.pem --tls-key pc-key.pem --host 0.0.0.0
```

AgentSutra then serves HTTPS itself. The certificate must be one the phone trusts (from a private certificate authority you installed on the phone, `mkcert`, or a public one) and must name the address you will type on the phone. A request is accepted only if its `Host` is covered by the certificate's names (including wildcards and IP addresses) or is a loopback name. Without `--host` it listens on loopback only. `--host` must be `0.0.0.0`, `::` or a loopback address, so that the private link keeps working on this computer; limit who can connect with a firewall. The private link printed at startup is `https://localhost:PORT/?token=...`, and your browser will warn if the certificate does not cover `localhost`.

In this mode there is one port, and the computer's own side is told apart by the connection coming from this computer. So do not put a proxy on this computer in front of it: its connections would come from this computer too. If you want a proxy, use `--public-host` instead.

## Pair a device

1. Open the private link on the computer, then Settings, Devices, Pair a device.
2. On the phone, open the address the dialog shows, ending in `/pair`.
3. Type the code and a name for the device.

The code has eight characters from an alphabet without look-alikes, is valid for five minutes and works once. Each wrong guess counts against every live code (the app cannot know which one was aimed at) and a code is destroyed after five, one address that guesses wrong five times is refused for fifteen minutes, and everyone together gets twenty attempts a minute. Up to five codes can be live at once, for example from two open dialogs; the oldest gives way. The phone then holds a random 256 bit token in a cookie that is `HttpOnly`, `Secure` and `SameSite=Strict`. The server keeps only its SHA-256 hash in `devices.json` in the data folder. Nothing at all is kept for a pairing code, so a restart ends all codes and keeps all devices.

A device stays signed in for 30 days after it was last used and the clock restarts on use. Devices, with the last address they connected from, and a log of pairing, removal and failed attempts are shown under Settings, Devices. Behind a tunnel the address comes from the `X-Forwarded-For` header. A tunnel that does not set that header itself lets the visitor choose it, so the per-address limit can then be dodged; the per-code and overall limits cannot. The address is shown for your information and nothing else depends on it. With your own certificate the address is the connection's and cannot be chosen.

## What a paired device can and cannot do

The server decides this by route, and any route not on the list is refused. A new route in a future version is closed to devices until someone opens it on purpose.

| A device can | A device cannot |
| --- | --- |
| list sessions and read their transcripts and diffs | create sessions or start agents |
| answer approvals, one at a time | answer "Always allow", which can change an agent's mode or save rules in the project. From a device it counts as a plain allow. When an agent offers no one-time permission at all, a device can only decline |
| | change the permission mode, model, title or archive state of a session |
| send a message to a session and stop it | delete sessions, clean up worktrees, merge, commit or hand off |
| receive live events about sessions | add, edit or remove projects, or browse the computer's folders |
| see pictures and files attached in a conversation | attach files, search, export, comment on a diff, publish a branch or read pull request status |
| | change settings, model connections or keys, MCP servers, automations or project checks |
| | pair, list or remove devices |
| turn its own notifications on or off | turn another device's notifications on or off |

A device is told less about the computer. For each agent it gets the name, kind, models and whether it is available, never the command, its arguments or where the program is. The name of a custom agent is the name you gave it, or the program's file name if you gave none. For each project it gets the name, never the folder or the check command. For each session it gets the branch of its worktree, not the worktree's full path or the project's folder. It gets no home or data folder, no settings and no automations. The event stream follows the same rules, and an event of a kind not on its list is not sent to devices at all. Transcripts and diffs are shown as they are, so file paths that appear in an agent's work, including the session's working folder, are visible to a device. The page hides the controls a device cannot use. That is a convenience, and the server is the control. A device also never accepts the launch token: the only way in from a device is a pairing code.

## Notifications while the page is closed

A paired device hears nothing while its page is closed, unless it turned on notifications. They are off by default, per device, and the computer's own browser keeps its existing notifications. Nothing is ever sent to a push service unless a device subscribed.

To turn them on, open the paired page on the phone and use Notifications, Turn on notifications. The browser asks for permission, makes a subscription with its own push service (Google, Mozilla, Apple or Microsoft, depending on the browser) and the page gives AgentSutra the address of that subscription. It is stored with that device in `devices.json`. It is never shown, not even on the Devices page, which only says which devices have notifications on and has a Turn off notifications button for each. A device can turn its own off from its page. Removing a device, or turning notifications off, deletes the address.

What is sent, and what is not:

- When a session needs a person (an approval, a question or a plan is waiting, setup did not finish, a team worker needs one) or a turn ends, AgentSutra sends each subscribed device a push **with no content at all**: an empty request, signed with a VAPID key, with a time to live, an urgency and a topic so that a burst of pushes collapses into one. No session name, project, folder or text leaves the computer. A turn end is pushed only for a session you started yourself: a team's worker or a session an automation started speaks up only when it needs you.
- What the push service does learn: that something happened and when; this computer's IP address; that the sender is AgentSutra (the signed token names the project's web address); and, because every device of yours uses the same key, that those devices on the same service belong to one sender. It does not learn what happened.
- The service worker (`web/sw.js`) shows the fixed line "A session needs you" and opens the paired page when it is tapped. It shows a notification for every push, because Safari ends the subscription of a site whose pushes show nothing. When a page of the app is open and in front, the notification is silent and replaces the previous one.
- The signing key pair is made the first time a device actually turns notifications on (opening the page makes nothing) and is kept in `push-vapid.json` in the data folder, readable only by you. Only the public half is given to the browser. The private half is not in `state.json`, in exports or in logs. Each subscription is stored with a short id of the key it was made under. If the key file is lost, a new key is made at the next turn-on and subscriptions made under the old one are dropped, so those devices must turn notifications on again. If the file exists but cannot be read, AgentSutra does not replace it: nothing is sent, Settings, Devices says so, and fixing or removing the file is up to you.
- If a push service answers 401 or 403 (it does not accept this device's subscription), the device is marked and both the Devices page and the phone's page say "Turn notifications on again" instead of "On".
- Only devices that are still signed in are sent to. A device that expired is removed, with its address, within a few seconds, not only when it next shows its cookie.

The address comes from the device, so it is not trusted. AgentSutra accepts only `https` addresses on `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com` and `*.notify.windows.com`, with no credentials and no port, and refuses everything else when it is submitted and again before each push. It never follows a redirect, gives up on a slow service after five seconds, and sends one device at most 30 pushes an hour that say a session needs you and, separately, at most 10 an hour for a turn that ended, so frequent turn ends cannot use up the budget for approvals. Past a cap, pushes are skipped and the Devices page's activity list says so. A push service that answers 404 or 410 has dropped the subscription, and AgentSutra deletes it. A device can manage only its own subscription (`GET`, `POST`, `PUT` and `DELETE` on `push`, the only routes added to the device list); only the computer can turn off another device's.

Notes by browser:

- **iPhone and iPad:** Safari delivers web push only to a page that was added to the Home Screen (Share, Add to Home Screen) and opened from there. Notifications cannot be turned on from an ordinary Safari tab, and the page says so.
- **Android (Chrome, Firefox) and desktop browsers:** work from a normal tab. Private windows do not support push in Chrome.
- The page must be served over HTTPS, as it already must be for pairing.

This has not been tried against a real push service or a real phone. See below.

## Remove a device

Settings, Devices, Remove, or Remove all. The device is signed out on the next request and its open event stream is closed immediately. The stream is also checked every five seconds, so a device that expires stops receiving within that time. To lock everything at once, stop AgentSutra, or remove `--remote` and restart: devices stay on disk and are ignored until remote access is turned on again.

## What protects you, and what does not

Protects:

- Pairing needs a code made at the computer. Guessing is bounded to a few tries per code however many addresses are used.
- Device tokens are random, stored hashed, `Secure`, `HttpOnly` and `SameSite=Strict`, and are accepted only on the configured name with the configured origin. Changes also need a matching `Origin` header.
- The launch link and the administrator session are accepted only on the computer's own port (with a tunnel) or from a connection made on this computer (with your own certificate), and only with a local `Host`. A device cannot become the administrator. This holds as long as no tunnel or proxy is pointed at the computer's own port.
- The route list above is enforced on the server.
- The connection is encrypted by your tunnel or your certificate. Responses to the public name carry `Strict-Transport-Security`. Responses to `localhost` do not, so that other programs on this computer that use plain `http://localhost` keep working.

Does not protect:

- A stolen unlocked phone, or one whose owner lets someone else hold it. Whoever has the browser has the device. Remove it from the computer as soon as you know.
- A compromised tunnel or proxy account. Tailscale, Cloudflare or your proxy can see the traffic they terminate. Anyone who controls them can read transcripts and, by replaying a stolen device cookie, answer approvals. Turn on two-factor authentication there and prefer a private network over a public name.
- Someone who can read this computer's files as you. They can read `devices.json` (only hashes), but also the launch token from the process, your transcripts and your keys. This is the same position as before remote access existed.
- A device can still hurt you within its rights. It can approve any request the agent makes, including a command, and it can message an agent in a session whose permission mode is Full access. Keep Ask first for work you answer from a phone, and read what you approve. One approval is wider than a single action: when Codex asks for extra permissions, allowing covers the rest of that turn, from a device as from the computer.
- Locking you out of pairing is possible. Anyone who can reach the pairing address can keep destroying live codes with wrong guesses and use up the overall attempt limit, for as long as they keep at it. They cannot get in that way, and paired devices keep working. On a private network such as a tailnet only its members can reach the address.
- Unlike a password, a pairing code is not tied to a person. Do not read it out in a place where others can see the phone or the computer.

## What we could not test

- A real tunnel (Tailscale, Cloudflare, nginx). Tests send requests straight to the tunnel's port with the `Host` a tunnel would send. The pairing flow was checked in a browser through a small local program that terminates TLS and forwards to the app, keeping `Host`; that check was made before the tunnel got a port of its own and has not been repeated. Behaviour with a real proxy that changes `Host`, adds `X-Forwarded-For` differently or buffers server-sent events is untested.
- A real phone. The page was checked in desktop Chromium at 390 pixels with touch emulation, not in iOS Safari or Android Chrome, and not installed as a home-screen app. The manifest and icons are served to unpaired visitors so installation can work, but installing was not tried.
- `--tls-cert` with a certificate from a public authority or `mkcert`, and with `--host 0.0.0.0` on a real network. The tests use a throwaway certificate and loopback and are skipped when `openssl` is not available.
- Safari's handling of the `Secure` cookie on a loopback `http` address: the administrator cookie is deliberately not `Secure` there.
- Web Push against a real push service (Google, Mozilla, Apple or Microsoft), and on a real phone, including the Home Screen requirement on iOS. Tests use a local stand-in service that accepts one extra address only when `NODE_ENV` is `test`. The paired page was driven in Chromium over HTTPS as far as it goes: the notifications control appears, the browser's permission is requested and the service worker registers; creating the subscription itself failed there because the test browser has no push service, so the whole path from subscription to a notification on screen is untested. The accepted list of push service names and the wording of the VAPID token (`sub` names the project's web address) follow the published specifications and were not checked against the services.
- Some Chrome builds may use push hosts outside the accepted list. Turning notifications on then fails with the message the page shows ("…could not be reached" or "not the address of a push service this app can send to"), and nothing is stored. Tell us the host if that happens.
- Several devices answering the same approval at once beyond what the existing "already answered" check does.
- No QR code. A correct one needs an encoder module that is not written yet; typing eight characters was judged better than a poorly tested one.
