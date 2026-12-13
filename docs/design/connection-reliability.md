# Connection reliability: no more "<computer> is busy"

Status: draft, revision 3. Revised after two independent reviews (section 9 answers each finding). Code references are checked against `master` at `24782eec5`. Helper references are against mousse-net `473ff582b`, pinned in `native/net-helper/ENGINE_COMMIT`. Phone references are against mousse-client `e87f11f`. Nothing here is built yet.

## Summary

Your computers talk to each other over one connection per pair. Each connection has 32 places for things that are open at the same time. Some of those things are quick, like sending a message, answering an approval or checking a thread's status. Others stay open for a long time: a thread you looked at, a terminal, the lists of threads and projects. The helper program that carries the connections has a second limit of 128 places across all your computers. Bots have their own 16 places per connection, with nothing kept for quick bot actions.

Today the long-lived things can fill the places and keep them for up to ten minutes after you stop looking at them. A quick action that then needs a place is either refused, or waits a short time and gives up with "<computer> is busy". When the helper itself refuses, the app even reports "offline". Opening a thread is treated as a big read, so only two can run at once. Approvals have it worst: they are never retried, they wait behind any earlier message to the same thread, and the screen either says "Couldn't send your decision" without a reason or says nothing at all.

Nothing closes an old, unused stream to make room for a quick action. Several parts of the app each count places their own way, and the part that refuses cannot close anything. A second cause is the background service doing one long job (hashing, building a snapshot, signing) while every other request waits behind it; #3090 was one case of that. Sleep and wake add a third: deadlines measured on the wall clock go wrong across a sleep.

The plan, in the order it ships:

1. **Say what really happened.** Busy, offline and "didn't answer" stay separate all the way to the screen, including when the helper is the one refusing.
2. **Count, then test.** Live numbers for every limit, and tests that fail today, before any limit is loosened.
3. **Approvals and answers.** Retry quietly when the request never reached the other computer. Never wait behind an earlier message. Always show the real reason on every approval screen.
4. **Keep room for quick actions in the helper itself.** Long-lived streams can never take the last places, for apps and for bots, per connection and across all devices. The 8 places kept today stay.
5. **Opening a thread is a quick action**, not a big read, and works even when every live feed is taken.
6. **Make room ahead of time.** Pause the oldest background feeds before the places run out, so quick actions don't wait for anything to close. This applies only to devices that understand a paused feed.
7. **Recover cleanly after a wake** or a change of network path.
8. **Keep heavy work off the service's main thread**, without weakening what protects your data after a crash.
9. **Show the numbers** on the Devices page and to bots.

Section 7 lists 19 small PRs. Each one can merge on its own.

## 1. The problem

