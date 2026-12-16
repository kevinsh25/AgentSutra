# Phone and tablet

Remote access lets you answer approvals, read what an agent is doing and stop it from another device, for example from the sofa or on a train. It is off unless you start AgentSutra with `--remote`. Without that flag nothing described here exists: the app listens on `127.0.0.1`, accepts only local addresses, and every route on this page answers like an unknown route.

Anyone who gets in can have programs run on your computer by the agents. So three rules hold:

- A device is let in only by a code you create at the computer, in Settings.
- Every paired device is listed and can be removed, and removal takes effect at once.
- The connection is encrypted by software that already exists and is not ours. AgentSutra never serves plain HTTP to other machines.

## Get an encrypted connection

AgentSutra has no dependencies and cannot make a certificate. You bring the encryption in one of two ways, and `--remote` needs exactly one of them. With neither, it refuses to start and says so.

### A tunnel or proxy that serves HTTPS (`--public-host`)

A tool on this computer serves `https://NAME` with a real certificate and forwards to AgentSutra on the loopback port. AgentSutra keeps listening on `127.0.0.1` only. It additionally accepts requests whose `Host` is `NAME` and whose `Origin` is `https://NAME`.

With Tailscale Serve (the machine and the phone must be on the same tailnet, and HTTPS enabled for the tailnet in the admin console):

```
node agentsutra.mjs ui --port 4517 --remote --public-host mypc.tail1234.ts.net
tailscale serve --bg --https=443 http://127.0.0.1:4517
```

Use the machine's own name from `tailscale status`, and open `https://mypc.tail1234.ts.net/pair` on the phone. Use `tailscale serve`, not `tailscale funnel`: Funnel puts the app on the public internet. Cloudflare Tunnel and a reverse proxy work the same way if they pass the `Host` header through unchanged. A proxy that rewrites `Host` to `localhost` makes the phone look like the computer, and AgentSutra then refuses the phone, which is the safe failure.

An SSH tunnel is not an option for pairing. It does not terminate HTTPS and it carries `Host: localhost`, so it reaches the administrator side with the launch link. That is fine for you reaching your own computer over SSH, and it does not need `--remote`.

### Your own certificate (`--tls-cert`, `--tls-key`)

```
node agentsutra.mjs ui --remote --tls-cert pc.pem --tls-key pc-key.pem --host 0.0.0.0
```

AgentSutra then serves HTTPS itself. The certificate must be one the phone trusts (from a private certificate authority you installed on the phone, `mkcert`, or a public one) and must name the address you will type on the phone. A request is accepted only if its `Host` is covered by the certificate's names (including wildcards and IP addresses) or is a loopback name. Without `--host` it listens on loopback only. `--host` must be `0.0.0.0`, `::` or a loopback address, so that the private link keeps working on this computer; limit who can connect with a firewall. The private link printed at startup is `https://localhost:PORT/?token=...`, and your browser will warn if the certificate does not cover `localhost`.

## Pair a device

1. Open the private link on the computer, then Settings, Devices, Pair a device.
2. On the phone, open the address the dialog shows, ending in `/pair`.
3. Type the code and a name for the device.

The code has eight characters from an alphabet without look-alikes, is valid for five minutes and works once. Each wrong guess counts against every live code (the app cannot know which one was aimed at) and a code is destroyed after five, one address that guesses wrong five times is refused for fifteen minutes, and everyone together gets twenty attempts a minute. Up to five codes can be live at once, for example from two open dialogs; the oldest gives way. The phone then holds a random 256 bit token in a cookie that is `HttpOnly`, `Secure` and `SameSite=Strict`. The server keeps only its SHA-256 hash in `devices.json` in the data folder. Nothing at all is kept for a pairing code, so a restart ends all codes and keeps all devices.

A device stays signed in for 30 days after it was last used and the clock restarts on use. Devices, with the last address they connected from, and a log of pairing, removal and failed attempts are shown under Settings, Devices. Behind a tunnel the address comes from the proxy's `X-Forwarded-For` header. It is shown for your information and is not used to decide anything that matters.

