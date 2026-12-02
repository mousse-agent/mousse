# Remove unrelated disk waits from thread sends

## Decision

**Use the existing async read worker when a send needs to load a thread.** Start with ordinary sends to threads that have no loaded session. Use the existing thread store to order reads after that thread's own pending saves and to check that the snapshot is current. Message acceptance still follows the durable send.

The synchronous read option adds a second reply path and leaves the daemon waiting during a slow read. Keep its narrow scope in the chosen design by routing only the reads needed for hydration to the reader. Repairs that need to save continue through the existing write path.

The worker spike established that these reads can proceed during another thread's save. Measure ordinary sends under load before claiming a user-visible speedup. Revisit the choice if the traces put most of the wait in a durable write or in workspace setup.

## What people experience

A person sends a message in thread B while another thread is streaming. If B needs to load its saved transcript, that read can wait for an unrelated save from thread A. Once B is ready, Mousse saves the new message and starts a turn or queues it behind B's current turn.

A repeated request returns the result of the first send. If the thread moves, is archived or deleted, or the send is refused while the load is in progress, Mousse applies its existing admission and error rules when it resumes. Stop and Undo keep their current ordering with the work they affect.

## What Mousse does today

- Mousse already finds the thread folder while the Run Engine's event database is locked. The folder is resolved by [ThreadDataStore](../../src/mms/data/ThreadDataStore.ts#L2872).
- Streaming transcript saves already run in the background. A regular send already warms a cold transcript on the read worker. The next synchronous load asks the **write** worker to check freshness. Before any synchronous request, that client drains earlier writes for all folders. [Send handler](../../src/mms/protocol/handlers.ts#L3531) · [Freshness check](../../src/mms/data/threadDb/threadDbStore.ts#L263) · [Worker request](../../src/mms/data/threadDb/threadDbClient.ts#L489) · [#2380](https://github.com/mousse-agent/mousse/pull/2380) · [#2386](https://github.com/mousse-agent/mousse/pull/2386)
- Three supporting reads also use the write worker. The first load checks for data written by an older Mousse version. A cold runtime loads its agents and tasks. A session with stale activity rereads the transcript before deciding whether to repair it. [Downgrade check](../../src/mms/data/ThreadDataStore.ts#L854) · [Runtime hydration](../../src/mms/runtime/ThreadRuntimeManager.ts#L121) · [Stale activity repair](../../src/mms/orchestrator/OrchestratorService.ts#L12107)
- The Run Engine has its own profile database. Accepting a new send requires writes there. The earlier SQLite lock probe showed that this separate write can also delay an acknowledgement. [Send admission](../../src/mms/orchestrator/OrchestratorService.ts#L15758) · [Profile database](../../src/mms/run/db/ProfileDatabase.ts#L109)

## Rules

1. A normal send to an unloaded thread B can hydrate the session and its runtime and reach Run Engine admission while A's transcript save is pending. A write specifically required to recover B still follows that write's existing rules.
2. A read of B accounts for an earlier save to B and for committed changes since its cache entry was loaded.
3. Per-thread cache state has one owner. If the entry or database changes while awaiting the read, a stale result cannot overwrite the newer entry.
4. After the await, the normal admission checks still validate the current thread. Concurrent sends share the loaded session and keep the current run and queue rules.
5. A send keeps its durable receipt and its existing queue or start behavior. Verify the queue item or start effect on the successful path. If recording the start effect fails, the existing direct-start fallback still applies. A retry still uses the same receipt.
6. A failed read follows the regular send error path. Archive, delete, Stop, Undo and shutdown keep their existing guarantees.
7. An already-loaded session keeps its fast path. The design uses the existing database schema, worker roles, RPC and legacy thread handling.

## Options

### A. Read the transcript asynchronously on the existing read worker (chosen)

The thread store owns the read and refresh. Use the existing asynchronous session-load hook and await B's pending save through the thread store's completion promise. That promise covers the period from registration to lock release. Capture the thread lifecycle generation and location before reading B. Check them and the cache revision before publishing a session from the result. The usual admission checks still run after hydration. [Save registration and completion](../../src/mms/data/ThreadDataStore.ts#L2395)

Use the reader for the downgrade fingerprint and the latest transcript. Pass the same snapshot to runtime hydration for agents and tasks. Route the stale-activity reread, including the read after a skipped repair, through the reader. When recovery needs to save a repair or preserve files from an older build, keep the existing write lock, lease checks and persistence behavior. A normal reopen should reach admission without falling back to the write worker for any of these reads.

Close the reader's file handle before moving or exporting the database, or follow the existing retry path when the file is busy. A read that raced with a move, export or delete cannot publish a session based on the old database. [Reader cleanup](../../src/mms/data/threadDb/threadDbWorkerMain.ts#L47) · [JSON export](../../src/mms/data/ThreadDataStore.ts#L884)

This lets unrelated work continue while B is reading. Its main cost is the await in session hydration. Cover a concurrent local cache update and two sends opening the same thread. An existing session should issue no new transcript request. Reverting the async entry point restores the existing path without a migration.

First slice through the regular send path on a thread with an existing SQLite transcript and no loaded session. Cover both a cold cache and a cache warmed by browsing. Keep a fresh snapshot on a cold load and measure any need for an incremental refresh on a warm cache.

### B. Route synchronous transcript reads to the existing read worker

Keep synchronous session hydration and add a synchronous request path to the read worker. The thread store still waits for an earlier save for B, then routes the freshness, downgrade, runtime and recovery reads to this path. This avoids A's write queue, but the daemon can still block on a long read or on other requests ahead of B on the read worker. It also adds a worker response path with its own timeout and shutdown behavior.

First slice through the synchronous freshness check. Verify what a cold load does separately before expanding the list of operations. Reverting the worker request path restores the existing transport without changing data.

## Decision rubric

| Criterion | A. Existing async read | B. Synchronous read |
| --- | --- | --- |
| One cache owner | Met. The existing store applies snapshots. | Met. The existing store applies snapshots. |
| Ordering enforced in one place | Met if the store waits for B's pending save and rejects superseded snapshots. | Met if the store waits for B's pending save before using the reader. |
| Fits work in flight | Met. Team message authors and model fallback still run through current admission. | Met. Those features keep their current call sites. |
| Reads can change independently | Met. Uses the existing read interface. | Partly met. Read-worker lifecycle also has to support blocking clients. |
| No permanent compatibility layer | Met. Each caller moves directly to the existing async entry point. | Met. Synchronous callers could use the existing worker through the new request mode. |
| B reads while A writes | Met at the storage boundary in the spike. | The same worker can read independently. The synchronous request mode still needs its own proof. |
| The daemon handles other work during a slow read | Met when the read worker is available. | Unmet. The daemon blocks until the read answers. |

The two nearby features are [Team message authors](https://github.com/mousse-agent/mousse/pull/871) and [fallback for models no longer offered](https://github.com/mousse-agent/mousse/pull/541). Apply both to the current session after loading it.

## Related work

- The existing async session-load hook is outside the author-attribution changes in #871. Keep the first change at that hook to avoid competing edits to the send handler. [#871](https://github.com/mousse-agent/mousse/pull/871)
- A branch already adds event-loop lag to turn timing. It starts at turn execution and uses the run's stored request time. To catch the wait here, the local capture needs receipt and acknowledgement timing ahead of turn execution. Mousse also logs call stacks for longer stalls. [Timing branch](https://github.com/mousse-agent/mousse/commit/c39334fd2) · [Stall diagnostics](https://github.com/mousse-agent/mousse/pull/2119)
- Title fixes, context usage, model fallback and early worktree preparation touch the orchestrator. Their changes address different paths. [#2590](https://github.com/mousse-agent/mousse/pull/2590) · [#2575](https://github.com/mousse-agent/mousse/pull/2575) · [#541](https://github.com/mousse-agent/mousse/pull/541) · [Early checkout branch](https://github.com/mousse-agent/mousse/commit/874beb82e)

## Proof and rollout

- **Spike on Windows.** Build the actual read and write workers from `bc4e5e6`. Hold a SQLite transaction open in the first thread's database and queue its transcript save. The existing read worker loaded the second thread before release. The current synchronous metadata request returned only after draining the pending write. A read of the first thread saw the earlier committed state until its save finished. This establishes the dependency, the alternative, and the need to await the target thread's own save at the storage boundary. It gives no production latency estimate.
- **Before changing the hot path.** Record the phases from receipt to durable acknowledgement, then to provider start, on a fresh profile and on read-only copies of real thread data, at idle and with overlapping replies. Reuse the current turn-boundary diagnostics. Review `origin/turn-send-timing` for overlapping diagnostics first. Track stalls from transcript-worker waits, the shared Run Engine database and workspace setup so the result names the wait that changed. Keep only timings and operation counts. [Existing turn timing](https://github.com/mousse-agent/mousse/pull/1719)
- **First implementation check.** In a regular send through the registered handler, hold A's transcript save open. Require B to finish loading both its session and runtime and reach Run Engine admission before releasing A. A raw transcript response alone is insufficient. When the acknowledgement arrives, check the durable receipt and its queue item or start effect. Repeat with B's prior save held before it is sent to the worker and after the worker starts it. Prove the load sees B's saved state in order. Use the worker's completion signal for ordering and measure acknowledgement and provider-start timing separately from pass/fail.
- **Regression check.** Run `node scripts/verify.mjs tests/threadDbWorker.test.ts tests/threadSaveInBackground.test.ts tests/run/orchestratorRunEngine.test.ts tests/run/turnBoundaryTiming.test.ts tests/resourceLifecycleAcceptanceProtocol.test.ts` alongside the new handler case. Cover an already-loaded session, a warmed cache with newer committed data, a cold runtime, a first load with legacy JSON beside the database, a stale activity row with and without a durable repair, a moved or deleted thread during the read, database replacement, an older JSON thread, and a duplicated send. On Windows, hold the reader open while exporting to JSON and verify the export succeeds after release or can be retried without changing the authoritative database. Compare idle and loaded send timings on Windows and a second supported platform before claiming a user-visible speedup.

If the representative trace shows that write-side work or the Run Engine commit dominates, reopen the design for that measured wait. The first slice only changes transcript reads.
