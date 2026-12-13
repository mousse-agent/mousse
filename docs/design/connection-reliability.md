# Connection reliability: no more "<computer> is busy"

Status: draft for discussion. Code references are checked against `master` at `9742d4a4a` (after #3096 and #3098). Nothing here is built yet.

## Summary

Your computers talk to each other over one connection per pair. Each connection has 32 places for things that are open at the same time. Some of those things are quick (send a message, check a thread's status). Others stay open for a long time: a thread you looked at, a terminal, the lists of threads and projects.

Today the long-lived things can fill the places and keep them for up to ten minutes after you stop looking at them. When a quick action then needs a place, it waits two seconds and gives up with "<computer> is busy". Nothing closes an old, unused stream to make room. Four different parts of the app count places, each in its own way, and only one of them, the one that actually refuses, has no way to free a place.

A second cause is the background service doing one long job (hashing, building a snapshot, signing) while every other request waits behind it. #3090 was one case of that. Sleep and wake add a third: the old path keeps its places for up to 25 minutes, and timers measured with the wall clock go wrong across a sleep.

The plan:

1. **Free a place when someone needs one.** When a user action or a thread on screen needs a place and none is free, close the stream that was used longest ago right away. Order: what is on screen stays, then what was used recently, then what is idle goes first. A closed stream reopens quietly when you look at it again. This is the first PR and the biggest win.
2. **One count of places, not four.** Every kind of stream shares one pool. A user action waits in line ahead of background work instead of being refused.
3. **Keep heavy work off the service's main thread**, so a long job never holds up an answer to another computer.
4. **Time out on lack of progress, not on the clock**, and use a clock that does not jump across a sleep.
5. **Recover cleanly after a wake** or a change of network path.
6. **Show the numbers**: how full each connection is, how long requests wait, and whether the service stalls, on the Devices page and to bots.
7. **Tests that fail when this breaks again**: a time budget per status check, a two-computer load test, and a test that blocks the service on purpose.

Section 7 lists 13 small PRs in the order they help you most. Each one can merge alone.

## 1. The problem

**Who cannot do what.** A person with several paired computers clicks a thread, sends a message or opens the Browser view on another computer, and gets "<computer> is busy. Try again in a moment." Sometimes it lasts for minutes (#3091: about 15 minutes after a laptop woke up). Retrying does not help, and nothing on screen says why.

**The flows that must work.**

- Open a thread that lives on another computer. Its transcript shows within a second or two, even when many other threads and terminals are open.
- Send a message, steer, stop or answer a question there. It goes through at once, or says plainly why not (offline, no access, needs update).
- Wake a laptop from sleep. Within seconds, the other computers show the right state and calls work. No call fails because of the sleep itself.
- Switch networks (Wi-Fi to tethering, VPN on or off). Calls in flight finish or retry quietly. New calls use the new path.
- Leave ten threads and four terminals open on another computer all day. User actions still go through.
- When something really is overloaded, the person sees which limit was hit and that it is being handled, and it clears on its own within seconds.

**Rules that must hold** (each one is checkable):

1. A user action (open a thread, send, steer, stop, answer, a status check of a thread on screen) is never refused because background streams hold the places.
2. A background stream can always be closed to make room. A stream for something on screen is closed only for another on-screen stream or a user action, and is reopened as soon as there is room.
3. Every limit a client can reach fits inside the limit of the layer below it. No combination of a device's own quotas can exceed its connection's places.
4. A place is given back when its caller gives up, when the path it was on is replaced, and when the connection closes. No place is held by a caller that no longer exists.
5. No single job holds the service's main thread for more than 50 ms. Anything longer runs in a worker or in slices.
6. A call fails as a timeout only when nothing has moved for its idle limit, or when its absolute cap is reached. Time spent asleep never counts as waiting.
7. Busy, offline and timeout keep their own kinds all the way to the window. A busy refusal never turns into "offline".
8. Each refusal names its limit and side, and the Devices page shows the live numbers for every limit.

**What is fixed and what is free.**

- Fixed: the wire protocol with the `mousse-net` helper must stay compatible with phones and older desktops for at least one release. Pairing, identity and the routed call API (`RoutedClient.call`, `callBot`, `openStream`) do not change shape.
- Free: every internal counter, the fixed reserve from #3098, the per-kind quotas, the idle timers, and how the service schedules its own work.
- Platforms: Windows, macOS, Linux and the phone app. Tests never need a display (no Xvfb; see section 6).
- Out of scope: relay capacity and pricing, and the v1 `net/sync` links (they are not on the engine call path).

## 2. Every way a call can fail as busy or time out today

"Proven" means a log, a profile or a repro showed it happen. "Theory" means the code allows it but nobody has caught it.

### 2.1 Stream places (the main cause of "busy")

Four parts of the app count stream places. None of them knows about the others.

| # | Where | Limit | Counts | What happens when full | Status |
|---|---|---|---|---|---|
| P1 | `src/mms/netEngine/helper/connections.ts:217` `SlotPool`, `:239` `ConnectionSlots` | `appStreamsPerConnection` 32 (`limits.ts:311`), both directions together | Every app stream on one connection: calls, thread and terminal feeds, tunnels | Own open waits `refusedStreamWaitMs` 2 s (`:358`), then fails `REFUSED_HERE`. An incoming open is refused at once (`:383`). **No eviction.** | Proven as the only thing that turns into busy in the #3091 repro (thread c2db1908): a stalled service alone did not |
| P2 | same, `:225`, `:233` | `appCallReserve` 8 (#3098): long-lived streams stop at 24 | `mousse.sub` and `mousse.tunnel` | A 25th long-lived stream waits, then fails | Theory: it moves the failure to the 25th long-lived stream. Long calls (blob, put, `runs.wait`, 10-minute Git calls) count as calls and can use up the reserve too |
| P3 | `src/mms/bridge/remote/privateStreams.ts:73` `PRIVATE_STREAM_QUOTA`, used in `ThreadStreamAdapter.ts:635` | Per reading device: 16 threads + 16 terminals + 1 lists + 1 channel = **34**; 32 threads in total; 96 per room | Owner side, per device and kind | Closes the device's unread thread streams, oldest *opened* first. Terminals are never closed; a 17th terminal is refused | Proven by arithmetic: 34 is more than the 32 places of the connection it rides on (P1) |
| P4 | `src/mms/bridge/routed/attachedThreads.ts:284` `makeRoom` | `PER_COMPUTER` 16, `IN_TOTAL` 32 (`:21`) | Reader side, thread streams | Closes the least recently used, unfocused first, **only when another thread stream opens** | Fact: a short call that needs a place never triggers it |
| P5 | `attachedThreads.ts:298` `touch` | `IDLE_MS` 10 min (`:20`) | Reader side, thread streams out of view | Keeps the stream, and its place, for 10 minutes | Lead for #3091, not proven: a laptop that skimmed 16+ threads holds them all for 10 minutes |
| P6 | mousse-net `STREAMS_PER_CONNECTION` (external repo, pinned by `native/net-helper/ENGINE_COMMIT`) | Helper's own cap, max 1024 | All streams | Refuses with `refused_stream`; the app retries (row B6) | Not checkable from this repo. The app's reserve (P2) is unknown to it |

**Why the existing eviction does not kick in on demand.** P3 and P4 each evict, but only when *another stream of the same kind* opens, and each against its own count. Neither is told when P1, the pool that refuses, is full. P1 knows how many places are held, but not which screen a stream belongs to or when it was last read, so it cannot pick a victim. Terminals and tunnels have no eviction anywhere.

### 2.2 Other busy refusals on the call path

| # | Where | Limit | Behaviour | Status |
|---|---|---|---|---|
| B1 | `src/mms/bridge/hub/service.ts:759` | `maxActiveRequests` 32, this computer, all targets | Refuses at once | Theory |
| B2 | `hub/service.ts:344`, `:1255`, `:1444`; `hub/inputs.ts:355` | listeners 64, inputs 8, attach rooms 8/16/32, owner attachments 64 | Refuses at once with plain `rate_limited` (no limit named) | Theory |
| B3 | `src/mms/bridge/routed/RoutedClient.ts:677-725`, `ROUTED_LARGE_READS_PER_CALLER` 2 (`src/shared/bridge/routed.ts:1292`) | Caller side, per target | Queues, but when one read comes back busy every waiter is rejected at once (`:723`) | Theory |
| B4 | `src/mms/bridge/routed/OwnerRoutes.ts:1066`, entered `:796`, left `:1017` | Owner side, 2 large reads per caller device | Refuses at once. The count is released only when the handler finishes, **not when the caller gives up**, so a slow read the caller abandoned still blocks the next two | Theory, plausible |
| B5 | `OwnerRoutes.ts:806-812` | One large staged save per device | Refuses; a write, so never retried | Theory |
| B6 | `src/mms/netEngine/session/client.ts:563-582` | `busyRetryMs` 30 s, backoff 50 ms to 1 s | Reopens a refused stream quietly, then busy. Retries stay on the connection captured at the start, even after a path switch (`:500`) | Proven mechanism (#3098 tests) |
| B7 | `RoutedClient.ts:893-902` | Read retries 250 ms to 4 s | Reads retry with a new id; writes never do | Proven mechanism |
| B8 | `src/mms/netEngine/helper/appChannel.ts:203` | `appControlQueueBytes` 4 MiB, whole helper | Refuses at once | Theory |
| B9 | `src/mms/bridge/remote/RemoteApi.ts:229`, `:231`, `:337` | runs 64, one per thread, steer queue 32 or 128 KiB | Refuses at once (older `bridge.dispatch` path) | Theory |
| B10 | `src/mms/net/store/streams.ts:440`, `:511`; `blobs.ts:58`, `:62` | 32 snapshot readers per process, 8 incomplete stages, 8 pending uploads | Refuses at once | Theory |

### 2.3 Failures that come out as the wrong kind

| # | Where | What | Status |
|---|---|---|---|
| K1 | `connections.ts:356` `stream.failed(code)`, then `client.ts:584` `linkLost` (`:628`) | A full control queue (B8), the 15 s `appRequestDeadlineMs` on `stream.open`, or any other helper error ends as `peer_offline`. `RoutedClient` then waits up to 30 s for a link that never went away | Theory, from the code |
| K2 | `client.ts:717` (path-switch prepare) | A refused open during a path switch fails the switch as `peer_offline`, and the old path stays in use | Theory |
| K3 | `client.ts:830` | A refused subscription fails with `rate_limited` but names no limit and is not retried there | Proven by reading; `attachedThreads.ts:380` retries later (`retrySoon`, `:342`) |

### 2.4 The service's main thread

Every remote call is answered on the service's main event loop. There is no priority between methods and no per-method cap. The dispatcher (`src/mms/protocol/handlers.ts:2583` `dispatchOwnedMethod`) is a plain switch. So any long synchronous job delays every answer, including status checks from other computers.

| # | Where | Cost grows with | How often | Status |
|---|---|---|---|---|
| M1 | `transcriptMark`, was `handlers.ts` | Transcript size | Every status check | **Proven** (#3090 profile, 86% of busy time). Fixed in #3096 with a revision number |
| M2 | `ThreadStreamAdapter.ts:1142` `buildSnapshot`, `:1180` sha256 of all bytes, `:763` first snapshot on open, `:1166` refresh | Transcript size | Each stream open, each refresh after 48 KiB | **Proven** before 09445b462 (3-5 s). Storing is now sliced into 8 ms steps (`:255`), but building, encoding and hashing still run in one go |
| M3 | `ThreadStreamAdapter.ts:1061-1076`, `src/mms/net/identity/crypto.ts:56` | Records | Each record: Ed25519 sign with `createPrivateKey` parsed every time, sha256, verify, and a roster check that deep-copies the roster (`:1046`) | Theory |
| M4 | `src/mms/bridge/remote/MmsListsSource.ts:368-409` | Threads x reading computers | Each change (40 ms settle) and every 15 s: rebuilds lists, two stringify-and-hash passes, a third stringify | Theory |
| M5 | `src/mms/bridge/routed/listRows.ts:346` `fitSnapshot` | Threads (up to quadratic in lineage) | Every 30 s per changed computer, up to 20 stringifies of a multi-MB snapshot | Theory |
| M6 | `OwnerRoutes.ts:920`/`:1468`, `src/mms/net/sync/rpcDispatcher.ts:261` `canonicalJson`, `pages.ts:37` | Reply size | Each routed reply: 2-3 full encodes | Theory |
| M7 | `src/mms/net/store/database.ts:109` | Writes | `node:sqlite` `DatabaseSync` on the main thread, `synchronous=FULL`, `busy_timeout=5000`: each commit is an fsync, and a lock held elsewhere can block up to 5 s. One commit per remote call (`rpcDispatcher.ts:250`, `executions.ts:40`) | Theory |
| M8 | `database.ts:353-392` VACUUM | Database size | Once per database | Proven by its own measurement (seconds at 128 MiB) |
| M9 | `handlers.ts:6825-6842` `threads.inventory`; `handlers.ts:2143` admission | Threads | Sync `existsSync`/`lstatSync`/`readFileSync` per record per call; a sync stat per unknown id per request | Theory |
| M10 | `src/mms/data/threadDbClient.ts:426-436` | Queue in the writer worker | A sync save blocks with `Atomics.wait` (up to 120 s) behind any queued background commit | Theory |
| M11 | `src/mms/data/threadRecords.ts:66-97` | Threads | Each receipt release and cleanup: a `statSync` per thread, plus a blocking call to the writer for changed ones | Proven earlier ("seconds with a few hundred threads"), now cached |
| M12 | `spawnGitSync` (`gitPolicy.ts:153`, `workingTreeStatus.ts:54`, `actions/snapshots.ts:278`) | Repo size | Checkpoints and policy checks | Measured inside turns only (`[turn-boundary]` lines) |

A stalled main thread on its own did not produce "busy" in the #3091 repro. It makes calls slow, and slow calls hold their places longer, which fills P1 sooner. So M-rows feed P-rows. They are also #2118 (the service freezing for a minute and being replaced).

### 2.5 Sleep, wake and path switches

| # | Where | What | Status |
|---|---|---|---|
| W1 | `client.ts:492`, `:552`, `:565-569`; also `transports/tailscale.ts:187`, `pairing.ts:2325`, `helper/supervisor.ts:137` | Deadlines use `Date.now()`, timers do not count suspend time on Linux. A call that spans a sleep gets a negative time left on its first refusal after wake and fails busy at once | Theory, from the code |
| W2 | `sessions.ts:115-126`, `pathDrainMs` 25 min (`limits.ts:344`) | After a path switch, the old path drains for up to 25 minutes of awake time and keeps its places | Theory. Fits #3091's three switches in 6 s and 15 minutes of busy |
| W3 | `connections.ts:634`, `:828` `close('refused')`; shared `ConnectionSlots` on both-ways connections | App-side close clears waiters but leaves started streams counted until `conn.down` | Theory |
| W4 | `connections.ts:410` | Closing a connection does not fail queued opens; they end only through the client's `onClose` | Theory |
| W5 | `docs/plans/online-status.md:71` | A connection the other side lost while asleep looks open here until the transport's idle timeout, so calls pinned to it wait their full deadline | Known gap |
| W6 | (absent) | No app code reacts to wake for networking. `powerMonitor` is used only to reload windows (`src/main/windowResume.ts:117`). The helper pings and redials after wake | Fact |
| W7 | (absent) | A long run of refusals never resets anything. Refusals only make busy errors and rate-limited log lines (`src/shared/net/busy.ts:43`) | Fact |

### 2.6 Deadlines

About 20 deadlines sit on the call path (`RoutedClient.ts:61-151`, `:245`, `:584`, `:604`, `:619`, `:831`, `:991`; `appChannel.ts:208`; `session/host.ts:313`; `limits.ts:292-302`; `hub/service.ts:620`, `:798`; `hub/engine.ts:149`). The default is 60 s, Git and publish calls get 10 minutes, and a routed call's total is its deadline plus a 30 s reconnect window. **None of them resets on progress** except upload idle (`uploadIdleMs`). An rpc `progress` message does not reset the exchange timer (`client.ts:594`). A slow but working call times out the same as a dead one.

### 2.7 What we can see today

- Stall watch (`src/cli/daemonStallWatch.ts:51`): 2 s threshold, writes `[warn:stall]` with a stack to `daemon.log` only. It misses stalls under 2 s. Nothing measures event loop delay (no `monitorEventLoopDelay`).
- Busy lines (`src/shared/net/busy.ts`): one line per limit every 10 s, with held and waiting counts, but not split by kind (threads vs terminals vs tunnels vs calls).
- Devices page: online state and the helper's ping time (`src/shared/netEngine/local.ts:741`, `engineRows.ts:359`). The ping is answered by the helper, so it looks fine while the service is stuck. No place use or queue depth reaches the UI or bots.

## 3. What is wrong at the root

Places on a connection are a shared resource, but four parts each keep their own count (P1, P3, P4, P6). The part that refuses (P1) cannot free anything, and the parts that can free things (P3, P4) never hear that P1 is full. On top of that, every remote answer shares one main thread with heavy jobs, and every deadline measures wall-clock time instead of progress. Each fix so far (#2482, #2486, #3098) tuned one of these numbers. None gave the pool an owner.

## 4. Target design

### 4.1 One place manager per connection, which evicts on demand (centre of the design)

A single `PlaceManager` per helper connection becomes the only owner of app places. It replaces `SlotPool`'s counting, P2's reserve and P4's per-computer cap, and P3 becomes a per-device fairness check that asks the manager instead of counting on its own.

Every stream that asks for a place says what it is for:

| Class | Examples | May be evicted? |
|---|---|---|
| `action` | send, steer, stop, answer, open-thread snapshot read, a status check for a thread on screen, a CLI call | Never; it is short |
| `visible` | the feed of a thread on screen, a terminal on screen, the lists stream, the channel stream | Only for another `action` or `visible` stream, and only if nothing lower is left |
| `background` | a thread feed off screen, a hidden terminal, a tunnel with no traffic, prefetch | Yes, first |
| `bulk` | blob transfer, staged upload, large read, `runs.wait`, long Git calls | Not evicted, but capped to a share of the pool (say a quarter) so it cannot crowd out actions |

When a stream needs a place and none is free:

1. If the requester is `action` or `visible`, close the `background` stream that was used longest ago, right away. "Used" means last data sent or read, not when it was opened (P3 ranks by open order today). Then `visible` streams not touched recently, if the requester is `action`.
2. If nothing can be evicted, wait in a priority line (actions first) up to the call's own deadline, not a fixed 2 s. Refuse only when the deadline cannot be met, and name the limit.

A feed that was closed this way ends with the existing `cancelled` code (`PRIVATE_STREAM_END`). The reader marks the thread "will reopen" and reopens it the moment it is on screen again, which `attachedThreads.ts` already does for a dropped stream (`retrySoon`). The 10-minute idle hold (P5) stays only as a memory saver. It no longer matters for places, because an idle stream gives way the moment something needs its place.

Classes change while a stream is open: a thread scrolled off screen goes from `visible` to `background`. The reader sends a small `stream.priority` hint over the existing channel stream when focus changes. The owner side keeps its own copy of the class for streams it serves, so either end can evict.

**Why one shared pool rather than fixed per-kind caps.** Fixed caps (16 threads + 16 terminals + 1 + 1) either add up to more than the pool (today: 34 > 32, which breaks rule 3) or leave places empty that another kind needs. One pool with classes and on-demand eviction uses every place and still keeps actions safe. Per-device fairness stays as a soft share: one device cannot hold more than, say, three quarters of an owner's `visible` places while another device is waiting.

**The helper.** The external helper's cap (P6) stays as the hard limit, and the app's pool is set to match it exactly. Incoming opens from the other side go through the same manager: instead of a flat refusal (`connections.ts:383`), the receiving side may evict its own `background` streams for an incoming `action`. This needs the open to carry its class. Older peers that send no class are treated as `action` for rpc labels and `background` for `mousse.sub`/`mousse.tunnel`, which is what P2 assumes today.

### 4.2 A control lane

`mousse.hello` already has its own 4 places (`controlStreamsPerConnection`) and bots have 16. The design keeps those and adds the `action` class above as the user-facing lane inside the app pool. A separate transport-level lane (its own QUIC stream budget) is not needed once eviction exists: an `action` always finds a place within one eviction. Revisit only if section 6's load test shows actions waiting more than 200 ms with eviction in place.

On the service side, remote requests go through a small scheduler in front of `dispatchOwnedMethod`. `action` requests jump ahead of queued `bulk` and background work (list rebuilds, snapshot refreshes). This only helps when work is actually queued, so 4.3 matters more.

### 4.3 Heavy work off the main thread

Rule 5: no job over 50 ms on the service's main thread. In order of likely gain:

- **Keys and roster (M3).** Parse private keys once and keep the `KeyObject`. Hand out a frozen roster instead of copying it each time. Cheap, no worker needed.
- **Snapshots (M2).** Build, encode, hash and sign display snapshots in a snapshot worker. The main thread sends the source rows (or a thread.db position the worker reads itself) and gets back the sealed chunks.
- **Lists (M4, M5).** Build, compare and hash lists in the same worker, once per change for all readers, not once per reader.
- **Replies (M6).** Encode once: measure size from the encoded bytes and reuse them for paging and canonical form.
- **Net store (M7).** Move the net `DatabaseSync` behind the same worker pattern as `thread.db` (`threadDbClient.ts`), with async commits for executions. `synchronous=NORMAL` in WAL mode is safe for this data and drops the fsync per commit.
- **File checks (M9).** Async fs in `threads.inventory` and admission, or answer from the in-memory index.

The stall watch's `[warn:stall]` stacks pick the next target after each step.

### 4.4 Timeouts that follow progress

- Every deadline is measured with a monotonic clock that does not count sleep (`performance.now()` in Node, with a wake check, see 4.5). `src/mms/net/clock.ts` already has `monotonic`. The engine and routed client use it instead of `Date.now()`.
- Every call has two limits: an **idle limit** (no message, progress or byte for N seconds: 15 s for actions, 60 s for bulk) and an **absolute cap** (today's long values, kept as a safety net). Any `progress` message, byte of data or keepalive resets the idle timer, as `uploadIdleMs` does already.
- The owner sends a `progress` heartbeat every 5 s for any handler still running, so a slow but working call never looks dead.
- Busy, offline and timeout keep their kinds end to end (fixes K1, K2): `linkLost` returns `peer_offline` only when the connection itself is down.

### 4.5 Clean recovery after sleep, wake and path changes

- **Notice the wake.** The service watches for a timer that fires much later than asked (more than 5 s late on a 1 s tick), and the desktop app forwards `powerMonitor` `resume`. Either one starts a recovery pass.
- **Recovery pass.** Restart every running deadline from now (time asleep is not waiting). Clear refusal streaks and backoff. Ask the helper for a fresh ping on every connection. Calls pinned to a path that has not answered within 5 s move to the current path, or fail as "didn't answer" so `RoutedClient` retries them.
- **Path switch.** When subscriptions have moved to the new path, the old path gives back their places at once. Only calls still running on it keep places, and those calls move on their next retry instead of staying pinned (B6). `pathDrainMs` drops from 25 minutes to about 60 s of no traffic.
- **Streak breaker.** If one connection refuses every call for 30 s while its pool shows free places (accounting drift), the manager rebuilds its counts from the streams that really exist. If counts still say full, it asks the helper to reopen the connection. A rebuild or reopen is logged as `[place-reset]`.

### 4.6 Health numbers people and bots can read

A `net.health` protocol method returns, per computer:

- the service's event loop delay (p50, p99 and max over the last minute, from `monitorEventLoopDelay`) and the share of time the loop was busy;
- the stall watch's last stalls (time, length, top frames), with the threshold lowered to 250 ms for counting and kept at 2 s for stack samples;
- per connection: places held by class, the line length by class, evictions and refusals in the last 10 minutes by limit, and the oldest wait;
- per limit in section 2: its value, its current use and its refusals.

The Devices page shows one line per computer ("Responding in 12 ms, 9 of 32 places used") and a details panel. Bots read the same method through a tool, so a bot can say "the PC is busy because its service stalled for 3 s at 14:02" instead of guessing. The `[busy]` log line also gets a per-class count (threads, terminals, tunnels, calls, bulk).

## 5. Options considered

| | A. Smallest change: raise the numbers | B. Fixed per-kind budgets with waiting | C. One pool per connection with classes and on-demand eviction (chosen) |
|---|---|---|---|
| Shape | Raise `appStreamsPerConnection` towards 1024 as #3091 asked, keep everything else | Give each kind its own fixed share that adds up to exactly 32, and wait in line instead of refusing | Section 4.1 |
| Each piece of state has one owner | Not met: four counters stay | Partly: still two layers | Met: the manager owns places |
| Rules kept by structure | Not met: leaks just take longer to bite | Partly: rule 3 by arithmetic, but rule 1 only if shares are right | Met: rule 1 by eviction order |
| The next two features fit (phone terminals, a bot reading many threads) | Not met: each adds to the sum | Not met: each needs a new share | Met: a new kind is a class |
| Parts replaceable alone | Met | Partly | Met |
| No compatibility layer left behind | Met | Met | Met, as long as PR 12 removes the old caps (see section 7) |
| Cost | Needs a mousse-net change (ceiling 1024), more memory per connection | Same wire, more config | A wire field for class (optional, older peers get a default) |

Option A is still worth taking partly: a modest raise (32 to 64) once the manager exists, because a stream place is cheap in the helper. It does not rule out the failure on its own.

## 6. Guardrails: catch the next #3071

All of these run under Node with no display. **No test here uses Xvfb**, so they run on animatrix-k and in CI the same way. They run with `node scripts/verify.mjs`; any that start subprocesses (the real-helper variants) are listed in `tests/test-lanes.json` as that file asks. The hosted full suite runs under `xvfb-run` (`.github/workflows/ci.yml:119`), but these tests must not need it.

1. **Main-thread budget per status check.** `tests/perf/statusCheckBudget.test.ts`. Builds threads with 100 and 10,000 messages, runs 200 `thread.snapshot { statusOnly: true }` on each, and measures main-thread CPU time (`process.cpuUsage()` around the batch). It asserts that the large thread costs no more than 2x the small one, and that the mean stays under a fixed budget (start at 1 ms per check, tuned on the slowest CI runner). Comparing two sizes catches a cost that grows with transcript size, which is what #3071 brought in, without being flaky on slow machines. The same harness covers `thread.snapshot` with `newest`, `lists` reads and a routed reply encode.
2. **Two-computer load test.** `tests/netEngine/checks/loadMix.test.ts` on the existing `Fabric` (`tests/netEngine/checks/harness.ts:239`) with `FakeHelper`, so it needs no network or display. Computer B opens 40 threads, 20 terminals, the lists and two tunnels on computer A, scrolls through them (focus changes), and meanwhile sends 200 user actions. It asserts that no action is refused, that p99 action wait for a place is under 200 ms, that evictions only ever close `background` streams, and that every place is returned at the end (held count back to the hello streams). A variant runs the same mix with `MOUSSE_NET_HELPER` set, against the real helper. The Docker harness `scripts/xdev-e2e.mjs` (#2470) gets the same scenario as a nightly check across real processes.
3. **Pinned main thread on purpose.** `tests/netEngine/checks/pinnedOwner.test.ts`. The owner's main thread is blocked with a busy loop for 3 s (and in a second case for 20 s) while the reader sends actions. It asserts: actions sent during the block finish after it ends, without a busy error; the reader shows "responding slowly", not offline; the stall watch and `net.health` report the stall with its stack; and after the block, actions answer within 1 s and no refusal streak follows. This is the #3090 and #3091 chain in one test.
4. **Sleep and path switch.** `tests/netEngine/checks/wakeRecovery.test.ts` on a fake clock (`tests/net/harness/FakeClock.ts` has wall and monotonic clocks): jump the wall clock by 30 minutes without moving the monotonic one, then switch paths three times in 6 s as in #3091. Assert no call fails busy, the old path's places come back within 60 s, and calls work at once afterwards.
5. **Limits add up.** A plain unit test that every client-side quota fits inside the pool and every share inside its parent (rule 3), so a future constant change fails here rather than on someone's laptop.
6. **Big-change rule.** A PR that touches `handlers.ts`, `ThreadStreamAdapter.ts`, `MmsListsSource.ts`, `listRows.ts`, `connections.ts` or `client.ts` names tests 1-3 in its Verification section. `scripts/verify.mjs` prints a reminder when those paths change.

## 7. Migration plan

Each PR merges alone and ships the fix named in its row. The order is by how much it helps the person, not by layer.

| # | PR | What it fixes for the person | Main files | Check |
|---|---|---|---|---|
| 1 | **Evict on demand.** `SlotPool` learns each stream's class (`action`, `visible`, `background`) and last-use time; a call or a visible feed that finds no place closes the least recently used background stream at once instead of waiting 2 s. The fixed reserve drops from 8 to 2 as a floor. The reader reopens an evicted feed when its thread is on screen. | "Busy" after skimming many threads or after wake mostly goes away. Biggest single win | `helper/connections.ts`, `attachedThreads.ts`, `session/client.ts` | Load test 2 (first version), `refusedStream.test.ts`, `pathHandoff.test.ts` |
| 2 | **Limits that add up, and a clearer busy line.** Client quotas fit inside the pool (`PRIVATE_STREAM_QUOTA` terminals and threads share one budget of the pool size); terminals off screen become `background`. The `[busy]` line counts held places by class. | No device can ask for more places than its connection has. Busy reports say what held the places | `privateStreams.ts`, `ThreadStreamAdapter.ts`, `src/shared/net/busy.ts` | Test 5, `snapshotPlaces.test.ts` |
| 3 | **Large reads let go when the caller gives up.** The owner releases a large-read count when the call's signal aborts (B4); the caller's line stops rejecting every waiter when one read is busy (B3). | Opening a big thread twice in a row no longer blocks the next opens | `OwnerRoutes.ts`, `RoutedClient.ts` | New `largeReadRelease.test.ts`, `busyRetry.test.ts` |
| 4 | **Errors keep their kind.** Busy and timeouts inside the engine no longer turn into "offline" (K1, K2); a refused subscription names its limit (K3). | No more false "offline" followed by a 30 s wait | `session/client.ts`, `helper/connections.ts`, `computerErrors.ts` | `refusedStream.test.ts`, new cases in `pathHandoff.test.ts` |
| 5 | **Wake and path switch recovery.** Monotonic deadlines (W1), a wake check and recovery pass, old path gives back subscription places at once and drains in 60 s (W2), app-side close releases started streams (W3, W4), streak breaker. | Calls work within seconds of opening the laptop | `session/client.ts`, `sessions.ts`, `helper/connections.ts`, `src/mms/net/clock.ts`, `src/main/windowResume.ts` | Test 4 |
| 6 | **Health numbers.** Event loop delay, stall list, places and lines by class, refusals by limit, through `net.health`; a line on the Devices page; a bot tool. | You and your bots can see why a computer is slow | `daemonStallWatch.ts`, new `src/mms/diagnostics/loopHealth.ts`, `NetEngineService.ts`, Devices page | Unit tests for the method, a DOM check of the Devices line |
| 7 | **Guardrail tests.** Tests 1 and 3 from section 6, plus the full load test. | Regressions like #3071 fail before merge | `tests/perf/`, `tests/netEngine/checks/` | The tests themselves, run on `master` first to set budgets |
| 8 | **Cheap main-thread wins.** Cached `KeyObject`s, a frozen roster instead of copies (M3), one encode per routed reply (M6), async fs in inventory and admission (M9). | Fewer short stalls while threads stream | `identity/crypto.ts`, `ThreadStreamAdapter.ts`, `rpcDispatcher.ts`, `OwnerRoutes.ts`, `handlers.ts` | Test 1, `identityFastPath.test.ts` |
| 9 | **Snapshot worker.** Build, encode, hash and sign display snapshots off the main thread (M2). | Opening a long thread on another computer no longer freezes that computer for others | `ThreadStreamAdapter.ts`, new worker | Test 3, `snapshotAcrossTurns.test.ts`, check on real data |
| 10 | **Lists and net store off the main thread.** List builds in the worker once for all readers (M4, M5); the net database behind a worker with async commits (M7). | A computer with many threads and readers stays responsive | `MmsListsSource.ts`, `listRows.ts`, `mergedLists.ts`, `net/store/database.ts` | Test 1 for lists, test 2, check on real data |
| 11 | **Timeouts follow progress.** Idle limit plus absolute cap on every call; owner heartbeat every 5 s; service-side request scheduler that puts actions first. | Slow but working calls (big reads, Git) stop timing out | `session/client.ts`, `session/host.ts`, `RoutedClient.ts`, `handlers.ts` | Tests 2 and 3, `pathSwitch.test.ts` |
| 12 | **One pool, classes on the wire.** The place manager owns all app places on both ends; opens carry their class; incoming actions can evict the receiver's background streams; a matching mousse-net change. Removes the reserve, the per-computer cap in `attachedThreads.ts` and per-kind caps in `PRIVATE_STREAM_QUOTA` (kept only as fairness shares). | Rule 1 holds by structure in both directions | `helper/connections.ts`, `appChannel.ts`, mousse-net | Tests 2 and 5 with `MOUSSE_NET_HELPER`, `xdev-e2e` |
| 13 | **Raise the pool.** 32 to 64 places per connection once PR 12 is in, if test 2 shows it helps. | Fewer evictions with many terminals | `limits.ts`, mousse-net | Test 2 |

PRs 1 to 5 fix what people hit today. PRs 6 and 7 make the next problem visible and stop regressions. PRs 8 to 11 remove the main-thread cause. PRs 12 and 13 finish the shape and remove the stopgaps from earlier PRs (the reserve and the per-kind caps), so nothing is left as a compatibility layer.

**Thin slice.** PR 1 alone, tested with the first version of load test 2: a reader holds 30 background thread feeds, sends one action, and the action gets a place by evicting the oldest feed, in under 50 ms.

## 8. Open questions and what is not checked

- **#3091's exact cause is not proven.** The best lead is P5 plus P3/P1 (16 thread feeds held 10 minutes, plus terminals, lists and the channel, against 32 places). W2 (the old path's places held through three path switches) also fits the timeline. PR 1 and PR 5 cover both. PR 6 will show which one it was if it happens again.
- **The helper's own counting** (P6, mousse-net) is not visible from this repo. PR 12 needs a matching change there, and the eviction in PRs 1 to 5 assumes the app's count matches the helper's.
- **Phones** open private streams through the same owner code (P3). Their reader must reopen an evicted feed when it comes back on screen. Shipped phones already reopen on any end (`PRIVATE_STREAM_END` comment), but this is not checked on a device.
- **Budgets in test 1** need one run on the slowest CI runner and on animatrix-k before they are fixed.
- **Design level.** The wire change in PR 12 is costly to undo once phones ship against it, which makes that part a level 3 design under `moostack/skills/design`. This draft was written by one author. PRs 1 to 11 do not change the wire and can start from this document. PR 12 should get independent proposals and a council review before it is built.

## Related

#3090, #3091, #3071, #3096, #3098, #2287 (one online status and one way to call), #2118 (main-thread freezes), #2854 (file threads tied up by a hung drive), #2482 and #2486 (busy within 2 s), `docs/plans/online-status.md`.