## What a paired device can and cannot do

The server decides this by route, and any route not on the list is refused. A new route in a future version is closed to devices until someone opens it on purpose.

| A device can | A device cannot |
| --- | --- |
| list sessions and read their transcripts and diffs | create sessions or start agents |
| answer approvals, including "Always allow" | change the permission mode, model, title or archive state of a session |
| send a message to a session and stop it | delete sessions, clean up worktrees, merge, commit or hand off |
| receive live events | add, edit or remove projects, or browse the computer's folders |
| | change settings, model connections or keys, MCP servers, automations or project checks |
| | pair, list or remove devices |

A device is told less about the computer: the state it gets has no home or data folder and no agent commands or connection details. The page hides the controls a device cannot use. That is a convenience, and the server is the control. A device also never accepts the launch token: the only way in from a device is a pairing code.

## Remove a device

Settings, Devices, Remove, or Remove all. The device is signed out on the next request and its open event stream is closed immediately. The stream is also checked every five seconds, so a device that expires stops receiving within that time. To lock everything at once, stop AgentSutra, or remove `--remote` and restart: devices stay on disk and are ignored until remote access is turned on again.

## What protects you, and what does not

Protects:

- Pairing needs a code made at the computer. Guessing is bounded to a few tries per code however many addresses are used.
- Device tokens are random, stored hashed, `Secure`, `HttpOnly` and `SameSite=Strict`, and are accepted only on the configured name with the configured origin. Changes also need a matching `Origin` header.
- The launch link and the administrator session are accepted only from this computer, with a local `Host`. A device cannot become the administrator.
- The route list above is enforced on the server.
- The connection is encrypted by your tunnel or your certificate. Responses carry `Strict-Transport-Security`.

Does not protect:

- A stolen unlocked phone, or one whose owner lets someone else hold it. Whoever has the browser has the device. Remove it from the computer as soon as you know.
- A compromised tunnel or proxy account. Tailscale, Cloudflare or your proxy can see the traffic they terminate. Anyone who controls them can read transcripts and, by replaying a stolen device cookie, answer approvals. Turn on two-factor authentication there and prefer a private network over a public name.
- Someone who can read this computer's files as you. They can read `devices.json` (only hashes), but also the launch token from the process, your transcripts and your keys. This is the same position as before remote access existed.
- A device can still hurt you within its rights. It can approve any request the agent makes, including a command, and it can message an agent in a session whose permission mode is Full access. Keep Ask first for work you answer from a phone, and read what you approve.
- Locking someone out of pairing is possible: anyone who can reach the pairing address can use up the global attempt limit and so delay you for a minute. They cannot get in that way.
- Unlike a password, a pairing code is not tied to a person. Do not read it out in a place where others can see the phone or the computer.

## What we could not test

- A real tunnel (Tailscale, Cloudflare, nginx). Tests and the browser check use `--public-host` with a small local program that terminates TLS and forwards to the loopback port, keeping `Host`. Behaviour with a real proxy that changes `Host`, adds `X-Forwarded-For` differently or buffers server-sent events is untested.
- A real phone. The page was checked in desktop Chromium at 390 pixels with touch emulation, not in iOS Safari or Android Chrome, and not installed as a home-screen app. The manifest and icons are served to unpaired visitors so installation can work, but installing was not tried.
- `--tls-cert` with a certificate from a public authority or `mkcert`, and with `--host 0.0.0.0` on a real network. The tests use a throwaway certificate and loopback and are skipped when `openssl` is not available.
- Safari's handling of the `Secure` cookie on a loopback `http` address: the administrator cookie is deliberately not `Secure` there.
- Several devices answering the same approval at once beyond what the existing "already answered" check does.
- No QR code. A correct one needs an encoder module that is not written yet; typing eight characters was judged better than a poorly tested one.
