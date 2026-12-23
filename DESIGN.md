# Thread forking design

This document defines the architecture for thread forking: code seeding, checkpoint pinning, and applet inheritance.

## Core concepts

1. **Fork.** A fork branches a source thread after a finished run (`completed`, `failed`, `interrupted`, or `cancelled`) into a new thread or a side chat. Every entry point (`/fork`, "Fork from here" on any finished turn, side chat, `thread_fork`, and remote fork) calls the same operation with the same inputs: `sourceThreadId`, optional `atRunOrdinal` (default `'latest_stable'`), optional `title`, `clientRequestId`, and optional `sideChat`.
2. **Self-contained snapshot at fork time.** When a fork is staged, it receives its own durable copies of everything the source had up to the fork run:
   - Inherited messages (visible messages up to `sourceRun`, after the last `/clear`, cloned with new ids and `inherited` provenance), followed by one `context_handoff` marker.
   - Inherited applets (every applet revision shown in those inherited messages, its `previousRevisionId` chain, its saved state, and `index.json` heads set to the latest inherited revision per applet), written into the fork's own `AppletStore` with `bundle.threadId` set to the fork's id.
   - An optional pinned code checkpoint (`refs/mousse/threads/<forkId>/fork-checkpoint` and `fork-checkpoint.json`) when the source has a live worktree on disk and a live checkpoint representing the code right after `sourceRun`.
3. **Single code-seeding rule.** Callers never choose or negotiate a seed mode. The daemon picks the best available code seed automatically:
   - If the fork is a side chat, runs in `project-folder` placement, is not Git-backed, or the source has no live worktree on disk (`workspace.json` `lifecycle === 'ready'` and `existsSync(worktreePath)`), nothing is pinned. Side chats share the parent checkout; ordinary forks provision from the project's primary HEAD when their first turn runs.
   - If the source has a live worktree on disk, resolve the checkpoint for `sourceRun`:
     1. `sourceRun`'s own finished code action (`scope !== 'conversation'`, `state !== 'running'`, non-empty `endSha`).
     2. Otherwise, if `sourceRun` did not dispatch uncheckpointed tools (`!(scope === 'conversation' && externalEffects.length > 0)`), walk preceding runs of the source thread in reverse order until hitting either a finished code action (use it) or an uncheckpointed tool turn / incomplete code action (stop, no checkpoint).
   - When a checkpoint is found, pin it under the repository lease before committing the fork transfer. If the source Undo ref already expired or is pending release, treat it as unpinned rather than refusing the fork.
   - When the fork's first turn seeds its workspace, there are only two paths:
     1. `pinnedCheckpoint === true`: provision strictly from the fork's own `fork-checkpoint.json` and `refs/mousse/threads/<forkId>/fork-checkpoint` (fail if the accepted pin was tampered with or lost), record `seed: { kind: 'checkpoint', sha, actionId }`, and retire the pin.
     2. Unpinned: if the source still has a live worktree on disk (`lifecycle === 'ready'` and `existsSync(worktreePath)`), provision from that worktree's current `HEAD` (`seed: { kind: 'source_head', sha }`); otherwise provision from the primary checkout (`seed: { kind: 'primary_head' }`).
4. **Single applet ownership rule.** A thread owns every applet its transcript displays, including applets inherited by a fork or side chat. Rendering (`applets.get`), state (`applets.state.get`, `applets.state.save`), export (`applets.export`), model catalogue (`appletCatalogue`), `read_applet`, and `publish_applet` edits all read and write `<threadDir>/applets/` for that thread's own `threadId`. No parent-thread fallback exists, revisions and saved state in a fork never mutate the source, deleting the source never breaks the fork, and forking a fork works identically.

## One path per behaviour

- **Creating a fork (all callers):**
  `UI /fork | Fork from here | Side chat | thread_fork | remote thread.fork`
  -> `RunEngine.forkThread({ sourceThreadId, atRunOrdinal, title, clientRequestId, sideChat, startedBy, remoteAgent })`
  -> resolve `sourceRun` -> `host.createThread({ kind: 'fork', ... })` (writes staged fork `meta.json`, `thread.db` with inherited messages + handoff marker, and `<forkDir>/applets/` via `AppletStore.forkApplets`)
  -> if `!sideChat`, `pinned = Boolean(await host.pinForkCheckpoint(forkId, sourceThreadId, sourceRun.runId))`
  -> single SQLite transaction: create `fork` lineage, create pending `fork` transfer `{ sourceRunOrdinal, sourceRunId, ...(pinned ? { pinnedCheckpoint: true } : {}) }`, write receipt
  -> `host.publishFork(forkId)`.
  On any failure before commit, `host.discardFork(forkId)` retires any pin and removes the entire staged fork directory (including `thread.db` and `applets/`).
- **Seeding the fork's worktree (first turn):**
  `OrchestratorService.seedForkWorkspace` checks `fork.payload.pinnedCheckpoint`:
  - `true`: read `fork-checkpoint.json`, verify pin ref via `requireForkCheckpoint`, provision with `{ snapshot: pin.sha, forkCheckpoint: true }`, patch `seed`, retire pin.
  - falsy: check existing workspace / `project-folder` / non-Git; else if source worktree is `ready` and exists on disk, provision from its `HEAD`; else provision from primary checkout HEAD; patch `seed`.