**Who cannot do what.** A person with several paired computers clicks a thread, sends a message, answers an approval or opens the Browser view on another computer. The answer is "<computer> is busy. Try again in a moment.", or "Couldn't send your decision. Try again." on an approval card (seen at about 19:58 on 13 December from a laptop). Sometimes it lasts for minutes (#3091: about 15 minutes after a laptop woke up). Retrying does not help, and nothing on screen says why.

**The flows that must work.**

- Open a thread that lives on another computer. Its transcript shows within a second or two, even when many other threads and terminals are open there, from this device or from others.
- Send a message, steer, stop, answer a question, approve or deny a request, or message a bot there. It goes through, quietly retried if needed, or says plainly why not (offline, no access, needs update, already answered).
- Wake a laptop from sleep. Within seconds, the other computers show the right state and calls work. No call fails because of the sleep itself.
- Switch networks (Wi-Fi to tethering, VPN on or off). Calls in flight finish or are recovered by their request id. New calls use the new path.
- Leave ten threads and four terminals open on another computer all day, on two devices at once, one of them a phone. User actions still go through.
- When something really is overloaded, the person sees which limit was hit, and it clears on its own within seconds.

**Rules that must hold.** Each one can be checked.

1. A user action is never refused because long-lived streams hold the places, at any layer. The layers are: the helper's per-connection and per-endpoint limits (app and bot rooms), the app's pools, the hub's attach rooms, the owner's per-device quotas, the large-read cap and the reader's caps. User actions are: open a thread (its first page included), send, steer, stop, queue, answer a question, approve or deny, dismiss, grant bot access, message a bot, and a status check for a thread on screen.
2. A long-lived stream can be paused to make room only if its reader has said it understands pausing. A paused reader keeps its last state and reopens only when needed, with no timed retry. Tunnels that carry live data, and every client that has not said it understands pausing, are never paused for room.
3. Every limit a client can reach fits inside the limit of the layer below it, counted end to end, including old paths and paths still being prepared.
4. A place is given back exactly once: when its work stops (not only when its caller gives up), when the path it was on is replaced, or when the connection closes.
5. No single job holds the service's main thread for more than 50 ms. Anything longer runs in a worker or in slices.
6. Time spent asleep is never counted as waiting, and time already spent awake is never handed back by a retry.
7. Busy, offline, "didn't answer" and "may have happened" keep their kinds all the way to the window, on every approval screen too.
8. Anything that moves work off the main thread keeps the same durability and the same per-device access checks.
9. A retry repeats a request only when the first try is known not to have run, or with the same request id so the owner can answer it once.
10. Each refusal names its limit and side. The live numbers can be read only by devices allowed to see them.

**What is fixed and what is free.**

- Fixed: compatibility with phones (mousse-client and older mousse-mobile builds) and older desktops for at least one release; the execution ledger's durability (`synchronous=FULL`); the synchronous `NetDatabase` API used by 576 transaction call sites; pairing, identity and the routed call API (`RoutedClient.call`, `callBot`, `openStream`).
- Free: every internal counter, the idle timers, how the service schedules its own work, and the helper's admission rules. A coordinated mousse-net change is allowed, as long as new wire codes are gated on the negotiated wire version.
- Platforms: Windows, macOS, Linux and the phone app. Tests never need a display (no Xvfb; see section 6).
- Out of scope: relay capacity and pricing, and the v1 `net/sync` links, which are not on the engine call path.

## 2. Every way a call can fail as busy or time out today

"Proven" means a log, a profile or a repro showed it happen. "Theory" means the code allows it but nobody has caught it.

### 2.1 Stream places (the main cause of "busy")

Several layers count stream places. None of them tells the others when it is full.

| # | Where | Limit | Counts | What happens when full | Status |
|---|---|---|---|---|---|
| P0 | mousse-net `crates/mousse-net-io/src/limits.rs:62-72`, `conn.rs:2087-2102`, `admission.rs:13-15` | App: 32 per connection and **128 per endpoint**. Bots: 16 per connection, 64 per endpoint. Across all connections and both directions | Everything the helper carries. A stream keeps its permit until both halves are finished | An incoming stream over a limit is reset **before the app is told**. A local open over a limit gets the reply `stream_limit` (`crates/mousse-helper/src/app/mod.rs:2084-2088`), which the app reports as offline (K4). Two opens in opposite directions at 31 can both hit a full peer | Theory, from the code. Not visible to the app today |
| P1 | `src/mms/netEngine/helper/connections.ts:217` `SlotPool`, `:239` `ConnectionSlots` | `appStreamsPerConnection` 32 (`limits.ts:311`) | App streams on one connection. A both-ways connection and its reverse view share one pool (`:338`, `:625`); an older path has its own | Its own open waits `refusedStreamWaitMs` 2 s for one try (`:358`), then the exchange retries on the same connection for up to `busyRetryMs` 30 s (`session/client.ts:552-582`). An incoming open is refused at once (`:383`). **No eviction** | Proven as the only thing that produced busy in the #3091 repro (thread c2db1908). A stalled service alone did not |
| P2 | same, `:214`, `:225`, `:233` | `appCallReserve` 8 (#3098): the `LONG_LIVED` labels `mousse.sub` and `mousse.tunnel` stop at 24 | App side only. The helper doesn't know about it | A 25th long-lived stream waits, then fails | Fact. Long calls (blob, put, `runs.wait`, 10-minute Git calls) count as calls and can use up the 8 |
| P2b | `connections.ts:251` | `botStreamsPerConnection` 16, **no reserve** | `mousse.botsub` and `mousse.botview` (long-lived) share it with `mousse.botrpc` | Long-lived bot streams can fill all 16 and block a bot message or a bot approval | Theory |
| P3 | `src/mms/bridge/remote/privateStreams.ts:73-92`, `ThreadStreamAdapter.ts:635-709` | Per reading device: 16 threads, 16 terminals, 1 lists, 1 channel (34). 32 thread streams over all devices. 96 per room. Bots have their own room | **Logical opens on the owner, pending ones included**, not transport places | Closes unread thread streams first, then the device's own oldest-opened read thread. Under room pressure it may close threads to make room for other kinds. A 17th terminal is refused | Fact. 34 per device is more than the 32 transport places it rides on |
| P4 | `src/mms/bridge/hub/service.ts:1238-1260` | Attach rooms: 8 channel, 16 terminal and lists, 32 others | This computer's attachments | Refuses before any stream opens | Theory |
| P5 | `src/mms/bridge/routed/attachedThreads.ts:21` (16 per computer, 32 total), `makeRoom` `:284` | Reader-side thread streams | | Closes the least recently used, unfocused first, **only when another thread stream opens** | Fact: a short call that needs a place never triggers it |
| P6 | `attachedThreads.ts:20` `IDLE_MS`, `touch` `:298` | 10 minutes | A thread out of view keeps its stream and its places | | Lead for #3091, not proven |
| P7 | `src/shared/bridge/routed.ts:1277-1292` `ROUTED_LARGE_READS`, cap 2; `connections.ts:28-34` `classOf` | **`thread.snapshot` is a large read**, even `{ transcript: false }` (`attachedThreads.ts:823`) | Per target on the caller (`RoutedClient.ts:359`) and per device on the owner (`OwnerRoutes.ts:795`) | Opening a thread queues behind `git.diff` or `files.read`, is capped at two, and is sent as `bulk` | Fact |
| P8 | `src/mms/bridge/routed/attachedTerminals.ts:224-227`, `:279-309` | Desktop terminal reader | | Any stream end starts `reconcile()` with up to 3 retries, so a closed terminal stream is reopened at once | Fact |

**Stream classes today.** The helper channel marks each stream `interactive` or `bulk` (`appChannel.ts:21`, `:228`), and that class decides data and credit priority in the helper (`budget.rs`, `appChannel.ts:373`). `mousse.sub` (thread, terminal and lists feeds) is `interactive`, on desktops and phones alike. `thread.snapshot` is `bulk`. So the class cannot be used to keep room for user actions. The label can: `LONG_LIVED` is already keyed on label.

**Why the eviction that exists does not help a quick action.** P3 and P5 evict, but only when another stream of their own kind opens, and each against its own count. Neither hears that P0 or P1 is full. P1 knows how many places are held but not which screen a stream belongs to. P0 refuses before the app sees the open at all. Terminals and tunnels have no eviction anywhere.

### 2.2 Other busy refusals on the call path

| # | Where | Limit | Behaviour | Status |
|---|---|---|---|---|
| B1 | `src/mms/bridge/hub/service.ts:759`, `:977` | `maxActiveRequests` 32, hub requests only (not every routed call) | Refuses at once | Theory |
| B2 | `hub/service.ts:344`, `:1444`; `hub/inputs.ts:355` | 64 listeners, 64 owner attachments, 8 inputs | Refuses at once with plain `rate_limited` (no limit named) | Theory |
| B3 | `src/mms/bridge/routed/RoutedClient.ts:677-725` | Large reads per target, caller side (P7) | Queues. When one read comes back busy, the waiters are drained with that error (`:719-725`) | Theory |
| B4 | `src/mms/bridge/routed/OwnerRoutes.ts:1066`, entered `:796`, left `:1017` | Large reads per device, owner side (P7) | Refuses at once. The count is released when the handler finishes. Reads are ephemeral: they are not tracked in `rpcDispatcher.running` (`src/mms/net/sync/rpcDispatcher.ts:208-214`), so `rpc.cancel` does nothing for them (`:376-383`). A caller that gives up only resets its stream (`session/client.ts:510-523`), and the owner's handler runs on (`session/host.ts:338-348`) | Theory, plausible |
| B5 | `OwnerRoutes.ts:806-812` | One large staged save per device | Refuses. It's a write, so it's never retried | Theory |
| B6 | `session/client.ts:491`, `:563-582` | `busyRetryMs` 30 s, backoff 50 ms to 1 s | Reopens a refused stream on the connection captured at the start (`const on = this.current`), even after a path switch moved `current` | Proven mechanism (#3098 tests) |
| B7 | `RoutedClient.ts:893-913` | Read retries 250 ms to 4 s | Reads retry with a new id. **Writes never retry, approvals and answers included** | Proven mechanism |
| B8 | `src/mms/netEngine/helper/appChannel.ts:203-211` | `appControlQueueBytes` 4 MiB and the 15 s `appRequestDeadlineMs`, whole helper | Refuses at once | Theory |
| B9 | `src/mms/bridge/remote/RemoteApi.ts:229-231`, `:335-337` | 64 runs, one per thread, a steer queue of 32 or 128 KiB | Refuses at once (older `bridge.dispatch` path) | Theory |
| B10 | `src/mms/net/store/streams.ts:440`, `:511`; `blobs.ts:62` | 32 snapshot readers per process, 8 incomplete stages, 8 pending uploads | Refuses at once | Theory |

### 2.3 Approvals and answers

| # | Where | What | Status |
|---|---|---|---|
| A1 | `src/renderer/components/bots/BotThreadApprovals.tsx:109-127` | The card catches every failure and shows "Couldn't send your decision. Try again." The kind (busy, offline, didn't answer, no access) is dropped, and nothing logs it | Fact. The 19:58 failure's kind is unknown for this reason |
| A2 | `src/renderer/hooks/usePermissionRequests.ts:128-131` | A failed answer is caught and the card is reset with **no message at all**. Other approval screens: `ChatWorkspace.tsx:81-82`, `quickChatStore.ts:369`, `BotPermissionDecision.tsx:15` (`bots.grant`), and the phone | Fact |
| A3 | `RoutedClient.ts:55` `ORDERED_SENDS` | `orchestrator.answerQuestions` waits until any earlier send, steer or queue to the same thread is answered. Its own images are staged by the answer call itself (`RoutedClient.ts:329-337`), so the wait protects nothing, and a queued send can stall the very turn that waits for the answer | Fact. Whether it caused the 19:58 failure is theory |
| A4 | `src/mms/bridge/routed/ThreadRouter.ts:86` `REQUEST_ID_IS_IDEM` | Only `orchestrator.send` and `queue.enqueue` keep their id across retries. A repeated answer or dismissal gets a new id | Fact |
| A5 | `OwnerRoutes.ts:980-1011`, `rpcDispatcher.ts:223-237`, `:329-337` | When an owner-side limit refuses a durable call **after** the ledger admitted it, the refusal is stored as the call's completed result, or the row is marked uncertain. A retry with the same id then gets the same refusal back forever | Fact, from the code |

### 2.4 Failures that come out as the wrong kind

| # | Where | What | Status |
|---|---|---|---|
| K1 | `connections.ts:356` `stream.failed(code)`, then `session/client.ts:584` `linkLost` (`:628-639`) | A full control queue (B8), the 15 s `appRequestDeadlineMs` on `stream.open`, a reset with reason `cancelled`, or any other helper error ends as `peer_offline`. `RoutedClient` may then wait up to 30 s for a link that never went away. Explicit wire errors (`:593`, `:729`) keep their kind | Theory, from the code |
| K2 | `session/client.ts:717` (path-switch prepare) | A refused open during a path switch fails the switch as `peer_offline`, and the old path stays | Theory |
| K3 | `session/client.ts:830` | A refused subscription fails with `rate_limited`, names no limit and is not retried there | Fact. `attachedThreads.ts:380` retries later (`retrySoon`, `:342`) |
| K4 | mousse-net `app/mod.rs:2084-2088`, `appChannel.ts:560-566`, `src/shared/net/errors.ts` | The helper's local `stream_limit` reply is not a known code, so it becomes `internal`, then `peer_offline`. The caller waits for a reconnect and no `[busy]` line is written | Fact, from the code |
| K5 | mousse-net `crates/mousse-net-core/src/mux/frame.rs:317-328` | An unknown reset code decodes as `InternalError`, which older peers treat as offline. Any new reset code must be gated on the wire version | Fact |

### 2.5 The service's main thread

Every remote call is answered on the service's main event loop. There is no priority between methods and no per-method cap; `dispatchOwnedMethod` (`src/mms/protocol/handlers.ts:2583`) is a plain switch. Any long synchronous job delays every answer.

| # | Where | Cost grows with | How often | Status |
|---|---|---|---|---|
| M1 | `transcriptMark`, was in `handlers.ts` | Transcript size | Every status check | **Proven** (#3090). Fixed in #3096: now a revision plus queue state (`handlers.ts:3261`, `OrchestratorService.ts:13097-13105`) |
| M2 | `ThreadStreamAdapter.ts:1142` `buildSnapshot`, `:1180` sha256, `:763` first snapshot on open, `:1166` refresh | Transcript size | Each stream open, and a refresh when one event is over 48 KiB (`:900`) | **Proven** before 09445b462 (3-5 s). Storing is now sliced (`:255`); building, encoding and hashing are not |
| M3 | `ThreadStreamAdapter.ts:1018-1075`, `src/mms/net/identity/crypto.ts:56`, `NetIdentityService.ts:336-339`, `:532` | Records | A roster check per batch. Per record: an Ed25519 sign with the key parsed each time, a hash and a verify | Theory |
| M4 | `src/mms/bridge/remote/MmsListsSource.ts:368-409` | Threads and reading computers | On each change: rebuild, stringify and hash. Watchers of one source share a build (`:321-325`). **Lists are filtered per reader** (bots, launchers; `:479-529`) | Theory |
| M5 | `src/mms/bridge/routed/listRows.ts:350-361`, `mergedLists.ts:77`, `:1183` | Threads | Fitting the cache: several stringifies of a large snapshot | Theory |
| M6 | `OwnerRoutes.ts:1468`, `rpcDispatcher.ts:208-213`, `:261`, `:281`, `pages.ts:37` | Reply size | Each routed reply: up to 2-3 full encodes, depending on path and paging | Theory |
| M7 | `src/mms/net/store/database.ts:68-116`, `:433` | Writes | `node:sqlite` on the main thread, `synchronous=FULL`, `busy_timeout=5000`. The synchronous API is used by 576 `transaction()` call sites, and `onTerminalCommit` callbacks run inside the transaction (`rpcDispatcher.ts:282-305`, `executions.ts:79-107`) | Theory. Cost not measured. FULL is **required**: the ledger records admission before side effects and settlement before the reply |
| M8 | `database.ts:345-392` VACUUM | Database size | Only when its conditions are met | Proven by its own measurement (seconds at 128 MiB) |
| M9 | `handlers.ts:6825-6842` `threads.inventory` | Threads | Sync `existsSync`, `lstatSync` and `readFileSync` per record per call | Theory |
| M10 | `src/mms/data/threadDb/threadDbClient.ts:73`, `:434` | The writer worker's queue | A sync save blocks with `Atomics.wait` behind any queued background commit | Theory |
| M11 | `src/mms/data/threadRecords.ts:89-97` | Threads | Each receipt release and cleanup | Proven earlier, now cached |
| M12 | `git/gitPolicy.ts:153`, `git/workingTreeStatus.ts:54`, `actions/snapshots.ts:278` | Repo size | Checkpoints and policy checks | Measured inside turns only |

A stalled main thread alone did not produce "busy" in the #3091 repro. It makes calls slow, and slow calls hold their places longer, which fills P1 sooner. The M rows are also #2118 (the service freezing for a minute and being replaced).

### 2.6 Sleep, wake and path switches

| # | Where | What | Status |
|---|---|---|---|
| W1 | `session/client.ts:492-569`; `transports/tailscale.ts:187-191`, `pairing.ts:2325-2329`, `helper/supervisor.ts:137` | Deadlines mix `Date.now()` with timers that skip suspend time on Linux. A call that spans a sleep can find no time left on its first refusal after wake, and fail busy at once | Theory, from the code |
| W2 | `netEngine/sessions.ts:119-126`, `session/client.ts:403-425`, `:738-748` | On a path switch, subscriptions move to the new path. The old path drains until its calls finish or `pathDrainMs` (25 minutes) passes. Calls pinned to it keep its places, in its own pool. Unread refused opens retry on the old path too (B6) | Fact. Whether an old path holding places explains #3091 is not shown |
| W3 | `connections.ts:414-430`, `session/client.ts:126-128` | `close` clears waiters and tells listeners; `down` drops every stream | Fact |
| W4 | `docs/plans/online-status.md:71` | A connection the other side lost while asleep looks open here until the transport's idle timeout | Known gap |
| W5 | `src/main/windowResume.ts:117-118`; mousse-net `crates/mousse-helper/src/app/changes.rs:148-186` | `powerMonitor` runs only in the desktop app, and only reloads windows. A service run without a window (`mousse --cli service run`) has no wake signal. The helper sends the same `net.changed` event for a wake and for a network change | Fact |
| W6 | `src/shared/net/busy.ts:36-51` | A long run of refusals only produces throttled log lines; nothing resets | Fact |

### 2.7 Deadlines

Most calls default to 60 s. Git and publish calls get 10 minutes, and a routed call adds a 30 s reconnect window (`RoutedClient.ts:59-61`, `:142-151`, `:334-339`, `:582-605`). Staged uploads reset on progress (`uploadIdleMs`). An rpc `progress` message does not reset the exchange timer (`session/client.ts:588-594`). A slow but working call can time out the same way as a dead one.

### 2.8 The phone

The phone app is **mousse-client** (`com.ryspa.mousse.client`); older builds are mousse-mobile. mousse-client embeds the network library itself (`native/mousse-phone-net`, mousse-net `v1.4.2`), with no helper process. It sends `mousse.sub` as `interactive` (`src/net/engine/client.ts:360`, `:444`, `:559`). It fails at once on a refused stream, with no busy retry (`client.ts:501`), and keeps no places for calls. It reopens a thread whose stream ended, with backoff on `rate_limited` (`src/connection/computerSession.ts:623-636`, `:757-782`), and retries terminals (`src/connection/terminals.ts:495-511`). It has no notion of a paused feed.

### 2.9 What we can see today

- Stall watch (`src/cli/daemonStallWatch.ts:23-25`, `:51`): 2 s threshold, `[warn:stall]` lines with a stack, in `daemon.log` only. Nothing measures event loop delay.
- Busy lines (`src/shared/net/busy.ts`): one line per limit every 10 s, with held and waiting counts. They aren't split by kind, and nothing is logged for P0 or K4.
- Devices page: online state and the helper's ping time (`src/shared/netEngine/local.ts:354`, `src/renderer/components/netEngine/engineRows.ts:356-359`). The helper answers the ping, so it looks fine while the service is stuck. No place use or queue depth is shown.

## 3. What is wrong at the root

Places are a shared resource, but at least eight layers count them (P0 to P7), each on its own terms. The layers that refuse (P0, P1, P4, P7) cannot free anything. The layers that can free something (P3, P5) never hear that a lower layer is full. Quick actions have no protected path through all of them. Opening a thread is filed as a big read. Approvals are not retried, and some screens hide their failure. Every remote answer shares one main thread with heavy jobs, and deadlines measure wall-clock time, not progress. Each fix so far (#2482, #2486, #3098) tuned one of these numbers. None of them gave quick actions a guarantee from end to end.

## 4. Target design

### 4.1 Room for user actions, starting in the helper

The guarantee starts where the first refusal happens, in the helper, and holds at every layer above it. It is keyed on the **stream label**, not on the `interactive`/`bulk` class: the class sets data priority, and long-lived feeds are rightly `interactive`.

- **Per connection.** In the app room, the long-lived labels (`mousse.sub`, `mousse.tunnel`) can never take the last 8 of 32 places. The helper enforces this the same way the app does today (P2), so both sides agree. In the bot room, `mousse.botsub` and `mousse.botview` can never take the last 4 of 16, which are kept for `mousse.botrpc`.
- **Per endpoint.** Of the 128 app places across all connections, a fixed 32 can never be taken by long-lived labels. On top of that, each peer may hold at most a fixed number of long-lived streams across all its paths (current, old and preparing), so one device cannot fill the shared room. The same shape applies to the 64 bot places. These are fixed numbers, not a share per peer, so they cannot add up to more than the limit however many devices connect.
- **Opposite-direction races.** A non-long-lived open that finds only kept places left gets one, from either side.
- **Fairness across peers.** When several devices wait, the helper and the app pick round-robin per peer, oldest first within a peer.
- **Refusal scope.** A local refusal says its scope (`connection`, `endpoint`, `peer`) in the helper's JSON reply, which any app version can read. A new reset code for a remote refusal's scope is sent only to peers whose negotiated wire version knows it. Older peers keep getting `RefusedStream`.
- **Mixed versions.** Until every supported helper enforces the label rule, the app keeps its own reserve at 8 (P2). A phone, which has no helper, gets the same rule in `mousse-phone-net` (PR 9).

### 4.2 Opening a thread is a user action

- **`thread.snapshot` leaves the large-read list** when it is a status check or a bounded first page (`newest` set, or `transcript: false`). It is sent as a plain call, not `bulk`, and does not queue behind `git.diff` or `files.read`. Full transcript reads stay large reads.
- **A first view never fails for room.** An open needs a hub attach room (P4), an owner per-device quota (P3), the owner's thread total, a reader cap (P5) and a transport place. When a live feed cannot fit at any of those layers, the reader falls back to the bounded first page and shows the thread with "live updates paused". It does not end in busy. `AttachedThreads.snapshot` today rethrows `rate_limited` before reaching its whole-read fallback (`attachedThreads.ts:805-815`); that changes.
- **Owner-wide limits** count across all connections and devices. Each device keeps a fair share of feeds whatever it says about what is on screen, so a client that marks every feed visible cannot starve the others.
- **When every feed is in use** (for example two devices each showing 16 threads), new opens wait in an aged queue with a length cap per device and fall back to the first page.

### 4.3 Making room ahead of time (parking)

Making room at the moment a quick action needs it doesn't work well on this wire. A stream keeps its helper permit until both halves are finished, about one round trip after the close (mousse-net `admission.rs:13-15`, `conn.rs:1874-1880`). A reset frees the permit at once, but it overtakes and drops any end message queued before it (`appChannel.ts:305-309`). So the design parks ahead of time, with one frame that both frees the permit and tells the reader:

- **Headroom.** When long-lived streams on a connection reach `lastingCap - 2` (22 of 24 today), the owner parks the background feed used longest ago, before anyone needs the place. Quick actions then find free places instead of waiting for a close. On-demand parking stays as a fallback, with the action waiting up to its own deadline.
- **One frame.** A park is a reset with a new code, `Parked`, sent only to peers whose negotiated wire version knows it. The reset frees the permit at once, and the code tells the reader it was paused, not failed.
- **Who can be parked.** Only feeds whose reader said in `hello` that it understands `Parked`, and that the reader marked `background`. Never tunnels with live data (`netEngine/editor.ts:26-32`), never older clients, never a stream that is still binding.
- **Readers.** A parked thread feed keeps its last state and reopens only when it is on screen and there is room. A parked terminal feed is not "ended": the desktop's `AttachedTerminals` (P8) and the phone's terminal reader must treat `Parked` as paused, not as exit, and must not reconcile. Until a reader handles it, its terminals are not offered for parking.
- **Generations.** Every close names the stream's generation, so a delayed close can't hit a reopen of the same thread.

Classes come from the reader (`visible` when on screen, `background` otherwise). The reader sends class changes over the channel stream, which is never parked. A class is a scheduling hint only and never widens access.

### 4.4 Approvals and answers

- `orchestrator.answerQuestions` and `orchestrator.dismissQuestions` join `REQUEST_ID_IS_IDEM`, so every try of one decision carries one id.
- `orchestrator.answerQuestions` leaves `ORDERED_SENDS` altogether, with or without images, since its images travel with it.
- **What is retried.** A retry happens quietly, with the same id, only when the try is known not to have reached the owner: a transport refusal such as `REFUSED_HERE`, `RefusedStream` or `stream_limit`. After an uncertain send, the caller first asks for the result by id. It never resends blindly.
- **Owner-side refusals are not final results.** A busy refusal from an owner-side limit, raised before the handler did anything, is not stored in the ledger as the call's result and does not mark the row uncertain. A retry with the same id can run. Refusals after the handler started stay as they are.
- **Every approval screen** shows the real kind, with "Sending..." during a quiet retry: `BotThreadApprovals.tsx`, `usePermissionRequests.ts`, `ChatWorkspace.tsx`, `quickChatStore.ts`, `BotPermissionDecision.tsx` (`bots.grant`), and the phone. Every refusal is logged with its kind on both computers.

### 4.5 Heavy work off the main thread

Rule 5, without weakening rule 8:

- **Keys and roster (M3).** Parse private keys once and keep the `KeyObject`. Hand out a frozen roster instead of a copy. Tests compare the output bytes with today's.
- **Snapshots (M2).** Build, encode, hash and sign display snapshots in a worker, with byte-for-byte equal output and a test that a stale result (the thread moved on) is thrown away.
- **Lists (M4, M5).** The worker builds the shared inputs once. Each reader's list is still projected and filtered for that reader. A result built before a policy or key change is discarded. The access checks in `OwnerRoutes.ts:679-697` after async work stay.
- **Replies (M6).** Encode once where the path allows, keeping canonical bytes exactly as today.
- **Net store (M7, M8). Not moved to a worker.** The synchronous API, its 576 call sites and the callbacks inside transactions stay. FULL durability stays. First the health numbers (PR 14) measure what commits really cost. Only maintenance (VACUUM, or incremental auto-vacuum) and narrow read-only queries may move off the main thread, each in its own PR.
- **File checks (M9).** Async fs in `threads.inventory`.
- **M10 to M12** get their own slices once the health numbers show which of them matters. Until then rule 5 is a target, not a promise.

### 4.6 Timeouts that follow progress

- Every deadline uses a monotonic clock. **The remaining awake time and the absolute cap carry across retries**, so a retry never restarts the budget.
- Long calls (reads that page, Git, uploads) get an idle limit that `progress`, data or credit resets, plus today's absolute cap. Quick actions keep a plain deadline.
- **Heartbeats are not sent from the service's main thread**, because a 20 s stall would silence them. Two options to settle before PR 18: the stall watch thread (already off the main thread) tells the helper "this service is stalled, request N is still queued", or the idle limit for actions is set above the worst stall the stall watch has seen. Until then no deadline is shortened.

### 4.7 Recovery after sleep, wake and path changes

Wake, stall and path change are three different events, and each is handled on its own:

- **Wake.** One coalesced signal from any of: the desktop app's `powerMonitor` resume, forwarded to the service over its existing connection; or a new wake reason on the helper's `net.changed` event (mousse-net), which also covers a service with no window. A late timer tick alone counts as a stall, not a wake. On wake: deadlines go on with their remaining awake time, refusal streaks and backoff are cleared, and the helper is asked for a fresh ping on every connection.
- **Path change.** An open that was refused before anything was read retries on the **current** path (`this.current`), not the one captured at the start. A call already sent stays pinned to its path and either finishes there or ends as "didn't answer". `RoutedClient` then retries only what is safe: a read, or a durable write by its id after asking for its result.
- **Stall.** No recovery action, only the health numbers.
- **Streak breaker.** A count that looks free locally while the peer refuses is not enough to reset a connection. Only a refusal whose scope says `connection`, while the helper reports the same pool as free, leads to a rebuild of the counts. The rebuild is logged as `[place-reset]`.

### 4.8 Health numbers

A `net.health` method returns, per computer: event loop delay (p50, p99 and max over a minute), the stall watch's recent stalls, places held and queue lengths by class at every layer (P0 to P8), parkings, and refusals by limit and scope. The Devices page shows one line per computer ("Responding in 12 ms, 9 of 32 places used"). Bots read the same method through a tool.

Access: a device with full control of a computer sees everything. Any other device sees only its own connection's numbers, never endpoint-wide counts or other devices' activity. Stack frames are shown only on the computer they came from; other devices get the duration only.

## 5. Options considered

| | A. Raise the numbers | B. Fixed per-kind budgets with waiting | C. Room kept by label from the helper up, with parking ahead of time (chosen) |
|---|---|---|---|
| Shape | Raise per-connection and per-endpoint limits towards 1024 | Each kind gets a fixed share that adds up exactly, and waits instead of refusing | Sections 4.1 to 4.4 |
| Each piece of state has one owner | Not met: eight counters stay | Partly | Met: the helper owns transport places, the owner owns feeds, each with a stated contract |
| Rules kept by structure | Not met: leaks bite later | Partly: rule 3 by arithmetic only | Met: rule 1 by kept capacity at each layer, keyed on label |
| The next two features fit (phone terminals, a bot reading many threads) | Not met | Not met | Met: a new kind is a label with a known lifetime |
| Parts replaceable alone | Met | Partly | Met |
| No compatibility layer left behind | Met | Met | Met once PR 19 runs |
| Cost | Helper change, memory per connection | More config | A helper admission change, one gated reset code, phone changes |

A modest raise is still worth testing once the guarantees exist. On its own it does not cure #3091.

## 6. Guardrails: catch the next #3071

Every test here runs under Node or Rust with no display. **No test uses Xvfb**, so they run the same on animatrix-k and in CI. Tests that start processes are listed in `tests/test-lanes.json` as that file asks. The hosted full suite runs under `xvfb-run` (`.github/workflows/ci.yml:119`), but none of these tests may need it.

Each test is written to fail on today's code first. It lands in the PR that makes it pass, or earlier with an expected-failure marker that this PR removes.

1. **Main-thread budget per status check.** Threads of 100 and 10,000 messages, 200 status checks each, measured as **event loop delay and the service thread's own CPU time**, not process-wide CPU. The large thread may cost at most 2x the small one, with a fixed ceiling per check tuned on the slowest runner and on animatrix-k. The same harness covers paged snapshots, lists reads and routed reply encoding.
2. **Pool admission, exact.** A pool test fills 24 long-lived streams and 8 running long calls. It then asserts that a user action is admitted as section 4.3 says, with exactly the expected feed parked, and **fails with parking turned off**. It also covers a visible 25th subscription at the long-lived cap, and a cancelled or late-binding requester that gives its place back exactly once.
3. **Two devices, many feeds.** Two readers each hold 16 actively read threads on one owner. A third reader opens its first thread and gets its first page within 2 s, with no busy error, while two `git.diff` reads run.
4. **Helper admission, real helper.** With `MOUSSE_NET_HELPER` set: long-lived streams fill 128 places across several connections, and a new connection's first call is still admitted. Also: opposite-direction opens at 31; a mixed-version pair, where the older side never sees an unknown reset code; and a bot room full of `botsub` streams that still admits a `botrpc`.
5. **Pinned owner, separate processes.** Owner and reader run as separate processes. The owner's main thread is blocked for 3 s, then for 20 s. Actions sent during the block finish after it, with no busy error. The reader shows "responding slowly", not offline. The health numbers show the stall. Afterwards actions answer within 1 s, with no refusal streak.
6. **Approvals under load** (lands in PR 3). With the pool full of background feeds and a send queued to the same thread, an approval gets through within 2 s. A forced transport refusal shows "Sending..." and then succeeds on a quiet retry with the same id. An owner-side busy refusal before the handler ran does not stick in the ledger. Every approval screen shows a refusal's kind.
7. **Parking, no churn.** A parked thread feed, with repeated focus changes, reopens once per focus and makes no timed retries. A parked terminal is shown as paused, not exited, on desktop and phone. A reader that has not said it understands `Parked` is never parked.
8. **Wake and path changes.** On a fake clock with separate wall and monotonic time: a lost reply after commit; duplicate wake signals; a wake with no window (helper signal only); a refused open retried on the new path after a switch; a full endpoint during path prepare; a failed prepare rolled back; a healthy quiet long call that must not time out.
9. **Cancelled reads.** A caller resets a large read's stream. The owner aborts the handler and gives back the count exactly once, without any `rpc.cancel`. A durable write whose stream drops still runs to the end.
10. **Limits add up.** Every client quota fits inside its parent at each layer, the endpoint reserves included (rule 3). A change to a constant fails here, not on someone's laptop.
11. **Big-change reminder.** `scripts/verify.mjs` reminds the author to run tests 1, 2 and 5 when `handlers.ts`, `ThreadStreamAdapter.ts`, `MmsListsSource.ts`, `listRows.ts`, `connections.ts` or `session/client.ts` change.

## 7. Migration plan

Each PR merges on its own. Honest errors and tests come first, then guarantees, then parking, then performance. No protection is loosened until the tests show its replacement works.

| # | PR | What it fixes for the person | Main files | Check |
|---|---|---|---|---|
| 1 | **Errors keep their kind.** The helper's local `stream_limit` becomes `rate_limited` / `REFUSED_HERE`, joins `REFUSED_STREAM` and is logged as `[busy]` (K4). Busy, timeouts and resets inside the engine no longer become "offline" (K1, K2). A refused subscription names its limit (K3). | No false "offline" followed by a 30 s wait | `appChannel.ts`, `src/shared/net/errors.ts`, `session/client.ts`, `helper/connections.ts`, `computerErrors.ts` | `refusedStream.test.ts`, `pathHandoff.test.ts`, a new `stream_limit` case |
| 2 | **Local counters.** Held and waiting places by label and class at P1 to P8, and a per-label count in the `[busy]` line. Logs and CLI only. | The next "busy" shows what held the places | `src/shared/net/busy.ts`, `connections.ts`, `ThreadStreamAdapter.ts`, `attachedThreads.ts` | Unit tests |
| 3 | **Approvals and answers.** Same id across retries, out of `ORDERED_SENDS`, retried only when the try never reached the owner, owner-side busy not stored as final, every approval screen shows the kind (4.4). Lands test 6. | "Couldn't send your decision" mostly goes away, and says why when it doesn't | `ThreadRouter.ts`, `RoutedClient.ts`, `OwnerRoutes.ts`, `rpcDispatcher.ts`, the five approval screens | Test 6 |
| 4 | **Failing regression tests.** Tests 1, 2, 3, 5, 9 and 10, with expected-failure markers where they fail today. | Regressions like #3071 fail before merge | `tests/` | The tests, on `master` |
| 5 | **Cancelled reads stop.** For ephemeral reads, the owner aborts the handler when the call's stream resets (`session/host.ts`), then gives back the large-read count exactly once. Durable writes stay detached from the stream (B3, B4). | Opening big threads repeatedly no longer blocks the next opens | `session/host.ts`, `OwnerRoutes.ts`, `RoutedClient.ts` | Test 9 |
| 6 | **Opening a thread is a call.** A status check or bounded `thread.snapshot` leaves `ROUTED_LARGE_READS` and is sent as a plain call. `AttachedThreads.snapshot` falls back to the first page on `rate_limited` (P7, 4.2). | Threads open even while big reads run | `src/shared/bridge/routed.ts`, `connections.ts`, `attachedThreads.ts` | Test 3 (part) |
| 7 | **Helper admission by label** (mousse-net, then the app). Long-lived labels can't take the last 8 of 32 per connection, the last 4 of 16 in the bot room, or the 32 kept of 128 per endpoint. Per-peer long-lived caps across all paths. Fair scheduling. Scope in the JSON reply (4.1). | Room for actions is guaranteed where the first refusal happens | mousse-net `limits.rs`, `conn.rs`, `admission.rs`; `appChannel.ts`, `connections.ts` | Test 4 |
| 8 | **Bot room reserve in the app.** `ConnectionSlots.bot` gets the same label rule until PR 7 ships everywhere (P2b). | Bot messages and bot approvals don't wait behind bot feeds | `connections.ts` | Test 4 (bot part) |
| 9 | **Phone: calls and busy.** mousse-client and `mousse-phone-net` get the label rule, quiet busy retry, and `stream_limit` mapping. | The phone stops failing at once when a computer is busy | mousse-client | Phone core tests |
| 10 | **`Parked` reset code**, gated on the wire version, in mousse-net and the app's channel. No parking yet. | Nothing visible; makes parking safe | mousse-net `codes.rs`, `frame.rs`; `appChannel.ts`, `session/client.ts` | Test 4 (mixed versions) |
| 11 | **Readers understand `Parked`.** Desktop `attachedThreads.ts` and `attachedTerminals.ts` treat it as paused; they say so in `hello`. | Prepares readers; nothing parks yet | `attachedThreads.ts`, `attachedTerminals.ts` | Test 7 (desktop) |
| 12 | **Phone understands `Parked`.** mousse-client threads and terminals pause instead of retrying, and say so in `hello`. | Phones stop holding places for threads off screen once 13 ships | mousse-client | Test 7 (phone core) |
| 13 | **Parking ahead of time.** Headroom parking at `lastingCap - 2`, on-demand fallback, generation-scoped closes, only readers that said they understand it, never tunnels (4.3). Owner-wide fair shares and the aged queue for opens (4.2). | Skimming many threads no longer starves actions | `connections.ts`, `ThreadStreamAdapter.ts`, `privateStreams.ts`, `hub/service.ts` | Tests 2, 3 and 7 |
| 14 | **Health on screen.** `net.health`, the Devices page line and a bot tool, with access checks and redacted stacks (4.8). | You and your bots see why a computer is slow | `daemonStallWatch.ts`, new `src/mms/diagnostics/loopHealth.ts`, Devices page | Unit tests, a DOM check |
| 15 | **Monotonic deadlines** that carry the remaining awake time across retries (W1). | No busy straight after a wake | `session/client.ts`, `RoutedClient.ts`, `tailscale.ts`, `pairing.ts`, `helper/supervisor.ts` | Test 8 (clock part) |
| 16 | **Path handoff.** Unread refused opens retry on the current path; sent calls stay pinned. Safe-only retries, durable ids kept, prepare rollback (W2, B6, K2). | Network changes don't lose or repeat work | `sessions.ts`, `session/client.ts` | Test 8 (path part) |
| 17 | **Wake signal and recovery.** The desktop forwards resume to the service. The helper adds a wake reason to `net.changed` (mousse-net). Then the recovery pass, and the streak breaker on scoped refusals only (4.7). | Calls work within seconds of opening the laptop, with or without a window | `src/main/windowResume.ts`, `NetEngineService.ts`, mousse-net `app/changes.rs` | Test 8 (wake part) |
| 18 | **Main thread**, as separate PRs: cheap wins with byte-equal output (M3, M6, M9); the snapshot worker (M2); the lists worker with per-reader projection (M4, M5); VACUUM off the main thread (M8); progress-based timeouts once heartbeat semantics are settled (4.6). | Opening a long thread no longer freezes that computer for others, and slow but working calls stop timing out | `identity/crypto.ts`, `ThreadStreamAdapter.ts`, `MmsListsSource.ts`, `listRows.ts`, `net/store/database.ts`, `session/client.ts`, `session/host.ts` | Tests 1 and 5, stale-result tests, check on real data |
| 19 | **Remove the stopgaps.** The app-side reserves go once every supported helper and phone enforce the label rule. Per-kind caps become fairness shares. Only after tests 2 to 4 pass with the real helper on all platforms. Then measure whether raising the limits helps. | One set of rules instead of several | `connections.ts`, `privateStreams.ts`, `attachedThreads.ts`, `limits.ts` | Tests 2 to 4 and 10, memory check |

PRs 1 to 6 make failures honest and measurable, and fix the cases already seen, with no wire change. PRs 7 to 9 give user actions their guarantee. PRs 10 to 13 add parking. PRs 14 to 17 cover visibility, sleep and network changes. PR 18 makes the service fast, and PR 19 cleans up.

**Thin slice.** PRs 1, 3 and 4 together: a user action in a full pool gets a clear, named result, an approval is retried quietly, and tests show both.

## 8. Open questions and what is not checked

- **#3091's exact cause is not proven.** Leads: P6 with P1 (16 feeds kept for 10 minutes, plus terminals, lists and the channel), and P0 (the per-endpoint limit across all devices, reported as offline by K4). PR 2 will show which one, if it happens again.
- **The 19:58 approval failure's kind is unknown** (A1). PR 3 makes the next one say.
- **Shipped phones.** Shipped mousse-client and mousse-mobile builds can't be checked from source. That is why no client is parked until it says it understands `Parked`.
- **Heartbeat semantics** for progress-based timeouts are still open (4.6).
- **Net store commit cost** is not measured. PR 14 measures it before anything there changes.
- **Budgets in test 1** need one run on the slowest CI runner and on animatrix-k before they are fixed.
- **Design level.** The helper admission rule (PR 7), the `Parked` reset code and its version gate (PR 10), and the `hello` capability (PRs 11 and 12) are hard to undo once phones and helpers ship against them. That makes them a level 3 design under `moostack/skills/design`, needing independent proposals and a council review before they are built. PRs 1 to 6 change no wire format.

## 9. Review responses

### Revision 1 review

| Finding | Severity | Answer |
|---|---|---|
| R1: the helper resets streams before the app sees them, and has a 128 per-endpoint limit | Blocker | Added P0. The guarantee starts in the helper (4.1, PR 7). It counts old and preparing paths, is fair across peers, and carries the refusal scope back. The streak breaker needs a scoped refusal (4.7) |
| R2: revision 1 cut the reserve to 2, and its test could pass without eviction | Blocker | The reserve stays at 8 until PR 19. Test 2 fills 24 long-lived plus 8 long calls, checks the exact feed parked, and must fail with parking off |
| R3: opening a thread fails at owner and reader limits, not just the transport | Blocker | 4.2 and PRs 6 and 13 cover every layer of an open, with the first-page fallback, owner-wide fair shares and an aged queue |
| R4: a close is not an instant free place; tunnels carry live data; the phone retries | Should | Parking ahead of time with one gated reset frame (4.3). Tunnels and clients that have not opted in are never parked. Readers in PRs 11 and 12. Test 7 |
| R5: a local cancel doesn't stop owner work | Should | PR 5, reworked after the second review (R8 below) |
| R6: wake, stall and path loss differ; heartbeats from a blocked thread can't work; budgets must not restart | Should | 4.6 and 4.7 handle them separately, carry the remaining time across retries, and retry only safe work. Heartbeat semantics are settled before PR 18 |
| R7: `synchronous=NORMAL` could replay operations after power loss | Blocker | Dropped. FULL stays, and the net store is no longer moved (see R6 below) |
| R8: lists vary by reader | Blocker | The worker shares inputs only and projects per reader. Stale results are discarded and access rechecks stay |
| Corrections to section 2 | | Applied in revision 2 |
| Approvals (added after the review) | | A1 to A5, 4.4, PR 3 and test 6 |

### Revision 2 review

| Finding | Severity | Answer |
|---|---|---|
| R1: a reserve keyed on `interactive` doesn't protect calls (`mousse.sub` is interactive), and `thread.snapshot` is `bulk` and capped at 2 | Blocker | The reserve is keyed on label, matching `LONG_LIVED` (4.1, PR 7). A bounded `thread.snapshot` leaves the large-read list and is sent as a plain call (P7, 4.2, PR 6) |
| R2: the phone is mousse-client, not mousse-mobile | Blocker | Section 2.8 and PRs 9 and 12 target mousse-client and `mousse-phone-net`. Older mousse-client and mousse-mobile builds are never parked |
| R3: the helper's local `stream_limit` becomes `peer_offline` | Blocker | K4, and it is in PR 1 |
| R4: "atomic handoff" and an in-band `parked` message conflict with how helper permits are released | Blocker | Replaced by parking ahead of time at `lastingCap - 2`, with one gated `Parked` reset that frees the permit and tells the reader in the same frame (4.3, PRs 10 and 13) |
| R5: approval retry can stick on a ledger refusal; `REQUEST_ID_IS_IDEM` misses answers; screens are missed; `ORDERED_SENDS` is backwards | Blocker | All four are in 4.4 and PR 3: same id, retry only when the try never reached the owner or after asking for the result, owner-side busy not stored as final, out of `ORDERED_SENDS` altogether, and all five approval screens plus the phone |
| R6: the net store can't move to a worker (576 synchronous transaction calls, callbacks inside transactions) | Blocker | Dropped. Measure first (PR 14); only VACUUM and narrow read-only queries may move (4.5) |
| R7: new reset codes break older peers | Should | Every new reset code is gated on the negotiated wire version. Local scope travels in the JSON reply (4.1, K5) |
| R8: `rpc.cancel` does nothing for reads | Should | PR 5 aborts ephemeral reads when their stream resets, on the owner, with no `rpc.cancel` (test 9) |
| R9: the bot room has no reserve; `AttachedTerminals` reconciles on any end; `AttachedThreads.snapshot` rethrows busy | Should | P2b and P8 added. The bot reserve is in PRs 7 and 8. Terminals are parked only once readers handle it (4.3, PR 11). The snapshot fallback is in PR 6 |
| R10: unread retries stay on the old path; no wake signal without a window | Should | PR 16 retries unread opens on `this.current`. PR 17 forwards the desktop's resume and adds a wake reason to `net.changed` |
| R11: a per-peer share of 128 can overcommit; test 6 belongs with the approval PR | Should | Fixed 32-of-128 reserve plus per-peer long-lived caps across all paths (4.1). Test 6 lands in PR 3 |
| R12: `net.health` scope; `visible` hints can be abused | Note | Non-owner devices see only their own connection (4.8). Fair shares hold whatever a client says is visible (4.2) |
