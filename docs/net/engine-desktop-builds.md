# The new networking's desktop builds

Every packaged app carries the release network helper (`mousse-helper` of mousse-net) for its own target, built
from the engine commit in `native/net-helper/ENGINE_COMMIT`. This is what the owner check
`phase1b.desktop-builds` judges, on six targets.

| Target | Rust target triple | Packaged on | Unpacked app (under `release/`) |
|---|---|---|---|
| windows-x64 | `x86_64-pc-windows-msvc` | `windows-latest` | `win-unpacked` |
| windows-arm64 | `aarch64-pc-windows-msvc` | `windows-11-arm` (GitHub-hosted) | `win-arm64-unpacked` |
| macos-arm64 | `aarch64-apple-darwin` | `macos-15` | `mac-arm64/Mousse.app` |
| macos-x64 | `x86_64-apple-darwin` | `macos-15-intel` | `mac/Mousse.app` |
| linux-x64 | `x86_64-unknown-linux-gnu` | `ubuntu-22.04` | `linux-unpacked` |
| linux-arm64 | `aarch64-unknown-linux-gnu` | `ubuntu-22.04-arm` | `linux-arm64-unpacked` |

## Building

Each target packages on a computer of its own architecture, or under emulation (macos-x64 under Rosetta, with an
x64 Node): the package carries the Electron and the native modules that npm installed there. The `dist:win`,
`dist:linux` and `dist:mac` scripts all build the helper (`node scripts/build-net-helper.mjs --require`) for the
computer's architecture; electron-builder's targets follow it too, or `--x64` / `--arm64`. Under Rosetta, run
`npm ci` with `npm_config_arch=x64`: without it Electron's installer fetches the arm64 Electron even for an x64 Node.

- `node scripts/build-net-helper.mjs [--require] [--arch x64|arm64 | --target <triple>]` builds the helper into
  `native/net-helper/target/package` with `cargo build --release --locked --target <triple>`, honouring
  `CARGO_TARGET_DIR`. A target other than the computer's own needs `rustup target add <triple>`.
- On Linux the helper keeps its keys in the OS keyring over D-Bus, so its build needs `libdbus-1-dev` and
  `pkg-config` (on Debian or Ubuntu: `sudo apt-get install libdbus-1-dev pkg-config`).
- A Linux helper links the glibc of the computer that builds it and needs at least that version to start, so the
  Linux packages build on Ubuntu 22.04 (glibc 2.35, the floor in `scripts/glibc-floor.mjs`). The package job fails
  when `mousse-helper`, `mousse-input` or `mousse-voice` needs a newer glibc; check a file with
  `node scripts/glibc-floor.mjs <file>`. The voice engine's prebuilt ONNX Runtime needs GCC 14's C++ runtime, so
  the job installs `g++-14` from the toolchain PPA and links that runtime into `mousse-voice`. On a computer with an
  older glibc, networking says "Networking needs glibc X.Y or newer" and does not restart the helper.
- The helper names its build in `--version` (`mousse-helper <version> build <commit>+release control none`), from
  the commit it was built from. The script does not pass `MOUSSE_BUILD_ID` to the build, and stops when a helper it
  can run here names anything else.
- Next to the helper, the package has `ENGINE_COMMIT` and `TARGET`.
- `.github/workflows/package.yml` packages all six and checks each app's helper.

## For the build smoke

`tools/build-smoke.mjs` in mousse-net runs, for each target:

    node scripts/check-packaged-net-helper.mjs <unpacked app> [--expect <build>] [--start]

- It finds the helper in the unpacked app (`resources/net-helper/mousse-helper[.exe]`, or
  `Contents/Resources/net-helper/mousse-helper` in `Mousse.app`) and runs its `--version`.
- The build must match `--expect`, or `MOUSSE_BUILD_ID` when it is set (the kit sets it to the build under test),
  or `<ENGINE_COMMIT>+release`. The commits may be abbreviated. A dirty build, another profile or a must-fail control
  fails.
