# Git state: the service owns it, watches it and sends changes

Status: decided (design level 2), slice 0 merged (#2290). Tracking issue: #2282. Two independent proposals agreed on the shape; this document takes that shape with the grafts listed under "Options considered".

## Problem

A person switching threads, or opening a new thread, cannot see the thread's branch and changes right away. The side card's Git section says "Checking…" for seconds on most switches, until the first message on a new worktree thread, and sometimes "Not answering" while the disk and Git are fine (Windows especially).

Flows it must serve: a new thread with Worktree on (the worktree is prepared in the background, claimed by the first message); switching to an existing thread (own worktree or project folder; retired or rebuilt worktrees); a turn that commits or checks out; Git used outside Mousse; the sidebar's branch on every card; a thread of another computer; a drive that really does not answer; a Git action in the section.

Rules:
1. Switching to a thread this window read before shows that state on the first paint, with no "Checking…".
2. A new worktree thread shows where it will start at once, never "Checking…" for the worktree not yet made.
3. "Not answering" shows only when a read of that folder's own drive ran (not waited in a queue) past its budget.
4. Nothing read of a worktree generation shows for a later generation.
5. Reads never make or bring back a worktree, never run a repository's own programs (hooks, `core.fsmonitor`, filters, textconv, credential helpers), and take no optional locks. This includes the section's upstream check and every read the daemon starts on its own.
6. The renderer never sends a path for a Git read; the daemon resolves folders from scopes.
7. A change to HEAD or the index made outside Mousse shows for a shown thread within a few seconds, without reading every listed thread on a timer.
8. With many threads listed and nothing changing, the service runs no Git process and a bounded, small number of file reads.
9. Interactive Git reads never wait behind background Git work.
10. Older services and other computers keep working.

Fixed: rules 5 and 6; Windows, macOS, Linux; mixed versions across Mousse Net. Free: renderer stores, polling, budgets, the shape of Git read calls, push events, daemon caches, fields on thread records. Out of scope: the diff viewer, pull request UI.

## What exists, and what is wrong at the root

- `src/renderer/lib/activeProject.ts:51-56`: a new worktree chat returns `loading: true, provisioning: true` and ignores the lookup even after the prepared worktree is ready; `GitSection.tsx:520` exempts it from the budget.
- `src/renderer/hooks/useActiveProjectPath.ts:145-211`: the thread's folder is looked up into component state reset on every switch; only then does `useGitStatus` know the folder key. Project-folder threads make a second call (line 89).
- `src/renderer/components/sideCard/GitSection.tsx:491-514`: `nothingShown` blanks the section while another thread opens.
- `src/renderer/stores/gitStatusStore.ts:121-169`: every refresh reads status, then log (up to 6 Git processes), branches (2) and diff stats (up to 4).
- `src/renderer/hooks/useThreadBranch.ts`: the sidebar re-reads every shown card every 4 s (`HEAD_RECHECK_MS`) and drops the folder and generation it gets.
- `src/mms/workspace/threadHeads.ts:34-95`: two reads at a time per drive, a 2 s deadline that counts queue time, and one late read marks the drive not answering for 10 s; the side card's lookup queues behind the sidebar's batch.
- `src/mms/protocol/client.ts:167,558`: `threads.focus` and `threads.markSeen`, sent on every switch, clear the sharing of identical reads.
- `src/mms/workspace/workspacePreparation.ts`: preparation and its baseline snapshot run on the interactive Git lane.
- No Git state is cached in the daemon (`GitService.getStatus` shares a read in flight for 2 s only) and nothing tells a window when Git changes.

Root: nothing owns "the current Git state of this thread's folder". Each window rebuilds it by pulling through a chain (find the folder, read status, read details), each hop with its own timeout and sharing window, remembers nothing across switches and is never told when Git changes; the sidebar keeps branches fresh by polling through a two-at-a-time drive queue that the side card shares, and that queue's timeout turns congestion into "Not answering".

## Decision (proposed)

### Daemon
- **Thread placement on the thread record.** Each thread carries `workspaceSummary { placement: 'project-folder' | 'worktree', lifecycle: 'unprovisioned' | 'prepared' | 'provisioning' | 'ready' | 'missing', generation, recordedBranch, retired? }`, sent with thread updates. It is the one owner of "where a thread works". Every transition calls one `workspaceChanged(threadId)`: prepare, claim, provision, rebuild, restore, rename, delete, and retirement by `WorktreeRetirementService` (which moves the checkout to the trash and leaves `workspace.json` ready, `WorktreeRetirementService.ts:626`). `workspaceChanged` updates the summary, closes the hub entry's watchers and marks it `unavailable` before the folder moves, and emits the existing `git.headsChanged` (`MmsProfileServices.ts:1239`), which stays. A transition that fails after that (a retirement whose move fails because the folder is in use, `WorktreeRetirementService.ts:629`) calls `workspaceChanged` again on its failure path; it re-reads the record, finds the worktree ready, and reopens the watchers of followed keys.
- **`GitStateHub`**, one entry per scope key (`project:<id>`, `thread:<id>@<generation>`): `head` (branch, detachedAt, repo, from Git's files through the existing `gitHead` cache), `status` (today's snapshot plus `headSha` from `# branch.oid`), `version`, `readAt`, `health` (`ok`, `stalled` with reason, `unavailable` with reason). LRU of about 256; followed entries are pinned. One refresh in flight per key.
- **Every hub read is fenced like `readGit`** (`handlers.ts:1257-1282`): the workspace record and reconstruction manifest are checked before and after the read, the generation must match the key, and a result that fails the check is dropped, never published. On top of that, each hub entry has a change counter that `workspaceChanged` bumps; a read publishes only if the counter is the one it started with and the entry is not `unavailable`. This catches retirement, which leaves `workspace.json` ready and so passes the record check. The hub never calls `ensureWorkspaceMaterialized`.
- **Watching**, for followed keys only, reference counted:
  - non-recursive `fs.watch` on the worktree's Git folder and its `logs/`; for a project folder, the repository's Git folder and its `logs/`; plus the folder of the current branch's ref file in the common Git folder (`refs/heads/feature/` for `feature/x`) and the common folder itself for `packed-refs`, moved when the branch changes. The ref folder catches a branch tip moved without a reflog entry (`core.logAllRefUpdates=false`, `git update-ref refs/heads/<branch>` from another worktree);
  - events that count: `HEAD`, `index`, `logs/HEAD`, a removed `HEAD.lock`, the current branch's ref file, `packed-refs`; 150–200 ms sliding debounce; re-read `head` from files, then one fenced `git status`; push only when the fingerprint changed;
  - watch only a Git folder under the repository's own `worktrees/` folder, or the project's own `.git` (an agent can rewrite a worktree's `.git` file to point anywhere); watch only after the volume answered (`folderAccess`);
  - close a watcher on any event naming the watched folder itself, or when it no longer exists, and before Mousse removes, rebuilds or retires a worktree;
  - when a watch cannot be made (network volume, limits): stat the same files every 3 s for followed keys only: `HEAD`, `index`, `logs/HEAD`, the current branch's ref file and `packed-refs`.
- **Turn end** refreshes the ended thread's followed folder in the daemon. **Git actions** that already return status (stage, discard, fetch, pull, `handlers.ts:5577`) write it into the hub with a new version; the others gain the same.
- **The upstream check** (`git.checkUpstream`, `useUpstreamCheck`) becomes a fenced read: it carries the generation (today `upstreamCheckStore.ts:82` drops it, and main's `daemonGitParams.ts:8` and the routed row `routed.ts:362` do not pass it), stops calling `materializeRequestedWorkspace` (`handlers.ts:5486-5489`), and the section enables it only when the entry's health is `ok` and the placement is `ready`. Against a service without this (no `git.follow`), the section runs the automatic check only after the thread's own live lookup answered ready in this switch, never from a cached location, as today.
- **Drive queue** (`threadHeads.ts`): a read's budget starts when it is admitted, not while it waits. A drive counts as stalled only while a read running on it is past its budget; then queued reads on that drive answer "not answering" (the drive really hangs, so they would hang too), and nothing else does. Waiting behind healthy reads never fails a read or marks the drive. Person and batch classes are added in slice 1 only if its timing shows queueing still matters.
- **Lanes:** moving preparation and its baseline snapshot to `inBackgroundGitLane` is decided by slice 1's timing: that lane yields its disk to interactive Git, which would also slow the first turn that waits for the preparation (#2131). Keeping the interactive Git helper up longer is decided the same way.

### Protocol
- `git.follow { entries: Array<{ scope: GitScope, want: 'head' | 'status' }> }` replaces the calling connection's whole follow set (released when the connection closes) and answers at once from the hub: per key `{ head?, status?, version, health, readAt } | null`, with no I/O waited for; it starts reads for anything cold or stale. `want` is per scope, so the shown thread asks for status and sidebar cards for heads in the same set.
- Main merges every window's and surface's entries into one set per profile connection, keeping the strongest `want` per scope, and sends it again after a reconnect (as it restores `threads.focus` today, `GuiMmsController.ts:919-968`).
- A version is `{ epoch, n }`: `epoch` is the daemon's instance id, so a restarted daemon's counter never reads as older. The renderer applies an answer or event when its version is newer, or the same version that fills an entry sent `truncated`.
- Event `git.stateChanged { key, version, head?, status?, health }` through the existing event path (`protocolEventBridge`). A status with more than about 500 changes is sent without its changes (`truncated`) and pulled.
- Existing local pull calls keep their shape and gain `version`; local `git.status` takes `cached: true`. Everything local is behind `supports('git.follow')`; nothing is added to the GUI's required methods.

### Renderer
- The existing `gitStatusStore` (which already keeps folder entries after release, `gitStatusStore.ts:515`) becomes the mirror of the hub, keyed as today; placements come from thread records. It applies versions as above and drops anything for a generation other than the thread's current one.
- `resolveActiveProject` has a planned-worktree state: "New worktree · from <branch>" from the draft's start point or the project's cached head, until the claim moves the key to `thread:<id>@<generation>`.
- `GitSection` draws the opening thread's entry instead of `nothingShown`; shows the branch line as soon as the head is known and the counts when status arrives; says "Checking…" only when nothing is known and "Not answering" only on the daemon's `health: stalled`.
- Details on demand: branches when the branch picker opens, the log only in Changes, diff stats only when there are tracked changes. The section's uses of `git.commits` (the last commit's hash, and `commitCount` for Publish, push reasons and Amend, `GitSection.tsx:348`, `gitSectionLogic.ts:784,828`) switch to `headSha`, which is three-way: a string (the commit), `null` (no commit yet), absent (not known). Both status paths set it (`readStatus` from `# branch.oid`, `readStatusWithGit` from the `rev-parse --verify HEAD` it already runs, `GitService.ts:834`). When it is absent (an older service), the section keeps reading `git.log` as today.
- The sidebar follows the cards on screen with `want: 'head'`; the 4 s poll runs only against older services.

### Other computers
The owner's thread record carries `workspaceSummary`, so a remote thread's key is known at once. Git status never travels on the thread stream: that stream needs only view access while `git.status` needs work access (`accessClasses.ts:191,375`), so changed-file paths would reach view-only devices. For a focused thread the owner sends on the thread stream only that the key changed (`{ key, version }`, well under the 32 KiB delta cap, `ThreadStreamAdapter.ts:194`); the viewer then reads `git.status` routed to the owner, which checks work access as today. Whether an owner offers that notice, or any new routed parameter, is negotiated per owner through the routed method's version (`routed.ts`, `RoutedClient.ts:190`), never by the local `supports`; `cached` is not added to the routed `git.status`. An owner without it is read as today, on focus and turn end. An offline owner leaves the last values with "offline · read N min ago", never the drive's "Not answering".

## Options considered

Both proposals (A and B) put Git state in the daemon, watch Git's files, push changes, and keep a renderer mirror keyed by scope; they agreed on the shape, so no third proposal or judge was needed. Marks (met / partly / not met):

| Criterion | A | B |
|---|---|---|
| One owner per piece of state | partly: placement kept in a renderer store filled from several answers | met: placement on the thread record |
| Rules kept by structure | met: versions on every answer, one follow set per connection, watch allowlist | partly: generation dropping in the renderer, three calls with separate counts |
| #2202 and #1775 fit | partly | partly |
| Parts replaceable alone | met | met |
| No compatibility layer without its removal | not met | partly |
| First paint with no round trip | partly: only threads the sidebar read | met |
| Idle cost zero; outside change within 2 s | met | met for the shown thread; other worktree cards on focus |
| "Not answering" only from the folder's own read | met | met |

Taken from B: placement on the thread record; `headSha` instead of the log on the hot path; actions return status; watch after the volume answered; the current branch's ref folder watch (needed when a branch tip moves without a reflog entry). Taken from A: one `git.follow` set with versions, the watch allowlist, the `logs/` watch, on-screen sidebar cards followed, and A's first slice. Rejected: A's renderer-side placement store as the lasting owner (two sources of truth; slice 0 keeps a small one only until slice 1); B's `git.watch`, `git.unwatch` and `git.setVisibleHeads` (three counts to keep balanced); both proposals' status pushes over the thread stream (view access would see changed-file paths).

## Facts and spikes (checked on a Windows 11 desktop)

A throwaway Node script (not kept) made a repository with a linked worktree and watched its Git folders while running each command:
1. Status as Mousse runs it (`GIT_OPTIONAL_LOCKS=0`) and `diff --numstat` write nothing to the Git folder: zero events. A plain `git status` writes the index, so the lock-free setting is required.
2. Watching the worktree's Git folder and its `logs/` sees checkout (`HEAD`), staging (`index`), commit, `commit --allow-empty` and `reset --soft` (`logs/HEAD`) within 60–120 ms. Plain file edits fire nothing.
3. An open watch does not block `git worktree remove --force` on Windows; afterwards the watcher fires about 78,000 events in 0.5 s. Deleting a watched folder from outside fires about 145,000 events in 1 s. Closing on the folder's own event is required.
4. One Git process starts in about 41 ms; `git status` of this repository takes 55–71 ms. The seconds of waiting are not Git's own cost.

Not checked: network volumes (SMB), hundreds of watches on macOS, the Git helper's start after idle, the size of `workspaceSummary` across 1,000 threads, where the 2.5 s goes inside Mousse (the first slice adds timing).

## Slices

0. **Quick fixes**, no protocol change:
   - the planned-worktree state;
   - each thread's last resolved location kept in a renderer cache (by profile and thread, with its generation), so a revisit or an opening thread knows its folder key at once; `GitSection` draws the opening thread's cached location and entry instead of `nothingShown` (and never the previous thread's), and says "Checking…" only for a thread never resolved in this window. The cache listens to `git.headsChanged` for as long as the window lives (not only while the side card is mounted) and drops a thread's entry when it names that thread, and drops everything when the window reconnects to its service, so a rebuilt worktree's old generation is never painted. It is a stopgap: slice 1 stops using it for local threads, slice 5 for threads of owners that send `workspaceSummary`, and slice 6 deletes it;
   - the renderer's timers stop saying "Not answering": past the budget the section keeps what it knows with a quiet "still checking"; "Not answering" shows only when the daemon answers that the drive is not answering;
   - the drive queue's admission budget, and a drive marked stalled only by a running read past its budget;
   - the automatic upstream check runs only after the thread's own live lookup answered ready (never from the cache); its fenced form, which needs the generation passed through main and the routed row, comes in slice 1 behind `supports('git.follow')`.
   Check: switching back to a thread and opening a new worktree thread show no "Checking…" on a loaded Windows machine; unit tests for the queue (a read that waited past the old deadline behind healthy reads still answers and marks nothing; a read running past its budget marks the drive).
   Left out on purpose: making `threads.focus` and `threads.markSeen` sharing-neutral in `client.ts:167` (`threads.markSeen` changes what `threads.list` returns, and lost sharing costs only a duplicate read).
1. **Thin slice:** `workspaceSummary` on thread records with `workspaceChanged`, `GitStateHub` with fenced reads and watching for followed status keys, `git.follow` and `git.stateChanged` with versions, main's merged follow set, `gitStatusStore` fed from it, the fenced upstream check, and local threads no longer using the slice 0 location cache. Check: switch between two threads with no "Checking…"; `git checkout -b x` in a terminal updates the section within 1 s; retiring the shown thread's worktree shows "Worktree not on disk" and does not bring it back.
2. **Honest health:** the daemon's `health` replaces `GIT_STATUS_SLOW_MS` and `GIT_LOOKUP_BUDGET_MS` against new services.
3. **Details on demand:** `headSha` and the section's commit checks switched to it, branches on picker open, log in Changes only, diff stats when changed; actions return status; delete the renderer's turn-end refresh of every retained folder against new services.
4. **Sidebar on follow:** on-screen cards follow heads; the 4 s poll runs only against older services.
5. **Other computers:** remote `workspaceSummary`; the owner's "key changed" notice on the thread stream, negotiated per owner; the viewer's routed `git.status` read on that notice.
6. **Removal:** once the oldest service and owner Mousse still supports have `git.follow` and `workspaceSummary`, delete the pull fallbacks (4 s poll, renderer budgets, `git.heads` lookup on switch, `headsFromOlderService`, the `git.log` fallback for a missing `headSha`) and the slice 0 location cache.

## Review

One reviewer who wrote no proposal read the plan once (14 findings) and re-checked the fixes (6 of the first 11 fixed, 5 still open, 3 new). The 8 left after the re-check were fixed once more without a third pass: the upstream check's slice 0 form (R2), branch ref and `packed-refs` in the polling fallback (R6), the entry change counter against retirement (R10), three-way `headSha` with the log fallback (R11), the location cache dropping on `git.headsChanged` and reconnect (R15), the cache kept for remote threads until slice 5 (R16), and `workspaceChanged` on a failed retirement (R17). Two findings were relabelled from blocker to should (R5, R6).

Recorded, not fixed:
- R8: a GUI paired with a service older than slice 0 still turns that service's queue timeout into "Not answering". The GUI and its local service normally ship together; the mix exists only while one of them updates.
- R14: keeping the Git helper up is left to slice 1's timing.

## Revisit if

Watch events cost too much on some platform or volume; measurements show the waiting is in process start rather than queueing; or #1775 needs several Git folders per thread before slice 5.
