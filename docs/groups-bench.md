# The Groups test bench

One command runs the real desktop app and the real Android app against one private Spaces server on this computer, with two made-up people, and checks that what one writes reaches the other. It is package 4 of [the Groups plan](plans/groups-where-teams-work.md#9-the-work) and grows with it ([#4262](https://github.com/mousse-agent/mousse/issues/4262)). It is not part of the test suite and never runs by itself.

```sh
node scripts/groups-bench.mjs run
```

A run takes two to three minutes; about half of it is the emulator's start. It ends with status 0 when every check held, 1 when one failed, and 2 when nothing was tested because something is missing first.

## What a run does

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
| `server command line`, `bench` | Setting up, starting, stopping and faults |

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

This builds the desktop app in this checkout's `out/`, the phone app in its own checkout, and the server and native client from the pinned Spaces commit, all with the Groups preview on. The results and their logs are in `.mousse-dev/groups-bench/builds`. `--only desktop` builds one part again. The Spaces sources come from GitHub; `MOUSSE_SPACES_REPO` and `MOUSSE_NET_REPO` can name local repositories for the desktop part.

`prepare` also makes a small test APK (`scripts/groups-bench/keymaker`). The phone app cannot make its own key for a private server yet, so this makes one inside the app's Android Keystore and says its public half.

## Read the result

Each run leaves a folder in `.mousse-dev/groups-bench/runs`, named after its time and run:

- `report.json`: `result` (`passed`, `failed` or `not run`), `problem`, the tested revisions with their hashes and the Spaces and Net commits in them, every step with its time and what was seen, and the server's record at the last reading. `cleanedUp` is `true`, or says what could not be taken down; a run like that never passes. In a revision, `changed` means the checkout had uncommitted files.
- Pictures of both screens before the restart, while the server is away and at the end, or at the moment a check failed.
- The logs of the server, the desktop app and the emulator. Keys, long secrets and your home folder's path are taken out.

A failed check names what was wrong, for example `on the phone: missing: "Message 1 from Mina, run 4f1c2a" from Mina`.

## See it fail

A bench that cannot fail proves nothing. Two faults break something real, and the run must then end with status 1:

- `run --fault phone-cut-off`: the phone cannot reach the server when the first message is sent. The phone's screen has to give it away.
- `run --fault lost-history`: the server comes back with the files it had before the first message. The server's record has to give it away.

If no check notices the fault, the run fails and says that.

## What it leaves alone

Every run has its own temporary folder, server, keys, ports, Mousse home and emulator. Your own Mousse, its profiles and other emulators are not touched. The desktop app runs without a display.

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
- The Group and its people are made with the server's command line, not in the apps. Neither app can invite someone to a server on loopback.
- The app finds its background service running. That it can start the service itself is not shown.
- The second device proves the server and the client library, not what an app shows.
- Debug and unpackaged builds, one emulator, one computer. Nothing here says how it behaves on a real phone or network, on iOS, macOS or Windows, or how fast it is.
- The managed (Plus) server, an interrupted send, a lost answer, several Groups at once and load are the next steps of [#4262](https://github.com/mousse-agent/mousse/issues/4262).