- `--start` starts the packaged app headless as a startup entry does: `<executable> --cli service run` in a new
  `MOUSSE_HOME`, with `--ozone-platform=headless --disable-gpu` and no sandbox on Linux. It waits for
  `Mousse MMS running (headless)` (at most `--start-wait-ms`, 120000 by default), then runs `service stop`.
- It prints `helper=`, `helper_build=` and `helper_target=` (then `app_started=<ms>` with `--start`) and ends with
  `net helper: ok`. On failure it exits 1 with `net helper: FAIL reason=<word>`: `no_app`, `missing_helper`,
  `helper_does_not_run`, `stale_helper` or `app_not_started`.

The `stale-helper` control sets `MOUSSE_BUILD_ID=0000000+release`, which this check fails as `stale_helper`.

## Who the operating system sees listening

The helper never opens a TCP listener that faces the LAN, and never opens mDNS. Its one socket beyond loopback is
Direct QUIC's UDP socket (below), which `MOUSSE_NET_QUIC=0` turns off. The service runs it as `serve --app
--front`: the helper listens on loopback only, and the service opens every socket the helper's listen plan puts beyond
loopback, on the helper's port, and passes each connection to the helper's loopback front listener after one line
naming the real peer (`src/mms/netEngine/helper/front.ts`). The service also runs the mDNS advertising and browsing
the helper asks for (`frontMdns.ts`), on each network this computer is on. The service always runs as one program:
`Mousse.exe --cli service run` on Windows, whether the app, the CLI (`mousse-cli service start` or `service run`)
or the login entry starts it, and the app bundle's executable on macOS.

What Mousse decides:

- With LAN, Tailnet and port forwarding off in Settings → Reach, no TCP listener opens beyond loopback and no
  multicast socket opens. Direct QUIC's UDP socket still opens (one per address family). On Windows 11 a UDP socket
  raises no firewall prompt (only a TCP listener does), so this adds no prompt. This is the default until Reach is saved; a saved Reach is kept.
- Turning one of them on is the opt-in: only then does the service listen beyond loopback.
- mDNS names the helper's port only while a socket listens on it. A kept port another program holds on a LAN address
  moves to a free one, which the helper keeps from then on; a port set by hand never moves.
- Mousse never adds or changes firewall rules, and needs no administrator rights.

What the operating system decides:

- Windows Defender Firewall asks the first time a program with no rule listens beyond loopback, and keeps the answer as
  rules for that program's path. Allowing may need an administrator (a UAC prompt). Cancelling leaves block rules, so
  Windows does not ask again, and LAN connections in then fail while the other routes carry the pair. Since the service
  is always `Mousse.exe` at the same path, which an update keeps, that is one ask, once. An administrator's policy can
  turn the prompt off or block the program; Mousse follows whatever the firewall allows.
- On macOS the login agent names the app bundle (`AssociatedBundleIdentifiers`), so Login Items and the local network
  prompt name Mousse. A login agent installed by an older version gains the key at the next service start, and loads
  again at once when it started that service, so it is credited from then on.
- Outgoing connections (dialing a paired computer, relays, Plus, Test on a route) stay in the helper: they need no
  listening socket.

The Windows builds are not Authenticode-signed yet: the firewall rule names the program by its path only, and a prompt
shows no publisher.

An installed app also checks its helper: when the helper's hello names a build other than `ENGINE_COMMIT` beside it,
the switch turns off and reads "Networking helper doesn't match this app".

Mousse Plus over the engine (Phase 4) is on. The service starts the helper with `MOUSSE_NET_PLUS_URL=https://mousse.work`;
a different origin in the app's environment (staging, or `http://127.0.0.1:<port>` for a local stand-in with a debug
helper) is passed on instead, `off` starts the helper without Plus, and a value the helper would refuse falls back to
the default so the helper still starts. A helper named by `MOUSSE_NET_HELPER` gets the variable only when it is set,
since an older helper refuses to start on it. Sign-in pages on `https://dash.mousse.work` are accepted; with another Plus
address, list its website in `MOUSSE_NET_ENGINE_PLUS_WEB_ORIGINS`. `MOUSSE_NET_ENGINE_PLUS=0` hides Plus in the app.

