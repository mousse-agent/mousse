# Connection reliability: no more "<computer> is busy"

Status: draft, revision 2. Revised after an independent review of revision 1 (section 9 answers each finding). Code references are checked against `master` at `24782eec5`; the helper references are against mousse-net `473ff582b` (pinned in `native/net-helper/ENGINE_COMMIT`). Nothing here is built yet. A second review is still running; its findings get the same treatment.

## Summary

Your computers talk to each other over one connection per pair. Each connection has 32 places for things that are open at the same time. Some of those things are quick, like sending a message, answering an approval or checking a thread's status. Others stay open for a long time: a thread you looked at, a terminal, the lists of threads and projects. On top of that, the helper program that carries the connections has a second limit of 128 places for all your computers together.

Today the long-lived things can fill the places and keep them for up to ten minutes after you stop looking at them. When a quick action then needs a place, it is refused or waits a short time and gives up with "<computer> is busy". Approvals have it worst: an approval is never retried, it waits behind any earlier message to the same thread, and the card only says "Couldn't send your decision", without the reason.

Nothing closes an old, unused stream to make room for a quick action. Several parts of the app each count places their own way, and the part that refuses cannot close anything. A second cause is the background service doing one long job (hashing, building a snapshot, signing) while every other request waits behind it; #3090 was one case of that. Sleep and wake add a third: deadlines measured on the wall clock go wrong across a sleep.

The plan, in the order it ships:

1. **Say what really happened.** Busy, offline and "didn't answer" stay separate all the way to the screen, and approvals and answers retry quietly, since the other computer already ignores a repeated answer.
2. **Count, then test.** Live numbers for every limit, and tests that fail today for each way a quick action can be refused, before any limit is loosened.
3. **Guarantee room for quick actions in the helper itself**, on both of its limits, before anything else changes. The 8 places kept for calls stay.
4. **Close the oldest background stream when a quick action needs room.** This comes on top of the 8 kept places, never instead of them, and never for phones that can't handle it yet.
5. **Make opening a thread safe end to end**, not just its first call.
6. **Recover cleanly after a wake** or a change of network path.
7. **Keep heavy work off the service's main thread**, without weakening what protects your data after a crash.
8. **Show the numbers** on the Devices page and to bots.

Section 7 lists 18 small PRs. Each one can merge on its own.

## 1. The problem

