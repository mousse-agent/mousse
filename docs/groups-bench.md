# The Groups test bench

One command runs the real desktop app and the real Android app against one Spaces server on this computer, with two made-up people, and checks that what one writes reaches the other. It is package 4 of [the Groups plan](plans/groups-where-teams-work.md#9-the-work) and grows with it ([#4262](https://github.com/mousse-agent/mousse/issues/4262)). It is not part of the test suite and never runs by itself.

```sh
node scripts/groups-bench.mjs run            # a private server, both apps
node scripts/groups-bench.mjs run --managed  # the managed server, whose address the phone app refuses
node scripts/groups-bench.mjs run --sends    # messages and answers get lost on the way; also with --managed
```

A run takes one to three minutes, and one with `--sends` about five. It ends with status 0 when every check held, 1 when one failed, and 2 when nothing was tested because something is missing first.

## What a run does

This is a run on a private server. [On the managed server](#on-the-managed-server) says what is different there.

Mina has the desktop app and a second device. Jo has the phone app. The second device is the native Groups client alone, without an app around it.

1. Mina writes on the desktop and Jo reads it on the phone. Jo writes on the phone and Mina reads it on the desktop. Mina's second device writes too, and both apps show it.
2. The phone app closes and the server stops. The desktop says it is reconnecting.
3. The server starts again and the desktop connects by itself. Mina writes, the phone app starts and shows what it missed, and Jo writes back.

Each message has its own number and the run's name in it. A place that is checked must show exactly the messages sent so far: each once, in order, under its sender. Not every place is checked after every message:

| After | Checked |
|---|---|
| Message 1, from the desktop | Desktop, phone |
| Message 2, from the phone | Phone, desktop |
| Message 3, from the second device | Desktop, phone, second device, server's files |
| The server's stop | Server's files |
| The server's restart | Server's files, desktop |
| Message 4, from the desktop | Desktop, then the phone once its app has started again |
| Message 5, from the phone | Desktop; two seconds later desktop, phone and second device; server's files once it has stopped |

The report says how each step was seen:

| `seenBy` | What was read |
|---|---|
| `desktop screen` | The desktop's window, used with pointer and keyboard events. A message counts only when it is in sight and confirmed |
| `phone screen` | Android's accessibility tree of the screen, used with taps and typed keys |
| `native client` | The second device's answer. No app is involved |
| `server record` | The server's database file, opened by the bench itself. It checks each author's signature, and that the device which signed is the one that sent. Read while the server runs, while it is stopped, after its restart and at the end |
| `relay` | Runs with `--sends` only: what a device sent and what became of it, as the relay on its way noted it |
| `connections` | Managed runs only: the kernel's table of connections, for the programs the run started |
| `server command line`, `bench` | Setting up, starting, stopping and faults |

## When a message or its answer gets lost

`run --sends` is another scenario. An app that gets no answer to a message cannot know whether the server has it. So it has to send the same message again, and the server has to take it once. The bench makes both cases happen and says which one it was:

- **A lost request.** The message does not reach the server.
- **A lost answer.** The server has the message, and the app does not hear of it.

Each of the two apps gets a relay of its own on its way to the server (`scripts/groups-bench/relay.mjs`). It passes everything on until it is told to lose the requests or the answers of messages to one Group. Then it ends that one connection. To know a message from the rest it has the certificate and key of the run's own server. The apps check that certificate and the server's signatures as always, and nothing in the apps or the server is changed.

There are two Groups, `Tide bench` and `Reef bench`, with the same people and devices, so whatever went to the wrong one would be let in. Each has a #general, and the first also has #plans.

| Part | What happens |
|---|---|
| 1 | Everything works, in each place and from each device |
| 2 | The desktop's request is lost in Tide. A second message waits behind it. Reef works meanwhile. The app tries again by itself until it gets through |
| 3 | The answer to the desktop is lost in Reef, while Tide works. Then a further message |
| 4 | The same two for Jo, the other way round: a lost request in Reef, a lost answer in Tide. The app waits for Retry, which is pressed once in vain and once more when the way is good. The desktop goes without an answer for half a minute in Reef, says "May not have been sent", and Mina presses Retry |
| 5 | Restarts before it is settled: the server's with a lost request, then each app's with a lost answer and with a lost request |

Which case it was is not taken from the relay's word. After every loss the server's files are read: the message must not be there after a lost request, and once after a lost answer. Then these must hold:

- **Once and in order**, on both screens, on the second device and in the server's files, also what was written after it.
- **One message.** Every try has the same ID and the same signed words. The server's files hold that ID, and give every try the same number. The desktop shows the message in one row from its first moment on, at the end with that ID.
- **Not shown as sent when it is not.** A message without an answer must say so on the device that wrote it: with the clock, or "May not have been sent".
- **In its place.** Each message names its Group. Every channel's whole content is read on both apps and in the server's files, where also the device's key must be the one it has in that Group.

`lostSends` in the report has every try of each message that was lost, with its ID and the server's number. With `--managed`, Jo's part is again a native client's. It does not try again by itself: the bench asks it to, with the ID of the first try. That shows the server and the client library, not an app.

A run also ends with remarks: what an app did that breaks none of these rules and that one should know. At the pinned commits these are:

- **A message of one's own can be on the screen twice while its answer is lost**: as delivered, and as "May not have been sent". The phone shows this once the channel is opened again, the desktop once it has given up after 30 seconds. Retry makes it one again.
- **A message that did not reach the server is gone when the app closes.** Both apps keep it in memory alone. The desktop asks before its window closes; the phone cannot when Android ends it.

## On the managed server

`run --managed` starts the same server program as a managed node, as Mousse's own servers run it. It takes nobody without a pass signed by its parent, Mousse Plus. A small stand-in for Plus (`scripts/groups-bench/plus.mjs`) runs inside the bench, on loopback only. No private server is started.

**The phone app refuses this server's address, so Jo's messages do not go through an app.** A native client has that seat, and the report calls it that. What passes through each app:

| | Real, through the built app | Not real |
|---|---|---|
| Desktop app | Mina sets a name, turns on networking, signs in, makes the Group, invites, compares Jo's code and lets Jo in, all in the window. The app's own networking helper asks the stand-in for every pass, and its own Groups client connects to the server, writes and reads. After the server's restart it gets a new pass, as each is for one start of the server, and connects by itself | The person's approval of the sign-in on the website. The bench approves only the code that this app's own state says it waits for |
| Phone app | Jo signs in on the screen. The app makes its key, lists the Group, asks for a pass and is given one. Then its Groups client refuses the server's address, so that pass is never used | The same approval. The bench also sets the address of the stand-in in the app's storage, as the app's own setting takes `https` addresses only |
| Jo's native client, Mina's second device | Joining, writing and reading on the managed server, and a restart as a new process. No app is involved | The bench gets their passes from the stand-in, as an app would |

The messages, the restart and the checks after each message are those of a run on a private server, with Jo's native client in place of the phone. The bench proves the ways in the table with these readings:

- **Passes and keys.** The stand-in counts every request it got over HTTP and every pass it gave, by the device that signed in. The server's record says which key signed each message. The desktop app must have made the Group with a pass it asked for itself, have been given a pass for both starts of the server, and have signed messages there with the same key. The phone app must have asked for a pass itself, and its key must not be in the Group. This shows that the stand-in gave the phone a pass, not that the server would take it: the server never sees it. All this is in `paths` in the report.
- **Connections.** Once the phone has refused, the bench looks one time at the kernel's table of IPv4 connections on loopback. It must show the desktop app's Groups client connected to the server, and nothing from the phone. A short connection before that moment would not be seen.
- **A control.** A native client without the run's root certificate must refuse that address with the same code as the phone app (`invalid_request`). The other native clients have that certificate, get the same kind of pass, and connect.

### Why the phone app stops there

The address of the server is refused before any connection, so its certificate is never looked at. This is the gate, in the pinned mousse-spaces, `crates/mousse-spaces-client/src/groups/hosted.rs`:

- `supply()` takes a pass from the app together with the server's address, and first asks `node()` about the address.
- `node()` takes `https://localhost:PORT` only in a debug build that was given root certificates for tests (`hosted_roots`), and never a bare address. Otherwise the answer is `invalid_request`. `supply()` ends there and has not read the pass.

The phone app opens its hosted profile with `Profile::open_hosted` (`hosted_session` in mousse-client's `native/mousse-phone-net/src/spaces.rs`) and never sets such roots. The desktop's client reads them from its `profile.json`, which the bench writes. A certificate installed in Android changes nothing, since the client does not read Android's.

For a real run on the phone, the phone app needs a debug-only way to set those roots. The other way is a server with a public name. A public certificate alone is not enough for that: the name must also lead the phone to the server, and the bench cuts the phone off from names. Neither has been tried. If the phone app ever does get into the Group, the run fails and says that the bench must be changed.

### What the stand-in is not

It answers only the sign-in, the account, and what Groups need: list them, reserve one, say where one is and give a pass. A pass lasts two minutes, and most runs are over sooner. So a run shows a new pass after the server's restart, not the renewal of one that runs out. Everything else (relays, the device directory, mail, change events) gets "not found". It has no plan limits beyond fixed numbers, never renews the server's lease, does not stop or move a server, and holds everything in memory. So a run says that the apps and the server work with passes, not that Mousse Plus gives the right ones.

The desktop app runs with debug builds of its networking helper and Groups client, from the same pinned commits. Only a debug build takes a Plus without a certificate and a root certificate of one's own. A run has no system keyring, so the app keeps its made-up keys as plain files in the run's folder. Neither app is pointed at the real Mousse Plus. The desktop's networking helper is told only the stand-in's address, and the phone's page must hold that address before the bench starts the sign-in. Also, before the phone app is installed, Android is set to look names up only at a private DNS server that does not exist, and the bench checks that every network of the phone has taken this.

## Prepare

Once, and again whenever an app or a pin changed. A run refuses builds that changed since they were prepared. It also refuses a desktop app, server and phone app that are not all made of the Spaces and Net commits this checkout pins, which can happen when parts are built one at a time.

You need:

- Linux on x86-64 with KVM (`/dev/kvm`), `openssl`, `setpriv` (util-linux) and Rust.
- An Android SDK with platform tools 37 or newer, the emulator, build tools, an NDK, a platform and one x86-64 virtual device (AVD). Set `ANDROID_HOME` if it is not in `~/Android/Sdk`. The bench was made with Android 15.
- JDK 21, named by `JAVA_HOME`, and its debug key in `~/.android/debug.keystore`. Any Android debug build makes that key.
- A checkout of [mousse-client](https://github.com/mousse-agent/mousse-client) with the same Spaces and Net pins as this one.
- 20 GB free where this checkout and your home folder are, and 8 GB in the temporary folder. `prepare` and `run` both check.

```sh
npm ci                                  # here, and in the mousse-client checkout
node scripts/groups-bench.mjs prepare --phone ../mousse-client
```

This builds the desktop app in this checkout's `out/`, the phone app in its own checkout, and the server and native client from the pinned Spaces commit, all with the Groups preview on. The results and their logs are in `.mousse-dev/groups-bench/builds`. `--only desktop` builds one part again. A managed run also needs `prepare --only managed`, after the desktop part: two debug builds, with the networking helper from the mousse-net commit in `native/net-helper/ENGINE_COMMIT`. The Spaces sources come from GitHub; `MOUSSE_SPACES_REPO` and `MOUSSE_NET_REPO` can name local repositories for the desktop part.

`prepare` also makes a small test APK (`scripts/groups-bench/keymaker`). The phone app cannot make its own key for a private server yet, so this makes one inside the app's Android Keystore and says its public half.

## Read the result

Each run leaves a folder in `.mousse-dev/groups-bench/runs`, named after its time and run:

- `report.json`: `server` (`private` or `managed`), `result` (`passed`, `failed` or `not run`), `problem`, the tested revisions with their hashes and the Spaces and Net commits in them, every step with its time and what was seen, and the server's record at the last reading. `cleanedUp` is `true`, or says what could not be taken down; a run like that never passes. In a revision, `changed` means the checkout had uncommitted files.
- Pictures of both screens before the restart, while the server is away and at the end, or at the moment a check failed.
- The logs of the server, the desktop app and the emulator. Keys, long secrets and your home folder's path are taken out.

A failed check names what was wrong, for example `on the phone: missing: "Message 1 from Mina, run 4f1c2a" from Mina`.

## See it fail

A bench that cannot fail proves nothing. Three faults break something real, and the run must then end with status 1:

- `run --fault phone-cut-off`, private only: the phone cannot reach the server when the first message is sent. The phone's screen has to give it away.
- `run --fault lost-history`, with or without `--managed`: the server comes back with the files it had before the first message. The server's record has to give it away.
- `run --managed --fault old-passes`: when the server starts again, Plus still gives passes for its earlier start. The server has to refuse them, so the desktop app must not get back in.

With `--sends` there are three others, each with or without `--managed`:

- `run --sends --fault never-mended`: the desktop's messages go on being lost when the bench takes the way for mended. The desktop's screen has to give it away.
- `run --sends --fault sent-twice`: words whose answer was lost are sent again as a new message, as an app would that does not keep the ID. Mina's second device sends them. The server's record has to give it away.
- `run --sends --fault other-group`: the words of a message for Tide are also written in Reef, by the second device. The desktop's screen has to give it away.

If no check notices the fault, the run fails and says that.

## What it leaves alone

Every run has its own temporary folder, server, keys, ports, Mousse home and emulator. Your own Mousse, its profiles and other emulators are not touched. The desktop app runs without a display. Its window and its service find no name of the internet, so they ask nobody for new versions. That is about names and is no firewall: a connection to a bare address would go through, and other programs are not covered. The emulator's own Android goes online like any phone.

- **The emulator** starts read-only, so nothing is written to your AVD.
- **Commands to it** (installing, tapping, taking pictures) go through an adb server of the run's own, on a socket in the run's folder. That server looks for no device on USB, in the network or among other emulators. It knows only the one emulator the bench tells it of, after checking that the bench's own child is what listens on that port and that it answers with the run's name. The connection is never made again to anything else. So a command that is already on its way reaches this emulator or nothing, also when everybody's adb server starts anew and numbers its devices again, when the run's own ends, or when another emulator takes the port. The same check runs before every command, and a lost connection fails the run.
- **Everybody's adb server** (port 5037) is only asked which emulators run, to count them. The bench's emulator is listed there like any other, so other tools can count it, and could also use it.
- **At most three emulators** run, everyone's counted. Benches that start together take turns to count and start. If another tool starts one at the same moment, the bench ends its own again.
- **The desktop app's service** is started by the bench, with the program and entry the app itself would use, and the app is told to use a running one (`MOUSSE_DEV_MANAGED_DAEMON`). The app would start it detached, and one cut off while it starts could not be found again.
- **The window** takes the bench's clicks and keys over a pipe between the two processes. No debugging port is opened that something else on this computer could use.
- **The builds** cannot be prepared while a run of this checkout uses them, and a run does not start while they are being prepared: the second ends with status 2. Several runs may share them. Other checkouts are not affected.
- **At the end**, also after a failure, Ctrl+C or 12 minutes, the run first stops its own work, so nothing more is installed or started. Then it ends the programs it started, each as its own child with the helpers in its process group. It never looks for programs by name or folder, so a shell or log viewer you have open there stays. Every part has a time limit. If something does not end, the run fails, the report names it, and the folder stays for you to look at.

If the bench itself is killed (`kill -9`), the server, the app with its service, the emulator and the run's adb server end with it, but its folder `groups-bench-<run>-…` stays in the temporary folder with the emulator's throwaway layer (some hundred MB).

## What it does not show

- **The phone has no live updates on a private server yet.** The bench opens the channel again to see what is new, as a person has to.
- On a private server the Group and its people are made with the server's command line, not in the apps. Neither app can invite someone to a server on loopback.
- The app finds its background service running. That it can start the service itself is not shown.
- The second device proves the server and the client library, not what an app shows.
- Debug and unpackaged builds, one emulator, one computer. Nothing here says how it behaves on a real phone or network, on iOS, macOS or Windows, or how fast it is.
- **The phone app's messages on the managed server** ([why](#why-the-phone-app-stops-there)), and Mousse Plus itself ([what the stand-in is not](#what-the-stand-in-is-not)).
- Lost messages are lost at once, with their connection. One that hangs until the app's time is up is not tried, and neither is a loss in anything but sending: making a Group, joining, reading.
- Load is the next step of [#4262](https://github.com/mousse-agent/mousse/issues/4262).