Account access (mousse-net `docs/account-trust-design.md`) goes with Plus: a helper with a Plus address also gets
`MOUSSE_NET_ACCOUNT_ACCESS=1`, so it links as a computer from the first sign-in and lets in the phones on the same Plus
account with no pairing. `MOUSSE_NET_ACCOUNT_ACCESS=0` in the app's environment turns it off; a helper named by
`MOUSSE_NET_HELPER` gets it only when the variable is set. Settings → Devices lists those phones under Phones on your
Plus account (`account.status`, `account.devices`), and a phone that joins is announced once in a notification.
Their grants (`source: "account"`) get no pairing row, so nothing offers Remove for them.

Direct QUIC (Phase 7) is on: from engine v1.4.2 the helper runs it by default, and the service starts the helper with
no `MOUSSE_NET_QUIC`. A session that starts through a relay can then move to a UDP path punched through both routers,
over IPv4 or IPv6, and the device's row then reads "over Direct QUIC". It stays wire minor 4, so older peers keep
working on the relay. It punches between the owner's own devices only, and over the local network too, whatever
Settings → Reach says about LAN: Reach decides only what TCP listens on. The kill switch is `MOUSSE_NET_QUIC=0` in the
environment of the Mousse service, which starts the helper (not only a window's: a window may attach to a service
already running, or one a login entry started with its own environment). It applies from the service's next start:
the helper then gets no other `MOUSSE_NET_QUIC_*` variable and opens no UDP socket, which `ss -lunp` (Linux),
`lsof -nP -iUDP` (macOS) or `netstat -ano -p udp` (Windows) shows for `mousse-helper`. Punching from mobile data
needs a relay that offers relay version 2 with UDP observation, which `mousse-relay` from v1.4.2 runs by default on
the UDP port with its TCP port's number. A source checkout rebuilds its helper (`node scripts/build-net-helper.mjs`)
after this engine bump: a v1.4.1 helper leaves Direct QUIC off without `MOUSSE_NET_QUIC=1`, and one built before
v1.4.1 refuses to start with the kill switch set.

## Native phones

Pair a phone through **Settings → Devices → Let a device in**. The phone sends
`deviceKind: "phone"` in its `mousse.hello` request after the host allows the
pairing. This is an optional app-session field. Missing or unfamiliar values
keep the existing computer behavior. Phones use the host's services over
their own connection.

Every app may also say what it runs in its `hello`: `version` (its app
version), `platform` and `arch`, each up to 64 letters, digits or `._+-`.
The host keeps the latest value for each device and shows it in Settings →
Devices, `computer_list`, `bot_list` and the notice a bot reads for a message
from another computer. A phone's version is the phone app's own and is never
compared with the desktop's. An app that says nothing shows "Version unknown".

After hello, the host offers **Use my bots on this phone**, on by default.
Saving adds the phone to the current bots' Devices choices. Each bot's
choice can be changed later. A bot call held while the owner picks returns
`forbidden` with reason `bots_off`. A denied or unknown bot returns
`stream_unknown` with reason `bot_unavailable`. An empty `mousse.bots` feed
includes `emptyReason: "no_bots_shared"`.

### Files a paired device sends to a thread