**Who cannot do what.** A person with several paired computers clicks a thread, sends a message, answers an approval or opens the Browser view on another computer. The answer is "<computer> is busy. Try again in a moment.", or "Couldn't send your decision. Try again." on an approval card (seen at about 19:58 on 13 December from a laptop). Sometimes it lasts for minutes (#3091: about 15 minutes after a laptop woke up). Retrying does not help, and nothing on screen says why.

**The flows that must work.**

- Open a thread that lives on another computer. Its transcript shows within a second or two, even when many other threads and terminals are open there, from this device or from others.
- Send a message, steer, stop, answer a question or approve or deny a request there. It goes through, quietly retried if needed, or says plainly why not (offline, no access, needs update, already answered).
- Wake a laptop from sleep. Within seconds, the other computers show the right state and calls work. No call fails because of the sleep itself.
- Switch networks (Wi-Fi to tethering, VPN on or off). Calls in flight finish or are recovered by their request id. New calls use the new path.
- Leave ten threads and four terminals open on another computer all day, on two devices at once. User actions still go through.
- When something really is overloaded, the person sees which limit was hit, and it clears on its own within seconds.

**Rules that must hold.** Each one can be checked.

1. A user action is never refused because background streams hold the places, at any layer: the helper's per-connection and per-endpoint limits, the app's pool, the hub's attach rooms, the owner's per-device quotas and the reader's caps. User actions are: open a thread (its first snapshot included), send, steer, stop, queue, answer a question, approve or deny, dismiss, and a status check for a thread on screen.
2. A background stream can be closed to make room only if its reader handles the close (it parks the stream and reopens it when it is needed, without a retry loop). Tunnels that carry live data and the subscriptions of clients that predate this design are never closed for room.
3. Every limit a client can reach fits inside the limit of the layer below it, counted end to end, including old paths and paths still being prepared.
4. A place is given back exactly once: when its work stops (not only when its caller gives up), when the path it was on is replaced, or when the connection closes.
5. No single job holds the service's main thread for more than 50 ms. Anything longer runs in a worker or in slices.
6. Time spent asleep is never counted as waiting, and time already spent awake is never handed back by a retry.
7. Busy, offline, "didn't answer" and "may have happened" keep their kinds all the way to the window, the approval card included.
8. Anything that moves work off the main thread keeps the same durability and the same per-device access checks.
9. Each refusal names its limit and side, and the live numbers for every limit can be read, limited to devices that may see them.

**What is fixed and what is free.**

- Fixed: compatibility with phones and older desktops for at least one release; the execution ledger's durability (`synchronous=FULL`); pairing, identity and the routed call API (`RoutedClient.call`, `callBot`, `openStream`).
- Free: every internal counter, the idle timers, how the service schedules its own work, and the helper's admission rules (a coordinated mousse-net change is allowed).
- Platforms: Windows, macOS, Linux and the phone app. Tests never need a display (no Xvfb; see section 6).
- Out of scope: relay capacity and pricing, and the v1 `net/sync` links, which are not on the engine call path.

## 2. Every way a call can fail as busy or time out today

"Proven" means a log, a profile or a repro showed it happen. "Theory" means the code allows it but nobody has caught it.

### 2.1 Stream places (the main cause of "busy")

Several layers count stream places. None of them tells the others when it is full.

| # | Where | Limit | Counts | What happens when full | Status |
|---|---|---|---|---|---|
| P0 | mousse-net `crates/mousse-net-io/src/limits.rs:62-70`, `conn.rs:2087-2102` | 32 app streams per connection **and 128 per endpoint**, across all connections and both directions | Everything the helper carries | An incoming stream over either limit is reset **before the app is told**. At 128 across all devices, a new connection's first incoming action is lost. At 31 on one connection, two opens in opposite directions can each take the last local place and both hit a full peer | Theory, from the code. Not visible to the app today |
| P1 | `src/mms/netEngine/helper/connections.ts:217` `SlotPool`, `:239` `ConnectionSlots` | `appStreamsPerConnection` 32 (`limits.ts:311`) | App streams on one connection; a both-ways connection and its reverse view share one pool (`:338`, `:625`); an older path has its own pool | Its own open waits `refusedStreamWaitMs` 2 s for one try (`:358`), then the exchange retries on the same connection for up to `busyRetryMs` 30 s (`session/client.ts:552-582`). An incoming open is refused at once (`:383`). **No eviction.** | Proven as the only thing that produced busy in the #3091 repro (thread c2db1908); a stalled service alone did not |
| P2 | same, `:225`, `:233` | `appCallReserve` 8 (#3098): long-lived streams stop at 24 | `mousse.sub` and `mousse.tunnel` | A 25th long-lived stream waits, then fails | Fact. Long calls (blob, put, `runs.wait`, 10-minute Git calls) count as calls and can use up the 8 |
| P3 | `src/mms/bridge/remote/privateStreams.ts:73-92`, `ThreadStreamAdapter.ts:635-709` | Per reading device: 16 threads, 16 terminals, 1 lists, 1 channel (34); 32 thread streams over all devices; 96 per room; bots in their own room | **Logical opens on the owner, pending ones included**, not transport places | Closes unread thread streams first, then the device's own oldest-opened read thread; under room pressure it may close threads to make room for other kinds. A 17th terminal is refused | Fact. 34 per device is more than the 32 transport places it rides on |
| P4 | `src/mms/bridge/hub/service.ts:1238-1260` | Attach rooms: 8 channel, 16 terminal and lists, 32 others (`:1247-1255`) | This computer's attachments | Refuses before any stream opens | Theory |
| P5 | `src/mms/bridge/routed/attachedThreads.ts:21` (16 per computer, 32 total), `makeRoom` `:284` | Reader-side thread streams | | Closes the least recently used, unfocused first, **only when another thread stream opens** | Fact: a short call that needs a place never triggers it |
| P6 | `attachedThreads.ts:20` `IDLE_MS`, `touch` `:298` | 10 minutes | A thread out of view keeps its stream and its places | | Lead for #3091, not proven |

**Why the eviction that exists does not help a quick action.** P3 and P5 evict, but only when another stream of their own kind opens, and each against its own count. Neither hears that P0 or P1 is full. P1 knows how many places are held but not which screen a stream belongs to. P0 refuses before the app sees the open at all. Terminals and tunnels have no eviction anywhere. The channel to the helper already marks each stream `interactive` or `bulk` (`appChannel.ts:21`, `:228`), but nothing above uses it to keep room.

### 2.2 Other busy refusals on the call path

| # | Where | Limit | Behaviour | Status |
|---|---|---|---|---|
| B1 | `src/mms/bridge/hub/service.ts:759`, `:977` | `maxActiveRequests` 32, hub requests only (not every routed call) | Refuses at once | Theory |
| B2 | `hub/service.ts:344`, `:1444`; `hub/inputs.ts:355` | 64 listeners, 64 owner attachments, 8 inputs | Refuses at once with plain `rate_limited` (no limit named) | Theory |
| B3 | `src/mms/bridge/routed/RoutedClient.ts:677-725`, `ROUTED_LARGE_READS_PER_CALLER` 2 | Caller side, per target | Queues. When one read comes back busy, the waiters are drained with that error (`:719-725`) | Theory |
| B4 | `src/mms/bridge/routed/OwnerRoutes.ts:1066`, entered `:796`, left `:1017` | Owner side, 2 large reads per device | Refuses at once. The count is released when the handler finishes. A caller that gives up only resets its stream (`session/client.ts:510-523`); the owner's handler runs on until its deadline (`session/host.ts:317-345`) | Theory, plausible |
| B5 | `OwnerRoutes.ts:806-812` | One large staged save per device | Refuses; a write, so never retried | Theory |
| B6 | `session/client.ts:563-582` | `busyRetryMs` 30 s, backoff 50 ms to 1 s | Reopens a refused stream on the connection captured at the start, even after a path switch (`:500`) | Proven mechanism (#3098 tests) |
| B7 | `RoutedClient.ts:893-913` | Read retries 250 ms to 4 s | Reads retry with a new id. **Writes never retry, approvals and answers included**, although the owner recognises a repeated answer (`already_answered`) | Proven mechanism |
| B8 | `src/mms/netEngine/helper/appChannel.ts:203-211` | `appControlQueueBytes` 4 MiB and the 15 s `appRequestDeadlineMs`, whole helper | Refuses at once | Theory |
| B9 | `src/mms/bridge/remote/RemoteApi.ts:229-231`, `:335-337` | 64 runs, one per thread, a steer queue of 32 or 128 KiB | Refuses at once (older `bridge.dispatch` path) | Theory |
| B10 | `src/mms/net/store/streams.ts:440`, `:511`; `blobs.ts:62` | 32 snapshot readers per process, 8 incomplete stages, 8 pending uploads | Refuses at once | Theory |

### 2.3 Approvals and answers

| # | Where | What | Status |
|---|---|---|---|
| A1 | `src/renderer/components/bots/BotThreadApprovals.tsx:109-127` | The card catches every failure and shows "Couldn't send your decision. Try again." The kind (busy, offline, didn't answer, no access) is dropped, and nothing logs it | Fact. The 19:58 failure's kind is unknown for this reason |
| A2 | `RoutedClient.ts:55` `ORDERED_SENDS` | `orchestrator.answerQuestions` waits until any earlier send, steer or queue to the same thread is answered. A message with images waits for its whole upload, so an approval can wait behind it | Fact; whether it caused the 19:58 failure is theory |
| A3 | `src/shared/bridge/routed.ts:664` | Answers are a write (B7: never retried), and may carry staged images (B5, B10) | Fact |

### 2.4 Failures that come out as the wrong kind

| # | Where | What | Status |
|---|---|---|---|
| K1 | `connections.ts:356` `stream.failed(code)`, then `session/client.ts:584` `linkLost` (`:628-632`) | A full control queue (B8), the 15 s `appRequestDeadlineMs` on `stream.open`, a reset with reason `cancelled`, or any other helper error ends as `peer_offline`. `RoutedClient` may then wait up to 30 s for a link that never went away. Explicit wire errors (`:593`, `:729`) keep their kind | Theory, from the code |
| K2 | `session/client.ts:717` (path-switch prepare) | A refused open during a path switch fails the switch as `peer_offline`, and the old path stays | Theory |
| K3 | `session/client.ts:830` | A refused subscription fails with `rate_limited`, names no limit and is not retried there | Fact; `attachedThreads.ts:380` retries later (`retrySoon`, `:342`) |

### 2.5 The service's main thread

Every remote call is answered on the service's main event loop. There is no priority between methods and no per-method cap; `dispatchOwnedMethod` (`src/mms/protocol/handlers.ts:2583`) is a plain switch. Any long synchronous job delays every answer.

| # | Where | Cost grows with | How often | Status |
|---|---|---|---|---|
| M1 | `transcriptMark`, was in `handlers.ts` | Transcript size | Every status check | **Proven** (#3090). Fixed in #3096: now a revision plus queue state (`handlers.ts:3261`, `OrchestratorService.ts:13097-13105`) |
| M2 | `ThreadStreamAdapter.ts:1142` `buildSnapshot`, `:1180` sha256, `:763` first snapshot on open, `:1166` refresh | Transcript size | Each stream open, and a refresh when one event is over 48 KiB (`:900`) | **Proven** before 09445b462 (3-5 s). Storing is now sliced (`:255`); building, encoding and hashing are not |
| M3 | `ThreadStreamAdapter.ts:1018-1075`, `src/mms/net/identity/crypto.ts:56`, `NetIdentityService.ts:336-339`, `:532` | Records | A roster check per batch; per record an Ed25519 sign with the key parsed each time, a hash and a verify | Theory |
| M4 | `src/mms/bridge/remote/MmsListsSource.ts:368-409` | Threads and reading computers | On each change: rebuild, stringify and hash. Watchers of one source share a build (`:321-325`); **lists are filtered per reader** (bots, launchers; `:479-529`) | Theory |
| M5 | `src/mms/bridge/routed/listRows.ts:350-361`, `mergedLists.ts:77`, `:1183` | Threads | Fitting the cache: several stringifies of a large snapshot | Theory |
| M6 | `OwnerRoutes.ts:1468`, `src/mms/net/sync/rpcDispatcher.ts:208-213`, `:261`, `:281`, `pages.ts:37` | Reply size | Each routed reply: up to 2-3 full encodes, depending on path and paging | Theory |
| M7 | `src/mms/net/store/database.ts:109`, `:115`, `:433` | Writes | `node:sqlite` on the main thread, `synchronous=FULL`, `busy_timeout=5000`. Durable calls write several ledger steps (`rpcDispatcher.ts:217-255`, `:281-289`); calls that need no ledger write none | Theory. FULL is **required**: the ledger records admission before side effects and settlement before the reply |
| M8 | `database.ts:345-392` VACUUM | Database size | Only when its conditions are met | Proven by its own measurement (seconds at 128 MiB) |
| M9 | `handlers.ts:6825-6842` `threads.inventory` | Threads | Sync `existsSync`, `lstatSync` and `readFileSync` per record per call | Theory |
| M10 | `src/mms/data/threadDb/threadDbClient.ts:73`, `:434` | The writer worker's queue | A sync save blocks with `Atomics.wait` behind any queued background commit | Theory |
| M11 | `src/mms/data/threadRecords.ts:89-97` | Threads | Each receipt release and cleanup | Proven earlier, now cached |
| M12 | `git/gitPolicy.ts:153`, `git/workingTreeStatus.ts:54`, `actions/snapshots.ts:278` | Repo size | Checkpoints and policy checks | Measured inside turns only |

A stalled main thread alone did not produce "busy" in the #3091 repro. It makes calls slow, and slow calls hold their places longer, which fills P1 sooner. The M rows are also #2118 (the service freezing for a minute and being replaced).

### 2.6 Sleep, wake and path switches

| # | Where | What | Status |
|---|---|---|---|
| W1 | `session/client.ts:492-569`; `transports/tailscale.ts:187-191`, `pairing.ts:2325-2329`, `helper/supervisor.ts:137` | Deadlines mix `Date.now()` with timers that skip suspend time on Linux. A call that spans a sleep can find no time left on its first refusal after wake and fail busy at once | Theory, from the code |
| W2 | `netEngine/sessions.ts:119-126`, `session/client.ts:403-425`, `:738-748` | On a path switch, subscriptions move to the new path; the old path drains until its calls finish or `pathDrainMs` (25 minutes) passes. Calls pinned to it keep its places (in its own pool) | Fact. Whether an old path holding places explains #3091 is not shown |
| W3 | `connections.ts:414-430`, `session/client.ts:126-128` | `close` clears waiters and tells listeners; `down` drops every stream | Fact |
| W4 | `docs/plans/online-status.md:71` | A connection the other side lost while asleep looks open here until the transport's idle timeout | Known gap |
| W5 | `src/main/windowResume.ts:117-118` | `powerMonitor` resume only reloads windows. The helper pings and redials after wake. No app code recovers networking on wake | Fact |
| W6 | `src/shared/net/busy.ts:36-51` | A long run of refusals only produces throttled log lines; nothing resets | Fact |

### 2.7 Deadlines

Most calls default to 60 s; Git and publish calls get 10 minutes; a routed call adds a 30 s reconnect window (`RoutedClient.ts:59-61`, `:142-151`, `:334-339`, `:582-605`). Staged uploads reset on progress (`uploadIdleMs`). An rpc `progress` message does not reset the exchange timer (`session/client.ts:588-594`). A slow but working call can time out the same way as a dead one.

### 2.8 What we can see today

- Stall watch (`src/cli/daemonStallWatch.ts:23-25`, `:51`): 2 s threshold, `[warn:stall]` lines with a stack, in `daemon.log` only. Nothing measures event loop delay.
- Busy lines (`src/shared/net/busy.ts`): one line per limit every 10 s, with held and waiting counts, not split by kind, and nothing from P0.
- Devices page: online state and the helper's ping time (`src/shared/netEngine/local.ts:354`, `src/renderer/components/netEngine/engineRows.ts:356-359`). The helper answers the ping, so it looks fine while the service is stuck. No place use or queue depth is shown.

## 3. What is wrong at the root

Places are a shared resource, but at least six layers count them (P0 to P5), each on its own terms. The layers that refuse (P0, P1, P4) cannot free anything. The layers that can free something (P3, P5) never hear that a lower layer is full. Quick actions have no protected path through all of them: approvals and answers are not even retried. Every remote answer shares one main thread with heavy jobs, and deadlines measure wall-clock time, not progress. Each fix so far (#2482, #2486, #3098) tuned one of these numbers. None of them gave quick actions a guarantee from end to end.

## 4. Target design

### 4.1 Admission guarantees for user actions, starting in the helper

The guarantee must start where the first refusal happens, in the helper, and hold at every layer above it.

- **Helper (P0).** Streams opened as `interactive` (user actions) get capacity that background streams can never take, checked **before** both the per-connection and the per-endpoint limits. Concretely: of the 32 per connection, the last 8 are kept for `interactive` (the app's P2 reserve moves down into the helper, so both sides agree). Of the 128 per endpoint, a share is kept per connected peer, so a busy device cannot take the room another device's first action needs. Old and preparing paths are counted. A refusal carries its scope back (`connection`, `endpoint`, or `peer_app`) so the app knows which limit it hit.
- **Opposite-direction races.** When both sides open the last place at the same moment, the helper lets an `interactive` open through on the kept capacity and refuses only `bulk` ones.
- **Fairness across peers.** When several devices are waiting, the helper and the app pick round-robin per peer, oldest first within a peer, so one device cannot starve another.
- **Mixed versions.** A peer whose helper predates the contract gets today's behaviour plus the app-side reserve, which stays at 8 until every supported helper has the contract.

### 4.2 Eviction on demand, on top of the reserve

Eviction adds room. It never replaces the reserve.

When a user action, or a feed for something on screen, finds no free place after the reserve:

1. **Pick a victim**: a background feed whose reader supports parking (below), used longest ago. "Used" means last data read, not when it was opened. Never a tunnel with live data (`netEngine/editor.ts:26-32`), never a subscription from a client that predates parking, and never a stream that is still binding.
2. **Hand over atomically**: the place freed by the victim is reserved for the request that caused the eviction, checked against its generation, so an older waiter in the queue cannot take it. If the request is cancelled or binds late, the place is released exactly once.
3. **Close by generation**: the owner-side close names the stream's generation, not just the thread, so a delayed close cannot catch a reopen of the same thread.
4. **Park, don't retry**: the evicted feed ends with a new end reason, `parked`. A reader that understands it keeps its last state and reopens only when the thread is on screen again and there is room, with no timed retry. Readers that predate `parked` are never chosen as victims (rule 2), because today's phone retries a held thread every 2 s (`mousse-mobile core/src/thread.rs:920-923`, `:1015-1064`) and treats a clean terminal end as exit (`terminal.rs:240-279`).

Stream classes come from the reader: `visible` when on screen, `background` otherwise. The reader sends the change over the channel stream, which stays protected. The class is a scheduling hint only and never widens access.

### 4.3 Opening a thread is protected end to end

An open needs a hub attach room (P4), an owner per-device quota (P3), the owner's thread total, a reader cap (P5) and a transport place. Each of these keeps business limits (such as "a device holds at most 16 feeds") separate from the transport guarantee:

- **A first view never fails for room.** When a live feed cannot fit at any of those layers, the reader gets a **bounded snapshot read** (one `interactive` call that returns the newest page of the transcript) and the thread shows as "live updates paused", with the feed parked until there is room. No open ends as busy because other devices hold every live feed.
- **Owner-wide limits** count across all connections and devices, and evict only parkable background feeds of any device, oldest first, with each device keeping at least a small fair share.
- **When every feed is visible** (for example two devices each showing 16 threads), new visible opens wait in an aged queue and fall back to the snapshot read, and actions keep their reserve. Overload is bounded: the queue has a length cap per device, and the oldest request ages ahead of new ones.

### 4.4 Approvals and answers

Answers are user actions everywhere (rule 1):

- Answers and dismissals are retried quietly with the **same request id** until their deadline, because the owner already answers `already_answered` for a repeat. Durable writes in general keep their id and query their result after an uncertain send, as `RoutedClient` already does after a lost link.
- An answer without images does not wait behind earlier sends to the same thread (A2). An answer with images keeps the order, since its images must arrive with it.
- The approval card shows the real kind (busy, offline, didn't answer, no access, already answered by someone else) and says "Sending..." while a quiet retry runs, instead of a generic failure. Every refusal is logged with its kind on both computers.

### 4.5 Heavy work off the main thread

Rule 5, without weakening rule 8:

- **Keys and roster (M3).** Parse private keys once and keep the `KeyObject`; hand out a frozen roster instead of a copy. Output bytes are compared against today's in tests.
- **Snapshots (M2).** Build, encode, hash and sign display snapshots in a worker, with byte-for-byte equal output and a test that a stale result (the thread moved on) is thrown away.
- **Lists (M4, M5).** The worker builds the shared inputs once; each reader's list is still projected and filtered for that reader. A result built before a policy or key change is discarded. The access checks in `OwnerRoutes.ts:679-697` after async work stay.
- **Replies (M6).** Encode once where the path allows, keeping canonical bytes exactly as today.
- **Net store (M7).** Move the database to a worker, but **keep `synchronous=FULL`** and have the main thread await each durability step (admission before side effects, settlement before the reply). A crash and replay test proves no step runs twice.
- **File checks (M9).** Async fs in `threads.inventory`.
- **M10 to M12** get their own slices once the health numbers show which of them matters. Until then rule 5 is a target, not a promise.

### 4.6 Timeouts that follow progress

- Every deadline uses a monotonic clock. The **remaining awake time and the absolute cap carry across retries**: a retry never restarts the budget.
- Long calls (reads that page, Git, uploads) get an idle limit that `progress`, data or credit resets, plus today's absolute cap. Quick actions keep a plain deadline.
- **Heartbeats are not sent from the service's main thread**, because a 20 s stall would silence them. Two options to settle in PR 16: the stall watch thread (already off the main thread) tells the helper "this service is stalled, request N is still queued", or the idle limit for actions is set above the stall watch's worst observed stall. Until then no deadline is shortened.

### 4.7 Recovery after sleep, wake and path changes

Three different events, handled apart:

- **Wake.** One coalesced signal from either `powerMonitor` resume (desktop) or the helper's own wake detection. A late timer tick alone is treated as a stall, not a wake, since a stall makes ticks late too. On wake: deadlines go on with their remaining awake time, refusal streaks and backoff are cleared, and the helper is asked for a fresh ping on every connection.
- **Path change.** Calls are not moved silently. A call still pinned to an old path either finishes there or ends as "didn't answer", and `RoutedClient` retries only what is safe: a read, or an attempt known to be unread. A durable write keeps its id and asks for its result.
- **Stall.** No recovery action, only the health numbers.
- **Streak breaker.** A count that looks free locally while the peer refuses is not enough to reset a connection. Only a refusal whose scope says `connection` while the helper reports the same pool as free leads to a rebuild of the counts, logged as `[place-reset]`.

### 4.8 Health numbers

A `net.health` method returns, per computer: event loop delay (p50, p99, max over a minute), the stall watch's recent stalls, places held and queue lengths by class at every layer (P0 to P5), evictions and parkings, and refusals by limit and scope. The Devices page shows one line per computer ("Responding in 12 ms, 9 of 32 places used"). Bots read the same method through a tool.

Access: a device sees only the numbers of computers it may use. Stack frames are shown only on the computer they came from; other devices get the frame count and the duration, not the frames.

## 5. Options considered

| | A. Raise the numbers | B. Fixed per-kind budgets with waiting | C. Guarantees from the helper up, with eviction on top (chosen) |
|---|---|---|---|
| Shape | Raise per-connection and per-endpoint limits towards 1024 | Each kind gets a fixed share that adds up exactly, and waits instead of refusing | Sections 4.1 to 4.4 |
| Each piece of state has one owner | Not met: six counters stay | Partly | Met: the helper owns transport places, the owner owns feeds, each with a stated contract |
| Rules kept by structure | Not met: leaks bite later | Partly: rule 3 by arithmetic only | Met: rule 1 by kept capacity at each layer |
| The next two features fit (phone terminals, a bot reading many threads) | Not met | Not met | Met: a new kind is a class |
| Parts replaceable alone | Met | Partly | Met |
| No compatibility layer left behind | Met | Met | Met once PR 17 runs |
| Cost | Helper change, memory per connection | More config | A helper contract change and a `parked` end reason |

A modest raise (PR 18) is still worth testing once the guarantees exist. On its own it does not cure #3091.

## 6. Guardrails: catch the next #3071

Every test here runs under Node with no display. **No test uses Xvfb**, so they run the same on animatrix-k and in CI. Tests that start processes are listed in `tests/test-lanes.json` as that file asks. The hosted full suite runs under `xvfb-run` (`.github/workflows/ci.yml:119`), but none of these tests may need it.

Each test is written to fail on today's code first, and is merged with an expected-failure marker that the fixing PR removes.

1. **Main-thread budget per status check.** Threads of 100 and 10,000 messages, 200 status checks each, measured as **event loop delay and the service thread's own CPU time**, not process-wide CPU. The large thread may cost at most 2x the small one, with a fixed ceiling per check tuned on the slowest runner and on animatrix-k. The same harness covers paged snapshots, lists reads and routed reply encoding.
2. **Pool admission, exact.** A pool test fills 24 long-lived streams and 8 running long calls. It then asserts: a user action gets a place by evicting exactly the expected background victim, with exactly one handoff; **the same test fails with eviction turned off**; a visible 25th subscription at the long-lived cap behaves as section 4.3 says; and a cancelled or late-binding requester releases the handoff exactly once.
3. **Two devices, many feeds.** Two readers each hold 16 actively read threads on one owner. A third reader opens its first thread and gets its snapshot read within 2 s, with no busy error.
4. **Helper admission, real helper.** With `MOUSSE_NET_HELPER` set: 128 streams across several connections, then a new connection's first incoming action is admitted; opposite-direction opens at 31; a mixed-version pair.
5. **Pinned owner, separate processes.** Owner and reader run as separate processes. The owner's main thread is blocked for 3 s, then 20 s. Actions sent during the block finish after it, with no busy error; the reader shows "responding slowly", not offline; the health numbers show the stall; afterwards actions answer within 1 s with no refusal streak.
6. **Approvals under load.** With the pool full of background feeds and a large image send in flight to the same thread, an approval gets through within 2 s, and a forced busy refusal shows "Sending..." and then succeeds on a quiet retry with the same request id.
7. **Parking, no churn.** A parked feed with repeated focus changes reopens once per focus, with no timed retries. A reader that predates `parked` is never evicted.
8. **Wake and path changes.** On a fake clock with separate wall and monotonic time: a lost reply after commit; duplicate wake signals; a full endpoint during path prepare; a failed prepare rolled back; a healthy quiet long call that must not time out.
9. **Durability.** Crash and replay for the net store worker: no ledger step lost, no side effect run twice.
10. **Limits add up.** Every client quota fits inside its parent at each layer (rule 3), so a constant change fails here and not on a laptop.
11. **Big-change reminder.** `scripts/verify.mjs` reminds the author to run tests 1, 2 and 5 when `handlers.ts`, `ThreadStreamAdapter.ts`, `MmsListsSource.ts`, `listRows.ts`, `connections.ts` or `session/client.ts` change.

## 7. Migration plan

Each PR merges on its own. The order puts truth and tests first, then guarantees, then eviction, then performance. No protection is loosened until the tests show its replacement works.

| # | PR | What it fixes for the person | Main files | Check |
|---|---|---|---|---|
| 1 | **Errors keep their kind.** Busy, timeouts and resets inside the engine no longer become "offline" (K1, K2); a refused subscription names its limit (K3). | No false "offline" followed by a 30 s wait | `session/client.ts`, `helper/connections.ts`, `computerErrors.ts` | `refusedStream.test.ts`, `pathHandoff.test.ts` |
| 2 | **Approvals and answers.** Quiet retry with the same request id; answers without images skip the send order; the card shows the real kind and "Sending..."; refusals logged (A1 to A3). | "Couldn't send your decision" mostly goes away, and says why when it doesn't | `BotThreadApprovals.tsx`, `usePermissionRequests.ts`, `OrchestratorChat.tsx`, `RoutedClient.ts` | Test 6 |
| 3 | **Local counters.** Held and waiting places by class at P1 to P5, the helper's per-endpoint use if it reports it, and a per-class count in the `[busy]` line. Logs and CLI only. | The next "busy" shows what held the places | `src/shared/net/busy.ts`, `connections.ts`, `ThreadStreamAdapter.ts`, `attachedThreads.ts` | Unit tests |
| 4 | **Failing regression tests.** Tests 1, 2, 3, 5, 6 and 10 with expected-failure markers. | Regressions like #3071 fail before merge | `tests/` | The tests, on `master` |
| 5 | **Large reads stop when abandoned.** A caller's cancel reaches the owner for cancellable reads; the owner stops the work, then releases the count exactly once. Durable writes and result recovery are unchanged (B3, B4). | Opening big threads repeatedly no longer blocks the next opens | `OwnerRoutes.ts`, `session/host.ts`, `RoutedClient.ts` | New test, `busyRetry.test.ts` |
| 6 | **Helper admission contract** (mousse-net, then the app). Interactive capacity kept before both helper limits, per-peer shares of the endpoint limit, fair scheduling, refusal scope in the reset, mixed-version handling (4.1). | Room for actions is guaranteed where the first refusal happens | mousse-net `limits.rs`, `conn.rs`; `appChannel.ts`, `connections.ts` | Test 4 |
| 7 | **Eviction on demand, reserve kept.** Victim choice, atomic handoff, generation-scoped close, `parked` end reason on the desktop reader; never tunnels or old clients (4.2). | Skimming many threads no longer starves actions | `connections.ts`, `attachedThreads.ts`, `ThreadStreamAdapter.ts` | Tests 2 and 7 |
| 8 | **`parked` on the phone.** The phone parks instead of retrying; phones that send the new capability become eligible victims. | Phones stop holding places for threads off screen | mousse-mobile | Test 7 on the phone core |
| 9 | **Thread open end to end.** Limits that add up at every layer, owner-wide fair eviction, snapshot fallback, aged queue (4.3). | A thread always opens, even when other devices hold every feed | `privateStreams.ts`, `ThreadStreamAdapter.ts`, `hub/service.ts`, `attachedThreads.ts` | Tests 3 and 10 |
| 10 | **Monotonic deadlines** that carry the remaining awake time across retries (W1). | No busy straight after a wake | `session/client.ts`, `RoutedClient.ts`, `tailscale.ts`, `pairing.ts`, `helper/supervisor.ts` | Test 8, clock part |
| 11 | **Path handoff.** Safe-only retries after a path change, durable ids kept, prepare rollback (W2, K2). | Network changes don't lose or repeat work | `sessions.ts`, `session/client.ts` | Test 8, path part |
| 12 | **Wake recovery.** Coalesced wake signal and the recovery pass; streak breaker on scoped refusals only (4.7). | Calls work within seconds of opening the laptop | `src/main/windowResume.ts`, `NetEngineService.ts` | Test 8, wake part |
| 13 | **Health on screen.** `net.health`, the Devices page line and a bot tool, with access checks and redacted stacks (4.8). | You and your bots see why a computer is slow | `daemonStallWatch.ts`, new `src/mms/diagnostics/loopHealth.ts`, Devices page | Unit tests, a DOM check |
| 14 | **Cheap main-thread wins** with byte-equal output (M3, M6, M9). | Fewer short stalls | `identity/crypto.ts`, `ThreadStreamAdapter.ts`, `rpcDispatcher.ts`, `handlers.ts` | Test 1, `identityFastPath.test.ts` |
| 15 | **Snapshot worker** (M2), then **lists worker** with per-reader projection (M4, M5), as two PRs. | Opening a long thread no longer freezes that computer for others | `ThreadStreamAdapter.ts`, `MmsListsSource.ts`, `listRows.ts` | Tests 1 and 5, stale-result tests, check on real data |
| 16 | **Net store worker** with FULL durability (M7), then **progress-based timeouts** once heartbeat semantics are settled (4.6), as two PRs. | Slow but working calls stop timing out; commits stop blocking answers | `net/store/database.ts`, `session/client.ts`, `session/host.ts` | Test 9, tests 5 and 8 |
| 17 | **Remove the stopgaps.** The app-side reserve goes once every supported helper keeps it (PR 6); per-kind caps become fairness shares. Only after tests 2 to 4 pass with the real helper on all platforms. | One set of rules instead of several | `connections.ts`, `privateStreams.ts`, `attachedThreads.ts` | Tests 2 to 4 and 10 |
| 18 | **Raise the limits**, only if endpoint load and memory measurements say it helps. | Fewer parkings with many terminals | `limits.ts`, mousse-net | Test 3 under load, memory check |

PRs 1 to 5 make failures honest and measurable and fix the cases already seen. PRs 6 to 9 give user actions their guarantee. PRs 10 to 12 handle sleep and network changes. PRs 13 to 16 make the service fast and visible. PRs 17 and 18 clean up.

**Thin slice.** PRs 1, 2 and 4 together: a user action in a full pool gets a clear, named result, and an approval is retried quietly, with tests that show both.

## 8. Open questions and what is not checked

- **#3091's exact cause is not proven.** Leads: P6 with P1 (16 feeds kept 10 minutes plus terminals, lists and the channel), and P0 (the per-endpoint limit across all devices). PR 3 will show which, if it happens again.
- **The 19:58 approval failure's kind is unknown** (A1). PR 2 makes the next one say.
- **Shipped phones**: current phone source retries held threads every 2 s and has no parked state. Every shipped build cannot be checked from source, which is why old clients are never evicted.
- **Heartbeat semantics** for progress-based timeouts are open (4.6).
- **Budgets in test 1** need one run on the slowest CI runner and on animatrix-k before they are fixed.
- **Design level.** The helper contract (PR 6) and the `parked` end reason (PRs 7 and 8) are hard to undo once phones and helpers ship against them. That makes them a level 3 design under `moostack/skills/design`, needing independent proposals and a council review before they are built. PRs 1 to 5 change no wire format.

## 9. Review responses (revision 1 review)

| Finding | Severity | Answer |
|---|---|---|
| R1: the helper resets streams before the app sees them, and has a 128 per-endpoint limit | Blocker | Agreed. Added P0. Guarantees now start in the helper (4.1, PR 6), counting old and preparing paths, fair across peers, with refusal scope carried back. The streak breaker no longer resets on a local count plus a remote refusal (4.7) |
| R2: PR 1 cut the reserve to 2, and its test could pass without eviction | Blocker | Agreed. The reserve stays at 8 until PR 17. Test 2 fills 24 long-lived plus 8 long calls, asserts the exact victim and one handoff, and must fail with eviction off |
| R3: opening a thread fails at owner and reader limits, not just the transport | Blocker | Agreed. New 4.3 and PR 9: every layer of an open is covered, with a bounded snapshot fallback, owner-wide fair eviction and an aged queue. Business limits are kept apart from transport guarantees |
| R4: a close is not an instant free place; tunnels carry live data; phone retries | Should | Agreed. Atomic handoff, generation-scoped close, `parked` end reason, tunnels and old clients never evicted (4.2), phone support in its own PR 8, test 7 for churn |
| R5: local cancel doesn't stop owner work | Should | Agreed. PR 5 propagates the cancel, stops the work, then releases exactly once; durable writes keep their ids |
| R6: wake, stall and path loss differ; heartbeats from a blocked thread can't work; budgets must not restart | Should | Agreed. 4.6 and 4.7 now treat them apart, carry remaining time across retries, retry only safe work, and leave heartbeat semantics open until PR 16 |
| R7: `synchronous=NORMAL` could replay operations after power loss | Blocker | Agreed. Dropped. FULL stays, the worker awaits each durability step, and test 9 checks crash and replay |
| R8: lists vary by reader | Blocker | Agreed. The worker shares inputs only and projects per reader; stale results are discarded; access rechecks stay. Health numbers are scoped and stacks redacted (4.8) |
| Corrections to section 2 | | Applied: P3 counts logical opens and can make room across kinds; the 2 s wait is one try inside a 30 s retry window; the channel already marks `interactive` and `bulk`; W2 rewritten (subscriptions move, old pools are separate); M7, M8 and M10 corrected; `:900` is per event |
| Order | | Adopted: errors and counters, failing tests, cancellation, helper admission, then eviction with the reserve kept, then the thread-open path; PR 5 of revision 1 split into clock, handoff and wake; PR 10 of revision 1 split into lists and net store |
| Approvals (added after the review) | | A1 to A3, 4.4, PR 2 and test 6 |
