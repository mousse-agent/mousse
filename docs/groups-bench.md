# The Groups test bench

One command runs the real desktop app and the real Android app against one Spaces server on this computer, with two made-up people, and checks that what one writes reaches the other. It is package 4 of [the Groups plan](plans/groups-where-teams-work.md#9-the-work) and grows with it ([#4262](https://github.com/mousse-agent/mousse/issues/4262)). It is not part of the test suite and never runs by itself.

```sh
node scripts/groups-bench.mjs run            # a private server, both apps
node scripts/groups-bench.mjs run --managed  # the managed server, whose address the phone app refuses
node scripts/groups-bench.mjs run --sends    # messages and answers get lost on the way; also with --managed
node scripts/groups-bench.mjs joint --phone ../mousse-client  # the phone paired with the desktop: see The joint check
node scripts/groups-bench.mjs load           # no app: 5,000 native clients on one server, for half an hour
node scripts/groups-bench.mjs requests       # how long the desktop app takes, and what it asks the server for that
```

A run takes one to three minutes, and one with `--sends` about five. `load` takes about 40, and `load --smoke` half a minute. It ends with status 0 when every check held, 1 when one failed or an app does not meet a requirement, and 2 when nothing was tested because something is missing first.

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

## The keyring

The desktop app writes unsent messages to the disk only when the system's keyring can encrypt them. So every run starts one of its own (`scripts/groups-bench/keyring.mjs`): the real KDE secret service with a new wallet, on a D-Bus session that only the run's desktop app and its service are told of. The wallet opens the way it does at a login, with a random key in place of the person's password. It lies in the run's folder and goes with it. The person's own session, keyring and wallets are not reached.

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
| 4 | The same two for Jo, the other way round: a lost request in Reef, a lost answer in Tide. Where the app asks for Retry, it is pressed once in vain and once more when the way is good. The desktop goes without an answer in Reef for as long as it tries by itself, about half a minute. If it then asks for Retry, Mina presses it |
| 5 | Restarts before it is settled: the server's with a lost request, then each app's with a lost answer and with a lost request. The way is good again before the app starts |

Which case it was is not taken from the relay's word. After every loss the server's files are read: the message must not be there after a lost request, and once after a lost answer. Then these must hold:

- **In order**, on both screens, on the second device and in the server's files, also what was written after it. On a screen that is one order for everything it shows, delivered or not.
- **One message.** Every try has the same ID and the same signed words, and the server's files hold exactly those. Every answer that gave a number is compared with the number in the files: those that were lost, the one that got through, and any that comes later, also after a restart. A try without a number says nothing about the server and is not used that way. The desktop shows the message in one row from its first moment until it closes, at the end with that ID.
- **Not shown as sent when it is not.** A message that did not reach the server must say so on the device that wrote it: with the clock, or "May not have been sent".
- **In its place.** Each message names its Group. Every channel's whole content is read on both apps and in the server's files, where also the device's key must be the one it has in that Group.

If one of these does not hold, the run ends there.

### What the apps have to meet

Two more things are asked of the apps, from [the Groups plan](plans/groups-where-teams-work.md):

| Requirement | At the pinned commits |
|---|---|
| A message appears once even when its answer is lost | The desktop showed one row in the managed scenario with a native peer. The phone showed two rows on reopening in the last two-app run ([#4267](https://github.com/mousse-agent/mousse/issues/4267)). Check both builds together after updating the phone |
| A message that has not reached the server is still there after the app has ended, and is sent then | The desktop meets it in the managed scenario. **The phone does not** ([#4268](https://github.com/mousse-agent/mousse/issues/4268)): it keeps the message in memory alone |

**So `run --sends` fails with the phone app, and should until it is fixed.** With `--managed` that app sends nothing, so such a run can pass. A miss does not end the run. It goes on to the end, so that one run shows them all, and then fails with status 1. `unmet` in the report has each one with its app, message and issue, and the last lines on the console say the same.

The bench does not ask for the way the apps behave today. A message may be confirmed without Retry, and after a restart it may be sent by itself or wait for Retry. It must have its first ID, arrive once and be in one row. A message counts as gone when no look at the open channel shows it for 15 seconds after the start and the relay sees no try. If it still comes later, it must come only once, and the report says that it did.

With `--managed`, Jo's part is again a native client's. That is no app: the bench itself keeps the message for it, also over the restart, and sends it again with the ID of its first try. So it shows the server and the client library, and never counts as an app that meets these two or does not.

`lostSends` in the report has every try of each message that was lost, with its ID and the server's number.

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

The desktop app runs with debug builds of its networking helper and Groups client, from the same pinned commits. Only a debug build takes a Plus without a certificate and a root certificate of one's own. The helper keeps its made-up key as a plain file in the run's folder. Neither app is pointed at the real Mousse Plus. The desktop's networking helper is told only the stand-in's address, and the phone's page must hold that address before the bench starts the sign-in. Also, before the phone app is installed, Android is set to look names up only at a private DNS server that does not exist, and the bench checks that every network of the phone has taken this.

## The joint check

`joint` pairs the phone with the desktop and runs the phone's own joint scenarios, which live in mousse-client's
`scripts/joint-check`, against one plain Spaces server. No recovery service (keeper or witness), no Mousse Plus and
no account are used.

```sh
node scripts/groups-bench.mjs joint --phone ../mousse-client                    # pair-and-talk, then every scenario
node scripts/groups-bench.mjs joint --phone ../mousse-client --only pair-and-talk
node scripts/groups-bench.mjs joint --phone ../mousse-client --only private-start,private-restart  # several, in that order
```

Mina has the desktop app and owns the Group `Tide joint`, with her bot `Helper`. Jo has the phone app. Bea and Cy have
the native client, without an app around it.

Mina makes the Group in the desktop app's own dialog ("selfhost your spaces"), with the setup link and code the server
writes when it is started to pair with its creator. So the desktop's own Groups client makes it, and its first record
makes it a Group of one server with no keeper. A Group made with the server's command line has no such record.
No app can admit somebody to a private server by their key, so Jo's phone, Bea, Cy and the bot are admitted with the
server's command line while the server is stopped. Those changes are signed by Mina's owner key, read from her own
client's files while it is stopped too.

1. **Pairing.** This is real, through the desktop's own calls. `netEngine.invite` makes a Pair with IP invitation. The
   phone types its address and code. `netEngine.approve` then gives Full access. The desktop app runs the debug
   networking helper with Mousse Plus turned off (`MOUSSE_NET_PLUS_URL=off`). The phone reaches the desktop, and the
   server too, only through fault proxies (mousse-client `scripts/joint-check/fault-proxy.mjs`), which can hold, drop
   or cut what passes. The desktop's own record (`deviceAccess.list`) has to say Full.
2. **`pair-and-talk`**, what works today:
   - Jo opens the Group on the phone and writes, and Mina reads it on the desktop and answers. The server's files must
     hold each message once, in order, under its sender.
   - A Group change on the desktop (`groups.roles.save`) is refused while no confirmation is armed. It goes through once
     one is armed, and the server's files say which.
   - Full access is taken away and given back (`deviceAccess.set`), as the desktop's record says.
3. **The phone's scenarios:** adding a bot of one's own, private conversations, a bot owner's OK. Each one runs only when
   everything it uses is offered:
   - by the desktop: the calls a phone may make of it, as `src/shared/bridge/phoneGroups.ts` or `src/shared/bridge/routed.ts` declare them at the tested commit. The personal bot routes are offered only to a phone of the bot's owner, so those scenarios also need Jo's phone to be Mina's device (see below);
   - by the Group: `groups.features`, as Bea's client reads it;
   - by the bench: a part of the world it can do.
   A scenario that lacks one of these is not run. It ends as **not offered yet**, with each missing call or part named.
   That never counts as passed: the run then ends with status 1, and `unmet` and `scenarios` in the report list them.

### What is simulated

| | In a joint run |
| --- | --- |
| The desktop's system confirmation of a Group change (Touch ID, or the dialog in `src/main/ipc/groupConsent.ts`) | **Simulated** in the bench's entry (`desktop-main.mjs`, `consent.mjs`). Cancel stays the answer. Confirm goes only to that dialog, only when a step armed it, and only once. Every answer is logged as `SIMULATED system confirmation (bench stand-in, not Touch ID)` and counted in `consent`. The app is unchanged and has no bypass. A pass is never evidence of real OS authentication |
| The phone's own system check on an OK | Real on an emulator with a screen-lock PIN, which the phone half can set and type. Without one, the app approves by itself. The report says which applied (`phoneConfirmation`) |
| The phone's device key | In the emulator's Keystore, which has no secure hardware behind it |
| Pairing, the Group, the server, the members' clients | Real |

### What it does not do yet

- **Jo is a member of their own, not one of Mina's devices.** The server's command line can add a member but not a
  device to one, and the phone app cannot ask to join as one. Adding a bot of one's own needs the phone to be the bot
  owner's device, so those scenarios can't pass on this setup even once the routes are wired.
- **Taking a member out** (`admin.removeMember`). No client offers it at the pinned commits, and the server's command
  line works only while the server is stopped.
- **Taking a bot right away** (`admin.takeRight`), how often a bot's action ran, and changing its card: the bench has none
  of these yet.
- The scenarios run one after the other on one phone, with no reset of the app between them.

### Prepare and resources

Everything in [Prepare](#prepare), plus the debug networking helper that pairs with the phone:

```sh
npm ci                                                # here, and in the mousse-client checkout
node scripts/groups-bench.mjs prepare --phone ../mousse-client
node scripts/groups-bench.mjs prepare --only managed
```

The mousse-client checkout must have `scripts/joint-check` and pin the same Spaces and Net commits as this one. A run
needs the free space listed under Prepare. It takes about 8 GB of memory while the emulator, the desktop app, the server
and two clients run together. `pair-and-talk` alone takes a few minutes. A run with every scenario has a limit of 50
minutes, as two of them wait out a ten-minute deadline.

## Under load

`load` measures [section 7 of the plan](plans/groups-where-teams-work.md#7-scale-that-holds-up-on-day-one) as far as one server on one computer can show it. There is no app in it, and neither Electron nor Android is needed. All people are native clients in one program (`scripts/groups-bench/load-client`), which uses the same client library as the apps.

There are 50 Groups with 100 listening members and one more who writes. Everybody has their own connection. One Group starts with 100,000 signed messages in its channel.

| Part | Time | The busy Group | The quiet Group |
|---|---|---|---|
| Before | 2 min | Listens | One message a second |
| Together | 30 min | 20 messages a second. After every hundredth, one member loses the connection for 80 ms and catches up. They take turns: 359 reconnects of 100 members | One message a second. Half of them are due at the same moment as a busy one, the others 25 ms later |
| After | 2 min | Listens | One message a second |

At the end each of the other 48 Groups gets one message. That makes 38,088 messages and 3,808,800 copies.

The server gets four processor cores and 8 GiB of addresses. The clients get four other cores, and those of the quiet Group four more, so that the quiet Group does not wait for the other clients. The bench takes them from the processors it may use itself (`taskset` narrows that), one from each core. With fewer than 12 cores it does not run; `--smoke` makes do with three.

### What has to hold

- **Every copy arrives once, in order and in its Group.** Each client checks the number, sender and words of every message as it comes, and goes on listening for two seconds after the last. The first thing that is wrong ends the run. Afterwards the bench counts what all of them wrote down.
- **The server's files hold the same.** The bench stops the server and reads them itself, as after every other run: each signature, sender, number and ID, also of the 100,000 earlier messages.
- **A member of one Group is refused in another.** The server has to say "access denied". Any other error, such as a busy or missing server, fails the run: it says nothing about who may come in.
- **The measurement is the plan's.** The bench works out again when every message was due: the speed of the busy Group, where each part begins, and which quiet messages belong between two busy ones. It also refuses times that cannot be, such as a copy that arrived before it was sent or while its member was away. A run like that fails, and none of its figures counts for a target. A slow server does not look like this: it makes messages late, and never changes when they were due.
- **95 of 100 messages reach everyone within 300 ms**, in the busy Group, in the quiet one before, beside and after it, and in the other 48 together. Those send one message each, so they count as one sample of 48 messages, not one by one. A message's time runs from the moment it was due until the last of the 100 members has it, also when that member is just coming back. It does not start when the message was sent: a server that keeps its sender waiting would then look fast.
- **The server runs until the bench stops it.** If its program ends before that, the run fails, even when every message has arrived.
- **The clients keep their schedule.** If a busy or quiet message starts more than a second late, the load was less than the run says.

If a target is missed, the run fails with status 1 and still reports every figure. The target is not changed to fit.

### What the report has

- `figures`: for each Group and part, the time until everyone had a message and until the server confirmed it (the middle one, 95 and 99 of 100, and the slowest), how many messages and copies were late, and how late the clients began. `reconnects` tells how many devices came back and how often, how long they were away, and how often the one that came back was the last to have a message. `quietBesideBusy` compares quiet messages sent together with a busy one to those sent between two.
- `resources`: the processor time, memory, threads and open files of the server and the clients, read every two seconds, and what other programs did on the server's cores meanwhile.
- `phases`: when each part began, against the plan, and how many readings of the computer fall in it. No part may begin early.
- `targets`: every target of section 7 as `met`, `missed` or `not established`, and why.
- `messages.jsonl` has the arrival of every copy, in microseconds after its message was due. `listeners.jsonl`, `rejoins.jsonl`, `phases.jsonl` and `resources.jsonl` have the rest. All figures come from these files.

`load --smoke` does the same with 5 Groups of 20 for 20 seconds, to see that everything works. It fails for the same reasons, but establishes no target.

### What it cannot say

These stay `not established` in every report:

- **4 cores and 8 GB.** The cores belong to a larger computer that others use at the same time. The other half of each core is free for them. The limit of 8 GiB is on addresses, which is not a computer with 8 GB of memory.
- **That a quiet Group does not notice a busy one.** The plan gives no number for it. The figures can show an influence, but not rule one out.
- **Encrypted messages.** Groups have none yet. The messages are signed and go over TLS.
- **Files going through**, a Group of 5 against one of 100, and a second server.
- **What a person sees**: opening a Group from the device's own copy, and creating one. The Groups are written into the server's files before it starts.

Everything is on loopback. The server's files are in the temporary folder, which is often memory (`filesInMemory` in the report): then a real disk's delay is missing. Two load runs at once use the same cores and slow each other, and so may anything else that runs. `othersOnServerCores` tells how much that was. Nothing here is about a private server on another computer, about Mousse Plus or about a real network.

## How long the app takes

`requests` measures the desktop app with the server 35 and 200 ms away (there and back). `--delay <ms>` takes one distance of your choice. Jo has the desktop app and Mina a native client, on a private server. Jo opens the first channel right after the app started, then a second one, and each writes one message to the other. Then the app starts again, and Jo presses a channel they never opened as soon as the app has asked for its live updates. That is the worst moment: its client answers nothing else until they are set up. How far it was then is in the requests of that action (`groups.watch`).

For each of the five it prints the times from the press, and which requests the app made until it asked for nothing more. `messages` is the first one on screen. `details` is when what was read about the channel is there, so it can be opened from its name. `readers` is the line above the messages that says who can read them. `report.json` also has every request with its time (`requests`) and every line the header showed (`header`). A request's `ms` is the time between the app and its Groups client, so it starts when the client gets the request, not while it waits its turn in the app.

At 35 ms it takes about half a minute, and both distances about one (31 December 2026). It measures and does not judge: it fails only when something does not come at all. Compare runs on the same computer, one after the other, and several of each.

- The two distances run side by side, each in a network of its own (`unshare`) whose loopback has the delay (`tc netem`). Nothing outside is slowed down, and no administrator is needed.
- A small program stands in the place of the app's Groups client, passes everything on to the real one and notes names, times and sizes (`scripts/groups-bench/request-log.mjs`), never what is in them.
- The delay is also on the way of anything else in the app that uses loopback.

It needs `prepare --only desktop,server`, and `ip` and `tc` (iproute2) besides [what the keyring needs](#the-keyring).

## Without a server

`scripts/groups-bench/world.mjs` holds made-up Groups in memory and answers each call about messages as their server would. The tests around Groups and the preview of its screens read from it. `scripts/groups-bench/client-standin.mjs` puts it behind the pipe of the Groups client, so the built app runs with made-up people and no server:

1. `writeStandIn(path)` writes the program, and `Desktop.replaceClient(path)` has the app start it instead of the real client.
2. `placeWorld(folder, world, me)` puts the Groups in the profile, and says who the person at the app is.
3. `tellStandIn(folder, who, where, op, input)` lets somebody else write, react, edit or read while the app runs.

This shows what the app does with an answer. It says nothing of the server or the real client: they may answer otherwise.

## Prepare

Once, and again whenever an app or a pin changed. A run refuses builds that changed since they were prepared. It also refuses a desktop app, server and phone app that are not all made of the Spaces and Net commits this checkout pins, which can happen when parts are built one at a time.

You need:

- Linux on x86-64 with KVM (`/dev/kvm`), `openssl`, `setpriv` (util-linux) and Rust.
- `ksecretd` (package `kwallet6`), `dbus-daemon`, `dbus-send` and `python3`, all in `/usr/bin`, for [the keyring of the run](#the-keyring).
- An Android SDK with platform tools 37 or newer, the emulator, build tools, an NDK, a platform and one x86-64 virtual device (AVD). Set `ANDROID_HOME` if it is not in `~/Android/Sdk`. The bench was made with Android 15.
- JDK 21, named by `JAVA_HOME`, and its debug key in `~/.android/debug.keystore`. Any Android debug build makes that key.
- A checkout of [mousse-client](https://github.com/mousse-agent/mousse-client) with the same Spaces and Net pins as this one.
- 20 GB free where this checkout and your home folder are, and 8 GB in the temporary folder. `prepare` and `run` both check.

```sh
npm ci                                  # here, and in the mousse-client checkout
node scripts/groups-bench.mjs prepare --phone ../mousse-client
```

This builds the desktop app in this checkout's `out/`, the phone app in its own checkout, and the server and native client from the pinned Spaces commit. The results and their logs are in `.mousse-dev/groups-bench/builds`. `--only desktop` builds one part again. A managed run also needs `prepare --only managed`, after the desktop part: two debug builds, with the networking helper from the mousse-net commit in `native/net-helper/ENGINE_COMMIT`. The Spaces sources come from GitHub; `MOUSSE_SPACES_REPO` and `MOUSSE_NET_REPO` can name local repositories.

A load run needs only Rust, `openssl`, util-linux, 12 processor cores (three for `--smoke`) and the free space above, and nothing from the list for the apps:

```sh
node scripts/groups-bench.mjs prepare --only server,load
```

`prepare` for the apps also makes a small test APK (`scripts/groups-bench/keymaker`). The phone app cannot make its own key for a private server yet, so this makes one inside the app's Android Keystore and says its public half.

## Read the result

Each run leaves a folder in `.mousse-dev/groups-bench/runs`, named after its time and run:

- `report.json`: `server` (`private` or `managed`), `result` (`passed`, `failed` or `not run`), `problem`, the tested revisions with their hashes and the Spaces and Net commits in them, every step with its time and what was seen, and the server's record at the last reading. `cleanedUp` is `true`, or says what could not be taken down; a run like that never passes. In a revision, `changed` means the checkout had uncommitted files.
- With `--sends`, `report.json` also has `messages` (how many were written), `arrived` (how many the server has at the end) and `unmet` ([what the apps have to meet](#what-the-apps-have-to-meet)). To tell an app's miss from anything else that went wrong: `arrived` is a number only when the scenario ran to its end. If `problem` then speaks of `unmet`, all other checks held. If `arrived` is empty, `problem` is what ended the run, and `unmet` has only what was found before.
- Pictures of both screens before the restart, while the server is away and at the end, or at the moment a check failed.
- The logs of the server, the desktop app and the emulator, or of the server and the clients. Keys, long secrets and your home folder's path are taken out.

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

Under load there are two, each also with `--smoke`:

- `load --fault stalls`: the server stands still for 0.6 s in the middle of every 2 s while the busy Group sends. The times have to give it away.
- `load --fault stray`: a message with the quiet Group's words is written in a third Group. The clients of that Group have to give it away.

If no check notices the fault, the run fails and says that. An app that does not meet a requirement does not count as noticing it.

## What it leaves alone

Every run with the apps has its own temporary folder, server, keys, ports, Mousse home and emulator. A load run has the first four, and takes down its two programs in the same way. Your own Mousse, its profiles and other emulators are not touched. The desktop app runs without a display. Its window and its service find no name of the internet, so they ask nobody for new versions. That is about names and is no firewall: a connection to a bare address would go through, and other programs are not covered. The emulator's own Android goes online like any phone.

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
- **The screens are looked at now and then**, not all the time: a few times a second on the desktop, and about once a second or slower on the phone. So a message that is there twice only between two looks is not found. When a screen is checked it has up to 30 seconds to get right, and what was wrong before that is not reported, except a message that is there twice while its answer is lost.
- The phone is read through Android's accessibility tree, which says what is on the screen and not how it looks. The bench reads a message without an answer as the last row there, where the app puts it today. Should a later app put it elsewhere, the reading has to follow.
- The phone app is ended by Android's own `force-stop`, and the desktop app by a signal to end. Both have had their message for a moment by then. An end in the middle of writing, a power cut or a full disk is not tried.
- Lost messages are lost at once, with their connection. One that hangs until the app's time is up is not tried, and neither is a loss in anything but sending: making a Group, joining, reading.
- Load is measured without the apps ([what that cannot say](#what-it-cannot-say)).
