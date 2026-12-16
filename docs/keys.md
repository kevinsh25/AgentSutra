# Where saved keys are kept

API keys you save under **Models** are kept in one of two places. You choose under **Settings, Saved keys, Keep saved keys in**.

| Option | Where the keys are | Default |
| --- | --- | --- |
| A file in the data folder | `secrets.json` in the data folder (`~/.agentsutra` unless `AGENTSUTRA_HOME` is set), readable only by your user account (mode 0600 on macOS and Linux) | yes |
| The system keychain | macOS: the macOS keychain. Linux: the keyring through `secret-tool` (libsecret). Windows: encrypted for your Windows account | no |

Keys are never shown in the app, never written to `state.json`, transcripts or exports, and a key is only sent to the address it was saved for. None of that depends on the option.

## What each option protects against, and what it does not

**The file** protects against other user accounts on the same computer (the file is yours alone). It does not protect against a copy of the data folder: a backup, a synced folder, a disk image or a stolen unencrypted disk carries the keys in plain text. Anything running as you can read it.

**The system keychain** keeps the keys out of the data folder, so a copy of that folder does not carry them. It does not protect against a program running as you that asks the keychain for them: on Linux any program in your session can read the keyring once it is unlocked, and on macOS the first program to read a key may be asked about by the system, but a program you approve can read it. It does not encrypt anything else AgentSutra stores (sessions, transcripts and settings stay plain files).

While the app is running, the keys are held in its memory in both cases, and are passed to the agent that needs them.

## How each system is used

- **macOS.** The `security` tool, one generic password per key. The service name is `AgentSutra` and the account is the connection's id. The key is sent to `security -i` on standard input, as hexadecimal, so it is never in a command line where other users could read it. Reading uses `find-generic-password -w`. After each write the key is read back, because `security -i` can report success when a command failed.
- **Linux.** `secret-tool` from libsecret (package `libsecret-tools` on Debian and Ubuntu), which reads the key from standard input. If it is not installed, or no keyring service answers (a server without a desktop session, for instance), the option shows as not available with the reason, and the keys stay in the file.
- **Windows.** There is no standard command-line tool for Credential Manager that takes a secret safely, so AgentSutra does not use it. The keys are protected with the Windows Data Protection API (DPAPI, current user scope) through PowerShell, with the key passed on standard input, and the protected values are kept in `keys-windows.json` in the data folder. Only your Windows account can unprotect them; the file is useless on another account or computer. This is "encrypted for your Windows account", not Credential Manager.

Every program is started without a shell, by its full path or by looking it up, with a time limit.

## Switching

Choosing the other option copies every key to the new place, reads each one back to check it, and only then saves your choice and removes the keys from the old place. If anything fails half-way, what was copied is taken back out and every key stays readable where it was; the message says what failed. If a key could not be removed from the old place afterwards, Settings says so and you remove it there by hand.

The names of the keys (connection ids, not the keys) are listed in `keys-index.json` in the data folder on macOS and Linux, and your choice in `keys-location.json`. Neither holds a key.

## Limits

- The keychain is read once when AgentSutra starts. If it cannot be read then (locked keyring, no session), the keys it holds are not available until you restart, and Settings shows the error. Switching back to the file needs the keychain to be readable.
- Keys with line breaks or control characters are refused by the keychain option.
- The macOS and Windows paths were written against the tools' documentation and tested against fake programs; the real-tool tests run only on those systems and skip where the tool is not usable.