- **Rendering, reading, saving state, exporting, and revising applets (ordinary or forked thread):**
  `AppletCard` / `AppletPanelView` / `read_applet` / `publish_applet`
  -> verify reference is in visible non-streaming non-incomplete assistant messages of `threadId` (inherited or own)
  -> `AppletStore` operates exclusively on `<threadDir>/applets/` for `threadId`.

## Where state lives

| State | Location | Owner |
|---|---|---|
| Fork lineage, pending `fork` transfer (`sourceRunOrdinal`, `sourceRunId`, `pinnedCheckpoint`, `seed`), command receipts | Profile SQLite DB (`run-engine.db`) | `RunEngine` |
| Fork thread metadata and staged `pendingFork` lifecycle fence | `<threadDir>/meta.json`, lifecycle store | `ThreadDataStore` |
| Inherited messages and handoff marker | `<threadDir>/thread.db` | `ThreadDataStore` / `OrchestratorService` |
| Fork's applets (bundles with `bundle.threadId = forkId`, ancestor chain, saved states, `index.json` heads) | `<threadDir>/applets/` | `AppletStore` |
| Pinned code checkpoint (temporary until first turn provisions or fork is discarded/purged) | `<threadDir>/fork-checkpoint.json` + Git ref `refs/mousse/threads/<forkId>/fork-checkpoint` | `forkCheckpointPin.ts` |

## Delete list

Remove every one of these completely. No compatibility shims, no fallback aliases, no old flags:

1. **`seedFrom` parameter and payload field** everywhere:
   - `ForkThreadRequest.seedFrom` in `src/mms/run/RunEngine.ts`
   - `seedFrom` transfer payload field in `src/mms/run/RunEngine.ts` and `src/mms/run/forgetThreadText.ts` (`KEPT_STRING_KEYS`)
   - `seedFrom` branching in `src/main/ipc/registerGuiIpc.ts` (`threads:fork` and `threads:newSideChat`)
   - `seedFrom` parsing/validation in `src/mms/protocol/handlers.ts` (`thread.fork`)
   - `seedFrom` parsing/validation/allowlist in `src/mms/bridge/routed/remoteAgent.ts`
   - `seedFrom` forwarding in `src/mms/orchestrator/RemoteLaunchedThreads.ts`, `src/mms/orchestrator/OrchestratorService.ts`, `src/mms/run/mcp/appTools/host.ts`, and `src/mms/run/mcp/appTools/thread.ts` (`FORK_PROPERTIES`, `forkOnComputer`, `thread_fork`)
   - `seedFrom` key in `ROUTED_METHODS['thread.fork']` in `src/shared/bridge/routed.ts` (bump `thread.fork` version and update `tests/net/bridge/routed/routedVersions.json`)
2. **`ForkPointSeed` type and `DelegationHost.forkPointSeed` callback**:
   - `ForkPointSeed` export and `DelegationHost.forkPointSeed` in `src/mms/run/RunEngine.ts`
   - `OrchestratorService.forkPointSeed` method and host wiring in `src/mms/orchestrator/OrchestratorService.ts`
3. **`fork_point_unavailable` rejection path for missing checkpoints**:
   - Missing-checkpoint refusal in `RunEngine.forkThread` (`RunEngine.ts`)
   - `headAccepted` check and `fork_point_unavailable` throw in `OrchestratorService.seedForkWorkspace` (`OrchestratorService.ts`)
   - `DomainRpcError('fork_point_unavailable', ...)` in `OrchestratorService.pinForkCheckpoint` (`OrchestratorService.ts`)
4. **Unpinned checkpoint seeding path in `seedForkWorkspace` and `snapshotReceiptId` option**:
   - Unpinned `checkpoint ? ...` branch in `OrchestratorService.seedForkWorkspace` (`OrchestratorService.ts`) — checkpoints are seeded strictly via the pinned path
   - `snapshotReceiptId` option and check in `ThreadWorkspaceManager.provision` (`src/mms/workspace/ThreadWorkspaceManager.ts`) — live Undo ref verification for forks lives solely in `pinForkCheckpoint`
5. **Inherited-applet exclusion workaround**:
   - `&& !message.inherited` filter and stale comment in `OrchestratorService.shownAppletReferences` (`src/mms/orchestrator/OrchestratorService.ts`)
6. **Stale spec and tests asserting the deleted `seedFrom` / `fork_point_unavailable` behaviour**:
   - Update `docs/run-engine/SPEC.md` §16.2 to remove `seedFrom` and `fork_point_unavailable` and document self-contained applet inheritance
   - Replace the old `forkPointSeed` / `seedFrom` test in `tests/run/threadFork.test.ts` and remove `seedFrom` from `tests/net/bridge/routed/threadForkRemote.test.ts` and `tests/net/bridge/routed/sideChatRemote.test.ts`
   - Update `tests/receiptRefReleaseBatches.test.ts` to exercise `pinForkCheckpoint` directly instead of the deleted `snapshotReceiptId` option
