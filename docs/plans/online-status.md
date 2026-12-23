# One online status per computer

Stage 2 of #2287. Design level 1: the council on #2287 already chose the direction (one status per computer, owned by the background service, pushed); this note fixes the shape and the slices.

## Problem

Each part of the app decides on its own whether another of the owner's computers is there. The engine directory asks whether this computer's own connection is ready; the Devices rows add the other computer's connection here; windows re-read the list at most every 15 s; lists back off 5–160 s; bots keep their own feed state; agent tools and `RoutedClient` check again with their own waits (#2279 polls every 150 ms). The answers disagree, and a computer that comes back is noticed late.

After the laptop wakes it connects to the PC at once (the helper sees the wake), but the PC calls the laptop only when its own wait for the laptop runs out, up to the helper's longest wait between tries (`MOUSSE_NET_KEEP_RETRY_MAX_MS`, 60 s). Until then the PC says the laptop is connecting or offline though the laptop's connection to it is up.

## Rules

1. Each paired computer has exactly one status in the background service, kept by `ComputerStatusBook` (`src/mms/netEngine/computerStatus.ts`).
2. A status changes only through `nextComputerStatus(status, event, now)`; nothing else writes one.
3. `online` means this computer can call it now: its own connection to it said hello and is open.
4. A connection that works is never hidden by an older fact: `online` wins over `denied`; only `update` (a version refusal) wins over `online`, because nothing of a cut-off computer is used.
5. `connecting` means a connection is coming: this computer's own is saying hello, or the other computer's connection here is up while this one's is not.
6. A computer this computer never calls (let in only, or the computer that added this one over SSH) is `not_used` here, whatever its links, and never `offline`, `online` or `connecting`; its links still show the incoming one. A call to it is refused at once with `computer_not_used`, whose words say to ask for access on that computer's card in Settings → Devices. The lists that show only what this computer can use (its threads and projects, Add to machine and Clone into, automations, bots, `computer_list`) leave it out. Run on shows it with the reason, and picking it opens its card.
7. When the other computer's connection here comes up while this computer cannot call it, this computer calls it back at once (over that same connection when it carries calls both ways), instead of waiting out the helper's backoff. Only for a finished pairing: one still being made is moved by its own steps.
8. Every change of a status is pushed to windows and to listeners in the service; nobody polls for it.
9. A removed pairing has no status.

## The state

```
ComputerStatus = { kind, since, lastSeenAt?, links: { out: 'down' | 'opening' | 'ready', in: boolean }, facts }
kind: 'offline' | 'connecting' | 'online' | 'update' (side: 'there' | 'here') | 'denied' | 'not_used'
```

`links` are the two directions; `facts` are what else decides the kind (whether this computer calls it, whether it still accepts this one, a version refusal). The kind follows from the links and facts by rules 3–6, inside the transition function, so the combinations are all defined in one place and tested as a table.

`lastSeenAt` moves to now whenever an event arrives while a link was up; a new status starts from the last-seen time the service already keeps on disk (`PeerPresence`).

## Events

| Event | Comes from |
|---|---|
| `out` (`down`, `opening`, `ready`) | `EngineSessions`: an outbound connection attached (hello pending), its client ready, any client closed |
| `in` (up or down) | `EngineSessions`: an inbound connection opened or closed |
| `version` (cut off `there`, `here`, or not) | the helper's version refusals, reread by `NetEngineService` |
| `accepted` (true or false) | pairing: the other computer refused or let this one in again |
| `calls` (true or false) | the pairing's row: which ways it is used |

`NetEngineService.syncStatus(node)` reads these facts after each session hook and each status change and feeds only the ones that differ, one event at a time, through the transition. Removal drops the entry.

## Who reads it

| Consumer | Today | With this |
|---|---|---|
| Engine directory `online()`, `connecting()` (so `PeerDirectory`, lists, bots, agent tools, `RoutedClient`) | sessions and refusals, each call | the status (2a) |
| Windows (`src/renderer/lib/computers.ts`, Run on menu) | `bridge.nodes`, read at most every 15 s | the pushed status, patched in at once (2b) |
| `RoutedClient` connect wait (#2279) and its wait after a lost link | 150 ms polls | wait for the status's next change (`PeerDirectory.nextChange`), within the same bounds (2c) |
| The bridge's router, lists, bots and terminals (`peerOnline`, `peerOffline`) | session hooks and the refusal reader | the status entering and leaving `online` (2c) |
| `PeerDirectory.online` (router, `MergedLists`, `RemoteBotRegistry`, automations) | the client's state | the status (2c) |
| Agent tools, `RemoteLaunchedThreads`, `RemoteSubagents`, `routed/remoteComputers.ts` and its probe | an `online` flag, an offline set built from failed calls, a probe that called silence "offline" | the status kind: a connecting computer is called (the call waits), the others are refused with their own reason, an online one that is silent "did not answer" (2c) |
| A thread of another computer with nothing to show (#1969) | "Couldn't reach" only after its read failed | its computer's status: unreachable says so with Retry at once, connecting shows it loading (2c) |

The kinds use the names of stage 1's error kinds, so a window has one vocabulary: `connecting`, `offline`, `denied`, `update` (an error says it as code `computer_needs_update`) and `not_used` ("No access to <computer>", code `computer_not_used`). `online` is the status alone.

## Options considered

- **A. Smallest change:** keep the reads where they are and only push a "changed" signal faster. Rejected: the parts still decide on their own, so they still disagree.
- **B. A status derived on every read from the live facts (a function, no stored state).** Cheap, but nothing can say when the status changed, so nothing can be pushed or waited for without polling.
- **C. One stored status per computer with one transition function (chosen).** Changes are events, so they can be pushed and waited for; the rules live in one function.

Marks for C: one owner (the book); rules kept by one function; the next features (stage 4 lists, stage 8 model lists refreshing on reconnect) subscribe to it without moving a boundary; the book can be replaced alone; no compatibility layer (v1 networking keeps its own connection table until it is retired under #1510).

## Not here

- Wake and network changes: the helper already pings every connection and redials at once with its backoff reset (mousse-net `app/changes.rs`). Nothing app-side is added.
- A connection the other side lost while asleep that still looks open here until the transport's idle timeout: a helper matter (probe outbound paths when the same computer connects in again), for mousse-net.
- v1 networking's devices.

## Slices

- **2a** (this PR): the status, its transition table, the book in `NetEngineService`, the engine directory reading it, the push to windows (`computers:status`) and the call back when the other computer connects in.
- **2b**: windows patch the pushed status into the computers store and the Run on menu, and drop the 15 s re-read for online state.
- **2c**: `RoutedClient`'s connect wait waits on the status; agent tools, `RemoteLaunchedThreads`, `remoteComputers.ts`, `MergedLists` and bots' availability read it and retry on its `online` change. Fixes #1969 as far as presence goes.
