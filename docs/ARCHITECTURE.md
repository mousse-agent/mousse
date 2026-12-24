# Mousse Architecture

Mousse is a **local multi-agent orchestrator**: a daemon-owned MMS (Mousse Main Service) executes agents, queues, and the scheduler; GUI and CLI are thin local clients over a framed duplex protocol. The local client protocol is **local-only** (Unix domain socket / Windows named pipe) with no HTTP listener. A separate remote-control path (Control Protocol 2.0: device pairing, Noise-encrypted relay sessions, per-device scopes; `src/mms/control/`) ships and is composed per profile.

## Agent platform and profile ownership

One installation daemon hosts profile-owned service graphs. Threads, projects, Mousse Plus/control accounts, schedules, integrations, Agent definitions, workflow revisions/runs, browser storage, provider credentials, and preferences belong to a profile. The model catalog and agents' programs remain installation-wide. GUI/CLI connections bind to a profile before personal operations; switching a window does not stop other profiles' background work. Archive/removal drains owned work before moving data and retains failed owners for retry.

Published workflows compile into durable executions shared by canvas, chat slash commands, CLI, and schedules. Admission pins revisions and policy; approvals, input waits, child execution, and uncertain effects survive recovery. Agent/Instruction, scripts, project tools, MCP, Skills, and browser nodes use the profile's real runtime adapters.

Browser automation in the GUI controls the selected existing Electron guest through the owning GUI connection. CLI/background work uses the managed browser worker. A missing attached tab never silently becomes another browser. See the [detailed architecture](agents-workflows-profiles-browser-architecture.md), [usage/support guide](implementation/agent-platform/usage-and-support.md), and [verified delivery status](implementation/agent-platform/status.md).

## High-Level Overview

```
┌──────────────────────────┐     ┌──────────────────────────┐
│  Electron GUI (client)   │     │  mousse-cli (client)     │
│  Presentation + IPC      │     │  readline / one-shot    │
│  LocalMmsClient          │     │  LocalMmsClient          │
└────────────┬─────────────┘     └────────────┬─────────────┘
             │ framed protocol                 │
             │ (owner-token auth)              │
             └──────────────┬──────────────────┘
                            ▼
             ┌──────────────────────────────────┐
             │  MMS daemon (`service run`)      │
             │  Sole owner of MousseMainService │
             │  Scheduler · PTY                 │
             │  Orchestrator · ThreadRuntime    │
             │  Settings · ProviderAuth · MCP   │
             └──────────────────────────────────┘
```

### Ownership rule

| Surface | Constructs `MousseMainService`? | Role |
|---------|----------------------------------|------|
| `mousse-cli service run` | **Yes** (only production path) | Holds the home's lock + protocol server |
| Electron `src/main/**` | **Never** | Client + window/presentation |
| Normal CLI commands | **Never** | Client; may autostart daemon |
| Tests | May create service with `ownerKind: 'test'` | Isolated fixtures |

One service runs per home folder, and the operating system enforces it: the service holds a lock on `mms.lock` for as long as it lives, and the system drops it when the process ends, however it ends. A home where somebody still answers on the service's address is taken too, whoever holds the lock. `mms.owner.json` only says where to find that service (address, token, process id, version). Only the service writes or removes it; whoever looks for the service reads it and connects, and starts one when nothing answers. A second service exits with a message as soon as somebody answers there. While the home is held and nobody answers (a service that shuts down, or one that still starts), it waits up to 10 seconds.

Production `src/main/**` never constructs or owns MMS. GUI quit disconnects the client only; the daemon keeps the scheduler running.

## Process lifecycle

1. **Daemon start:** `mousse-cli service run` (or GUI/CLI autostart) takes the home's lock, starts MMS, binds the local endpoint, and writes it to `mms.owner.json`: from then on it is ready.
2. **Clients connect:** Hello with owner token → allowlisted methods → `events.subscribe` for sequenced events.
3. **GUI quit / CLI exit:** Client disconnect; no stop of daemon.
4. **Daemon stop:** `service stop` prefers `daemon.shutdown` (authenticated), falls back to owner-token stop file. Order: stop protocol intake → close server → stop scheduler/MCP → remove `mms.owner.json` → let go of the home's lock.

## Protocol