A paired phone or computer with chat access can send documents with a thread
message, not only pictures. `net.info` advertises it as `threadFiles`:
`{ v: 1, maxFiles: 10, maxBytes: 18874368, extensions: [...] }`, with
`routed["orchestrator.send"] >= 11` and `routed["queue.enqueue"] >= 4`.
From `routed["orchestrator.send"] >= 12` and `routed["queue.enqueue"] >= 5`
the files may also be short videos (`mp4`, `m4v`, `mov`, `webm`, `ogv`), within
the same limits; there is no streaming. An older computer refuses a video as
`file_unsupported`.
The message carries `files: [{ name, data }]` (`data` is base64), inline or
staged as one value on `routed.send.open` like `images`. Each file is checked by
its extension and its first bytes (a PDF must start like a PDF, a `.txt` must be
text, never SVG, an `.mp4` must start with an MP4 box that fits in the file, a
`.webm` must have a WebM header), written to the thread's attachment folder
(`<temp>/mousse-attachments/<threadId>/<unique>-<name>`, kept a week, as a
file pasted into the composer here), and named in the message's
`[Attached files: …]` line, so the thread's agent reads it as a file. Nothing
opens or runs it. A refused message keeps no file; a device that may only read
cannot send one. The desktop composer sends a remote thread's files this way
(picked, pasted or dropped, and a long paste as a `.txt`), checking the types and
the per-message limits when a file is attached. Before a send it asks this
computer's service what the other computer takes (`computers.threadFiles`
`{ node }` → `{ files, videos }`, from the versions it advertises): to one that
lacks `files` a long paste goes in the message as text, and any other file, like a
video to one without videos, is refused with "Update Mousse on <computer> to send
it files." before any setting is applied or byte uploaded. An answer to a remote
thread's question carries no files yet.

Large files and videos go raw instead, from `routed["orchestrator.send"] >= 14`
and `routed["queue.enqueue"] >= 7`, where `net.info.threadFiles` also has
`sentFiles: { maxFileBytes: 2147483648, maxBytes: 4294967296 }` (one file, and
all of a message's). `threadFiles.maxBytes` stays the limit of `files`, which
older phones read. Each file is its own value of the call's send
(`routed.send.open`: up to 4 values of the message and 10 files, each file up
to `maxFileBytes`, its raw bytes on the bulk lane), and the call names them:
`sentFiles: [{ name, stage }]`, never beside `files`. The file is checked by its
extension and first bytes as `files` are (a text file all through), kept in the
thread's own folder (`<thread folder>/sent-files/mousse-attachments/<threadId>/
<unique>-<name>`, linked to the file that arrived, so nothing is read whole or
copied), and named in the `[Attached files: …]` line. A value of the send named
in `stagedValues` is still read whole, so one over 25 MiB is refused
`stage_too_large`. When the send is opened, a file over `maxFileBytes`, or
values over `maxBytes` together, are refused `stage_too_large` with the limit
in its message; a send that would leave the disk under 1 GiB free,
`stage_no_room` with how much is free; and one that fits but not beside what
the device already has on its way, `stage_full` (try again once those are
sent). A computer without `sentFiles` gets `files` and the old limit.

`routed.thread.attachedFile` with `{ threadId, path, offset? }` reads a file
in that folder back in 40 KiB pages (`name`, `mime`, `size`, `offset`,
`dataB64`, and `mtimeMs`, when the file was written), for a device that can
read the thread, from `<temp>` or the thread's `sent-files` folder. A file over
25 MiB is refused `file_too_large` before any of it is read. Files the user picked from elsewhere on this computer are not
served by it. Bot chats already take and
serve files on their own route (`bots.send.open`, `bots.chat.file`).

### Files a paired device sends to a bot

A message to a bot carries its files on its own send: `bots.send.open`
`{ botId, send, items: [{ size, blob }] }` (up to 10 files), each file's raw
bytes on the bulk lane (`stage.put` on `mousse.put`), then `bots.chat.send`
naming them as `sent: [{ stage, name }]`. The bytes are written to disk as
they arrive and the file is linked into the bot's files folder, so no file is
held in memory or copied byte by byte. `net.info` advertises the limits as
`botFiles: { v: 1, maxFileBytes: 2147483648, maxBytes: 4294967296 }` (one
file, and all of one message's files). An older computer has no `botFiles`
and takes what its `bots.send.open` version says: 50 MiB a file at version 2,
25 MiB at version 1. A larger file, or files over `maxBytes` together, are
refused when the send is opened, before any byte: `too_large` with reason
`stage_too_large`. The computer also refuses
a send, before any byte, when holding it would leave less than 1 GiB free on
its disk: `conflict` with reason `stage_no_room`, and a message that says how
much is free. A send is kept an hour after it was opened, and for as long as
its bytes keep coming, so a slow upload is never dropped while it moves.
Reading a bot's file back (`bots.chat.file`) still stops at 50 MiB.
