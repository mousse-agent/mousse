# Storage cleanup: one worktree list, trim, save then delete

Status: decided 2026-12-21, being built in slices tracked in #3587.

## Why

Storage cleanup frees almost nothing. On a real profile with about 45 worktrees (23 GB), its history shows zero worktrees removed, ever; a typical run says "removed 0, kept 23". The reasons:

- A worktree's state is spread over about ten files and flags (`workspace.json`, retirement manifests, cleanup markers, kept-worktree files, cleanup records, purge ledgers), and seven code paths remove worktrees, each with its own proof.
- No record is trusted, so every run proves ownership again by scanning the whole installation. That scan is slow (#2122) and fails closed: 27 records whose folders were deleted by hand block cleanup of other folders in the same repository.
- Subagent worktrees are never looked at (about 11 GB here), a deleted thread's worktree is kept with no owner and nothing ever removes it, and folders agents make by hand are only reported.
- The rules are written so that removal can never lose work, so anything with unpublished commits, ignored files or recent use is kept. Most of the space is `node_modules` (2.47 GB in each built worktree), which nobody needs kept.

## Rules

1. Every worktree Mousse makes has exactly one record in the worktree list from the moment it exists. Only the list's module creates worktrees.
2. A record is in exactly one state: live, trimmed, sweeping, saved or lost. Sweeping and saved name their save; nothing else does.
3. Trim deletes only drop-list folders that Git ignores entirely, in a worktree nothing in any profile uses, never through a link and never on another drive or mount.
4. Nothing deletes a worktree's files until a save holding every tracked change, untracked file, the staged state and small ignored files exists, and the record says sweeping with that save.
5. When a thread is used, its worktree is there before the turn starts, whatever state it was in. Saved files come back byte for byte, and a file written after the save is never overwritten.
6. A worktree whose drive or folder root is missing is left alone: never marked lost, never rebuilt.
7. Cleanup never deletes a branch.
8. Deleting a thread never deletes its work. Its worktrees become saved work of the deleted thread and stay until the person chooses Forget.
9. A cleanup run costs work in proportion to worktrees, not threads, and the service keeps answering while it runs.
10. Only a person's confirmed action deletes something that cannot come back: Forget, or Remove of a folder Mousse did not make.

## The design

A worktree is a cache of work that Git can hold. The worktree list makes that literal.

### The worktree list

One list for the whole installation, one small record per worktree, kept under the installation home. A record holds the path, the repository, the branch, the owner (a thread, a subagent, a dispatch job, a workflow, or "deleted thread X"), when it was last used, and its state. It is the only code that creates a worktree or changes a record's state. Opening a workspace for a turn and changing its state take the same lock on the record.

At start, the list is compared with the disk once:

- A thread worktree named by a `workspace.json` with no record is added.
- A live record whose folder is gone becomes lost, unless its drive or folder root is missing (rule 6).
- A sweep cut short is finished from its save (below).

### States

```
live ──trim──▶ trimmed ──save──▶ sweeping ──delete done──▶ saved
  ▲                                 │                        │
  └────────── brought back when the thread is used ◀─────────┘
lost: the folder was deleted outside Mousse
```

- **Trim.** Deletes dependency and build folders inside the worktree: `node_modules`, and `out`, `dist` or `build` next to a `package.json`; `target` next to a `Cargo.toml`; plus exact folder names a project adds. A folder is trimmed only when Git ignores all of it. Each is renamed aside first and then deleted, so on Windows a folder with an open file is skipped and tried at the next run. Links and junctions are never followed, nothing on another device is touched, and on Linux the mount table is checked for bind mounts. The worktree stays live and registered; the next turn in it is told which folders went. Trimming loses nothing a build does not make again.
- **Save, then delete.** The save is one commit under `refs/mousse/saved/<record>`: tracked changes, untracked files, small ignored files (the same 1,000-file and 16 MB limits as today) and the staged state, on top of the commit HEAD was on. The record then says sweeping and names the save. The folder is deleted entry by entry against the save with the existing verified deleter, which keeps any file that changed after the save, and the worktree's Git registration is removed, so its branch is free again. Dependency folders go first, so the delete frees space before it writes anything.
- **Bring back.** When the thread is used: a trimmed worktree is used as it is. A sweeping or saved one is added again (on its branch when the branch still points at the saved commit, otherwise detached at it), goes through the normal worktree setup so per-worktree settings are set again, and has the save written back without overwriting files that are already there. A lost one is rebuilt the same way from the thread's latest turn snapshot.
- **Can't save.** A nested repository, ignored files over the limit, or a merge, rebase or conflict in progress keeps the worktree as it is (trimmed), with the reason shown.

### Last used and in use

A record's last-used time is the newest of:

- Mousse handing the worktree to a turn, terminal or command, or getting it back from one;
- Git activity in it (the index or HEAD log changed);
- the newest change time among files Git sees as changed or untracked.

A person can mark a worktree "Keep ready" so it is never trimmed or removed.

"In use right now" is one check, across every profile in the service: a running turn, queued messages, an open question, a terminal, a background command, another thread working in it, or a project folder inside it.

### Thread delete

One delete:

1. Stop the thread's work.
2. Hand the thread's and its subagents' worktrees to the list as "deleted thread X", which makes them due for save then delete at once.
3. Move the thread's data folders aside and delete them in the background.

The purge ledger, signed previews, delete-intent files, the chat-only delete and the installation-wide ownership scan go. Forget on the last saved worktree of a deleted thread also drops that thread's own refs under `refs/mousse/`.

### Folders Mousse did not make

Folders in a worktree folder that no record names (an agent's own `git worktree add`, notes, scratch) are listed with their branch, Git status, size and last change. Mousse never removes them by itself. The person can Trim them (drop-list folders only) or Remove them after confirming.

### Settings (Settings → Storage)

| Setting | Default |
|---|---|
| Trim dependency folders of unused worktrees | after 3 days, or off |
| Remove unused worktrees (saved, back on use) | after 14 days, or off |
| Subagent worktrees: trim and remove | after 1 day unused, or off |
| Low disk space: trim the least recently used worktrees until back above | 10 GB free |
| Extra folders to trim | per project, exact names, empty |
| Keep ready | per worktree, off |

Saved work of deleted threads has no timer: it stays until Forget.

### Storage page

The cleanup section becomes one list of worktrees grouped by state, with size and a one-line reason, and "Clean up now". Row actions: Restore, Trim, Keep ready, Forget… (saved work) and Remove… (folders Mousse did not make, or ignored files over the limit; confirmed). The preview dialog, the last-run report, the plan tokens and the recommended-rules notice go. Disk usage reads worktree paths and sizes from the list, measures the native browser's data with a "Clear browser cache" button that keeps logins, and splits "Other" into its parts.

## What goes

- `WorktreeRetirementService`, `verifiedCleanup`, kept dispatch worktrees, cleanup markers and stopped-cleanup resumption (the seven removal paths).
- `ResourcePurgeService`, `LifecycleClaims`, most of `ResourceInventory`, `threadUndoClaims`, the trash states of the lifecycle record and the delete-intent files.
- The merged rule, scheduled batches, the keep memo, the storage clock, plan tokens and the history file.
- Dead features: the browser-capture rule (dead since the native browser), automatic trash emptying (forced off at every start) with its policy and clock, the old-install policy and its review notice, `threads.inventory`, the trash-to-archive migration, owners from retired named agents, and WorktreeManager's unused orphan scan.

About 12,000 lines of source go and about 2,000 come.

## Not covered on purpose

These are rare and would cost a lot of code:

- A mirror push of every ref would also push saved ignored files such as `.env`.
- A worktree used only from an outside terminal for days, with no file changes, looks unused. "Keep ready" covers it.
- Hand-edited files inside an ignored build output folder are trimmed with it.
- Commits only the worktree's own HEAD log still names are not kept after a sweep.
- Git LFS and git-crypt content is saved as the working files are.
- An ignored file's permissions are not restored exactly.
- The same folder reached through two different paths can get two records.

## Rejected

- **Parking in a trash folder before deleting.** A move on the same drive frees nothing, and it brought stale Git paths, Git locks, Windows rename and long-path failures, and a low-disk mode that freed nothing.
- **Keeping Git's registration of a removed worktree.** It blocked the branch for as long as the save was kept and filled `git worktree list` with missing entries.
- **A private copy store for ignored files outside Git.** A second store meant a second lifecycle: leftover copies of secrets, copies across drives, and Windows permissions.
- **A clock guard.** Nothing time-based can lose data now, and the guard misfired after Linux sleep.
- **Expiring saved work of deleted threads.** It would delete work nobody reviewed; saved work is small.
- **Keeping the merged rule.** Unreliable with squash merges and not needed once trim exists.

Two outside reviews (GPT 6.3 Astra and Gemini Neon, two rounds each) shaped the trim step, the subagent timer, the sweeping state, offline drives, the cross-profile in-use check and the defaults.

## How we know it works

- A read-only run against a copy of a real profile lists every worktree folder on disk exactly once, marks the hand-deleted ones lost, and trims idle subagent worktrees.
- A worktree with changed, untracked, staged and small ignored files plus `node_modules` is trimmed, saved, deleted and brought back with the same files (except `node_modules`), branch, commit and staged state.
- Stopping the service at each step of a sweep and of bringing back loses no file.
- In the built app: Clean up now frees space, a message in a removed thread brings its worktree back and the turn runs, and a deleted thread's saved work shows on the Storage page and comes back with Restore.
- A cleanup run on an installation with 1,200 threads keeps the service answering.
