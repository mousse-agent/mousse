# Storage cleanup: one worktree list, trim, save then delete

Status: decided 2026-12-21 and built (#3587). When a worktree counts as used, the limit for rebuildable folders and what the page reads were decided again on 2026-12-31; see "One decision" for why.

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

- **Trim.** Deletes dependency and build folders inside the worktree: `node_modules` and Python's caches anywhere; the output of JavaScript, Rust, Java, Gradle, Swift, Flutter and CMake builds next to their project file; Python environments next to a file that says what is in them; folders whose tool marks them as a cache; plus exact folder names a project adds (`REBUILDABLE` in `dependencyTrim.ts` is the list). A folder is trimmed only when Git ignores all of it, and stays when it is or holds a Git checkout, at any depth and in packages too: Swift and CMake keep what they fetched that way, and a person may have worked in it. Build output with a name people also use (`out`, `dist`, `build`, `target`, a CMake folder, a folder marked as a cache) stays as well when something no build writes is anywhere in it: settings, keys, a database, documents, uploads, notes, scripts or logs, told by their names. A package's readme or licence is none of these, and neither is what is in a folder the tool alone fills (Cargo's `deps`, Gradle's `intermediates`, packages). Such a folder stays whole, but for Rust's `debug`, `release` and the like, which are each looked through by themselves. Only a name a project adds goes with what is further down in it. Each is renamed aside first and then deleted, so on Windows a folder with an open file is skipped and tried at the next run. Links and junctions are never followed, nothing on another device is touched, and on Linux the mount table is checked for bind mounts. The worktree stays live and registered; the next turn in it is told which folders went. Trimming loses nothing a build does not make again.
- **Save, then delete.** The save is one commit under `refs/mousse/saved/<record>`: tracked changes, untracked files, small ignored files (the same 1,000-file and 16 MB limits as today) and the staged state, on top of the commit HEAD was on. The record then says sweeping and names the save. The folder is deleted entry by entry against the save with the existing verified deleter, which keeps any file that changed after the save, and the worktree's Git registration is removed, so its branch is free again. Dependency folders go first, so the delete frees space before it writes anything.
- **Bring back.** When the thread is used: a trimmed worktree is used as it is. A sweeping or saved one is added again (on its branch when the branch still points at the saved commit, otherwise detached at it), goes through the normal worktree setup so per-worktree settings are set again, and has the save written back: every file whose bytes, permissions or kind (file or link) are not the saved ones. Only the version Git just checked out is replaced: one that reads as HEAD's, or has the very bytes Git writes for it. A file committed with mixed line endings that its attributes now convert is the second and not the first. `.gitattributes` itself is written last, so that a bring back that goes on after a stop still knows what Git wrote. When a bring back was cut short and someone worked in the folder since, what they changed stays, and the save's ref stays with the version it has until the worktree is saved again. The thread waits until those files are on the disk, as until then the save is the only copy a power loss leaves. A lost one is rebuilt the same way from the thread's latest turn snapshot.
- **Can't save.** A nested repository or a submodule's, ignored files over the limit, more than 200 MB of changed files, a merge, rebase or conflict in progress, a folder whose files Mousse may not delete (read only, or made by a container), or a damaged copy of one of its files in Git keeps the worktree as it is (trimmed), with the reason shown.

### Last used and in use

A worktree was last used at the newest of:

- Mousse handing it to a turn, terminal or command, or getting it back from one;
- the last entries of its HEAD log: a commit, a checkout, a rebase;
- the newest change time among files Git sees as changed or untracked, and of its rebuildable folders (an install, a build);
- the first look that found other content than the look before, for a change that leaves no time behind (`git add`, a deleted file).

The times of Git's own files are not used. `git gc`, which Git and Mousse run by themselves, writes every worktree's HEAD log anew, and any `git status` refreshes the index. Until 2026-12-31 both counted as use, so on a busy computer no worktree ever got old: the page said "at the next cleanup" and the next cleanup found it used today.

A person can mark a worktree "Keep ready" so it is never trimmed or removed.

"In use right now" is one check, across every profile in the service: a running turn, queued messages, an open question, a terminal, a background command, another thread working in it, or a project folder inside it. Before anything is touched, a program outside Mousse whose current folder is in the worktree counts too (Linux and macOS; Windows refuses to rename a folder in use).

### One decision

A run looks at every worktree once: whether cleanup may touch it, when it was last used, what a save cannot hold, and what deleting it would free. It keeps what it found in `storage-cleanup/worktrees.json`. From that alone, one function (`planCleanup`) says what is due and why. The scheduled run, Clean up now and the Storage page all read its answer, so the page cannot promise what the cleanup will not do. Opening the page runs no Git, reads no folder and measures nothing.

What was found never allows a delete by itself. With the thread's lease held, the run asks again: the same record, the same content, nothing using the folder, the same settings. Programs outside Mousse are looked for once more after the save, right before the folder goes.

- **Removal** starts with the longest unused. On the schedule, a look at least half an hour earlier must have seen the same content, and one run removes at most ten, so a changed setting or a wrong idea of what counts as use never clears a computer in one go. Clean up now takes everything that is due.
- **The limit** counts what deleting the rebuildable folders would really free: a file that also has a hard link anywhere else counts for nothing. One that only several of these worktrees hold counts once, though deleting it in one of them frees nothing: each row says what that one frees, the total what they free together, and a trim is worth the shared part only for the last that holds it. A run tells these apart from at most 16 lines per worktree and one look at a file for each, without reading the folders again. A line stands for a set of files: the four largest of those with equally many names by themselves (from 16 MB), the others together, and what is over the 16 in the last. Every file is in one, so worktrees that hold the same files count in full however many there are. Over the limit, the longest unused are trimmed until a fifth of it is free again. Worktrees used in the last 12 hours go only until the limit holds, and those used in the last hour stay. This is decided after the removals and again after each trim, from what is really still there: a worktree that is in use, was refused or waits for its turn to be removed counts, and the next one goes instead.
- **Low disk space** trims the longest unused until enough is free. When two trims in a row give almost nothing back of what they should, something else fills the drive: it is let be for an hour. A trim that gives back the little it should is no such sign, so where packages are hard links to a store elsewhere, all of them can go for little space. That is accepted: the drive is nearly full, each trim did free something, only unused worktrees lose packages, and the next install links them from the store again.
- **A worktree that could not go** is tried again after six hours, or at once with Clean up now, and the row says why it is still there. The others do not wait for it.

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
| Trim unused dependencies and builds, when they hold more than | 10 GB, or off |
| Remove unused worktrees (saved, back on use) | after 14 days, or off |
| Subagent worktrees: remove (saved, back on use) | after 1 day unused, or off |
| Low disk space: trim the least recently used worktrees until back above | 10 GB free, or off |
| Extra folders to trim | per project, exact names, empty |
| Keep ready | per worktree, off |

Saved work of deleted threads has no timer: it stays until Forget.

The limit is a size and not a share of the drive: a 2 TB drive is no reason to keep 200 GB of `node_modules`. It replaced trimming after 3 days: while there is room, nothing is gained by making the next turn install or build again. On one real profile about one in ten threads left for half a day was used again later, and one in twenty of those left for a day, so the longest unused go first.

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
- A worktree somebody only reads from outside Mousse, with no program running in it and no file changed, looks unused. It comes back on use, and "Keep ready" covers it.
- The limit for rebuildable folders is each profile's own.
- What worktrees share is told by whole sets of files, so the total can be off in two cases. When files with equally many names are held by different worktrees (some by A and B, others by A and C), their sets differ and only the large files kept by themselves count: too low. When names outside come or go for a part of a set after it was measured, the file looked at speaks for all of it: too low or too high until the next measurement, a day later at most. Nothing is deleted because of it but unused rebuildable folders, and a trim reports what it really freed.
- Hand-edited program files inside an ignored build output folder are trimmed with it: nothing tells them from what the build wrote. So is anything else a person keeps there under a name builds use too (`data.json`, a picture). The other way round, output into which the build itself copies a note or a script stays.
- Commits only the worktree's own HEAD log still names are not kept after a sweep.
- Git LFS and git-crypt content is saved as the working files are.
- An ignored file's permissions are not restored exactly.
- A file whose bytes are exactly the commit's comes back as Git writes it, so with the line endings its attributes ask for.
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