- **Transport:** framed duplex on local socket/pipe (`src/mms/protocol/`).
- **Auth:** owner token from `mms.owner.json`; never exposed to renderer or protocol events/health payloads.
- **Methods:** allowlisted in `PROTOCOL_METHODS`; every nested mutable payload is runtime-validated (schedules, settings partials, PTY env/dims, MCP/skills scope). Unknown keys, prototype pollution, and oversized values are rejected.
- **Events:** per-profile sequenced rings (plus a legacy global ring); clients resubscribe after gaps; `requiresResnapshot` forces authoritative thread snapshots.

## GUI architecture (`src/main/`)

| Module | Responsibility |
|--------|----------------|
| `index.ts` | Window/tray lifecycle; bootstrap `GuiMmsController` |
| `mms/GuiMmsController.ts` | Discover/start daemon; reconnect; never own MMS |
| `mms/PresentationState.ts` | Selected thread / presentation only |
| `mms/protocolEventBridge.ts` | One typed map: protocol event → preload IPC channels |
| `ipc/registerGuiIpc.ts` | Renderer IPC → protocol methods; Electron-local files/git/browser/window |

### Settings split

- **Daemon-owned:** full `MousseSettings`, provider credentials/auth, integrations that affect execution.
- **Electron chrome mirror:** `SettingsStore` in main is a presentation cache (accent, acrylic, window state) synchronized from `settings.get` / `settings.changed`. Writes always go to the daemon; all windows receive the same event.

## Persistence and recovery

| Data | Mechanism | Guarantees |
|------|-----------|------------|
| Messages / agents / tasks / llm / mousse sessions | `ThreadDataStore.mutateThreadData` under per-thread mutation lock | Atomic RMW; partial updaters cannot clobber each other |
| Message queue | `queue_messages` in the profile's run database (`MessageQueue`) | Never written by `saveThreadData` / `mutateThreadData`; images in the thread's `queue-images/` |
| Pending user questions | Process memory | **Do not survive daemon restart**; marked interrupted, not answerable |
| Non-reattachable agents/PTYs | Startup restore | Marked `interrupted` |
| Scheduled jobs | Daemon services | Continue with zero clients |

## CLI

- **Client commands:** `chat`, `config`, `schedule`, `agents` → `openMms()` → `LocalMmsClient`.
- **Interactive chat:** protocol-only readline loop (`/stop`, `/steer`, `/threads`, `/exit`, event stream).
- **Owner:** only `cli/daemonOwner.ts` used by `service run`.

## Extension boundaries

- New execution features: daemon service + protocol method + validator + GUI bridge if needed.
- New UI-only chrome: Electron-local IPC (window, browser, clipboard).
- Do not add a second SettingsStore/ProviderAuth for execution in Electron.
- Do not construct `MousseMainService` from `src/main` or normal CLI paths.

## Related docs

- [CLI.md](./CLI.md) — commands and service lifecycle
- [CONFIGURATION.md](./CONFIGURATION.md) — home dir and config files
- [STARTUP.md](./STARTUP.md) — autostart install
- [MMS_PLAN.md](./MMS_PLAN.md) — isolation plan status
- [run-engine/SPEC.md](./run-engine/SPEC.md) — Run Engine specification

## Repository-coordinated thread workspaces

Git-backed mutating threads use a full-ID branch and durable worktree beneath `MOUSSE_HOME/repositories/<repositoryId>/worktrees`. Mutation lock order is always the thread execution lease followed by the repository mutation lease. Repository identity is derived from the canonical Git common directory so linked worktrees coordinate on one lease.

Each thread keeps its history in one SQLite database in its folder (`thread.db`), saved a row at a time, with images and large outputs in a per-thread blob folder and a rebuildable profile search index; see [thread storage](thread-storage.md). Operations on a thread's files and Git state are recorded as immutable, sequence-numbered journal records, and recovery marks ambiguous running operations recovery-required. Threads that used the earlier opt-in `generations/<generationId>` store are imported from their current generation.

A turn action records `startSha`, `endSha`, commits, changed paths/blob hashes, context boundary, child integrations, and external effects. Undo and redo append compensating commits; they never reset or rewrite published history. Publish is an explicit no-ff merge from the thread branch to a clean selected primary branch.
