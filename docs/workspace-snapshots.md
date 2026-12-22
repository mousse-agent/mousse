# Workspace snapshots

Status: phases 1 to 4 of [#464](https://github.com/mousse-agent/mousse/issues/464) are implemented: turn snapshots, outside changes, Undo, Redo, revert and conversation forks (1 and 2), then subagent and workflow results, Publish, the Git panel's push, and worktree retirement, cleanup, GC and inventory (3), then projects without Git and threads with no project, through a hidden store (4). The model's terms in the glossary and the architecture doc (5) follow.

## Why

Mousse used to record a turn by committing on the thread's own branch (`mousse/thread/<id>/main`) through the real index. The agent and the person do their real Git work on that same branch, so the two collided: an agent that switched branches, rebased or reset locked its thread ("Workspace branch changed during execution"), Mousse's `mousse: checkpoint …` and `mousse: undo …` commits ended up in pull requests, and the checkpoint's `git add -A` wiped the agent's staging.

Now a turn is recorded as a private snapshot of the files, stored with Git but kept apart from the branch, HEAD and index. The agent can create branches, commit, rebase and push like in any checkout.

## The model

A **snapshot** is a commit whose tree holds every file of a worktree: tracked and untracked, not ignored, not `.mousse/`. Its one parent is a commit holding the same files' exact bytes (see "Exact bytes"), whose parent is the worktree's HEAD when it was taken: snapshot → exact bytes → HEAD (no HEAD in a folder with no Git Mousse may use, or in a repository with no commit; see "Folders without Git"). Nothing points at it except refs under `refs/mousse/`, so it belongs to no branch and a push never carries it.

`takeSnapshot` (`src/mms/actions/snapshots.ts`):

1. Uses a private, persistent index at `git rev-parse --git-path mousse/snapshot-index`. Git keeps names it doesn't know in each linked worktree's own Git directory, so every worktree has its own. The index is persistent so Git's stat cache keeps the next snapshot fast. It is seeded from `HEAD` (or empty) when missing, and rebuilt, lock file included, when it is corrupt. Every snapshot also brings it in line with the files Git tracks, for the ones `add -A` cannot see: an ignored file that HEAD or the real index tracks (it was force-added) is added whenever it is on disk, and an ignored file neither tracks any more is dropped. The real index is only read.
2. Runs `GIT_INDEX_FILE=<it> git add -A -- . ':(exclude).mousse'`, `write-tree`, then `commit-tree <tree> [-p HEAD]` as `Mousse <mousse@local>` with the message `mousse snapshot: <reason>` and the trailers `Mousse-Thread`, `Mousse-Operation`, `Mousse-Head` and `Mousse-Branch`. Every command goes through the hardened `git()` helper, standard input and environment included: no repository hook, filter driver or program runs. A nested repository is recorded as a link to its HEAD, as Git does. One with no commit yet (an agent ran `git init` or a project generator inside the worktree) cannot be added, so when `add` fails the snapshot looks for such repositories and leaves them out; the turn is recorded and nothing locks.
3. Never changes HEAD, a branch, the real index or a file. It works during a merge, rebase, revert or cherry-pick and records that (`operationInProgress`) instead of refusing.
4. Reports what it leaves out (`coverageGaps`, carried into the action's and receipt's `git` record): a nested repository with no commit, a nested repository whose own files differ from its commit (only the commit is recorded), and a file or folder it cannot read. Git stops at the first file it cannot read, so each one is left out and the add runs again. The receipt says it in words (`notCovered`: "Not covered: vendor/sub (nested repository with no commits), x.bin (unreadable)."), and so does the result of an Undo, Redo or revert. Ignored files are left out by design and never listed.
   A snapshot that cannot be taken at all never locks the thread. When the start of a turn cannot be captured, no older snapshot stands in for it: the turn is recorded from its end, so no file is attributed to it and Undo rewinds the conversation without restoring files, and the gap says "start of turn not captured". When its end cannot be captured, the end is recorded where the turn started, with the error as a coverage gap of the whole worktree and the action not undoable; the next record of outside changes holds that turn's changes and says so in its `notice`.
5. Returns the previous snapshot when the tree, the exact tree and HEAD are what it had (`mousse/snapshot-last.json` next to the index), so a turn that changes nothing starts and ends on one commit.

### Exact bytes

The snapshot's tree holds Git's normal form of each file: what `git add` stores after line endings, an encoding or a filter are applied. Two raw forms of one normal form (a CRLF file and an LF file under `core.autocrlf`, two byte orders of UTF-16) are one blob there, and a restore from it writes whatever form Git's settings give now. So each snapshot also records an **exact tree**: every file as its bytes are on disk.

- **How.** A second persistent private index (`mousse/snapshot-exact-index`, next to the first) is updated with every conversion off: `GIT_ATTR_SOURCE=<empty tree>` (attributes from no `.gitattributes`, Git 2.40 and later), `GIT_ATTR_NOSYSTEM=1`, `core.autocrlf=false`, `core.safecrlf=false`, `core.attributesFile=/dev/null`. Its paths are the snapshot tree's, so the walk, the coverage-gap loop and `followTrackedFiles` run once for both; `update-index --add --remove` re-reads only files whose stat data changed. A file new to the exact index starts from its entry in the snapshot's tree, so it keeps that mode where `core.fileMode` is false (an executable script stays executable). From Git 2.37 the first build streams its new blobs into one pack (`core.bigFileThreshold=1`, Git's bulk check-in) instead of one loose file each; older Gits end a pack for each file there, so they write loose objects. Each worktree's first build adds one small pack, which counts toward Git's `gc.autoPackLimit` (50) when the person's own Git runs automatic maintenance; Mousse's own commands never start it.
- **Where.** The exact tree is the tree of its own commit (`mousse snapshot: exact bytes`, parent HEAD), and the snapshot's only parent is that commit; the snapshot carries the trailer `Mousse-Bytes: exact`. A snapshot is never a merge, so the review's count of merged commits stays right, a merge-base with HEAD is still HEAD, and Publish still commits the snapshot's normal tree. `exactTreeOf` reads it; a snapshot without the trailer (taken before) has none and is read as before, so old and new snapshots work side by side. A hidden store's snapshots already hold exact bytes and have none.
- **When.** Only where Git converts one of the snapshot's paths: `core.autocrlf` on as Git reads it in the end (the last value across system, global, repository and worktree config, so a person's `false` overrides the `true` Git for Windows sets system-wide; `core.eol` alone converts nothing), or `git check-attr --all` finds `text`, `crlf`, `eol`, `filter`, `ident` or `working-tree-encoding` on one of them (from every `.gitattributes` in the folder, tracked, untracked or ignored, `info/attributes`, and the global and system files). Otherwise the snapshot's tree is recorded as the exact tree, but only from a private index whose every entry was read while Git converted nothing (`mousse/snapshot-index-plain` marks it). Git re-reads only files whose stat data changed, so an entry read under `core.autocrlf=true` keeps its LF blob after the setting is turned off; any other index is rebuilt once from nothing, which costs what a folder's first snapshot does. A worktree started, restored or rebuilt from a snapshot asks the same of the snapshot's own tree (`GIT_ATTR_SOURCE=<tree>`; before Git 2.40, any `.gitattributes` in it counts), since its own files are a fresh checkout.
- **Left in Git's form.** A path under a `filter` attribute (Git LFS, git-crypt), whose normal form already round-trips, and whose raw bytes would put LFS media or decrypted text into `.git/objects`. So is a path new to the exact index that a filter applied to before: HEAD's or the previous snapshot's attributes give it one (`GIT_ATTR_SOURCE`; before Git 2.40, `check-attr --cached` over a private index of that tree), or the previous snapshot left it out and its Git form has not changed since. A filter line the agent drops (`git lfs untrack`) then never stores the decrypted file or the LFS media. A file over 50 MB on disk (every file measured with `lstat`, not by the smaller form Git stores, so a UTF-16 file or an expanded `$Id$` counts at its own size), and a file Git converts even with conversions off (`.git/info/attributes`, which outranks the attribute source, or a Git older than 2.40), named as coverage gaps ("Not covered: data.csv (over 50 MB, so only Git's form of it is kept)."). These are never recorded as not covered: a restore still writes them, in Git's form, and keeps the bytes on disk Git's form does not hold first (below).

A restore (Undo, Redo, revert, a conversation switch, a worktree started, restored or rebuilt from a snapshot) is exact when the files now have an exact tree: a path the merge takes whole from the version restored gets that version's exact bytes, and a path whose content the merge made, or that the version restored holds only in Git's form, is written by Git, converted as a checkout would; an exact blob is never converted again (UTF-16 would be encoded twice). A path the merge leaves alone keeps its bytes, or gets the restored version's exact bytes when only those changed (line endings) and nothing changed them since. Exact bytes are only ever blobs taken whole from a snapshot's exact tree: content the merge made always goes through Git's checkout conversion, as before exact trees. When both sides' exact trees are their Git forms and the result takes every path whole from one of them, the result's tree is its own exact tree, and nothing more is looked up. Only the paths that change are looked up in each tree, never whole trees. Files the result creates count as much as files it replaces: a restore that only adds or only brings back a deleted file is exact too. In such a move every file written or removed is compared with its exact blob with conversions off, or with Git's form where a side has only that, kept first when it differs; the result's exact bytes are written with conversions off, the rest by Git. Recovery of an interrupted restore reads the same: the intent records the planned exact tree (`expectedExactTree`), the files are compared with it, and the result is recorded with it. `sameTree` compares exact trees too when both sides have one (Publish does not: it commits Git's form).

The cost, for 20,000 files with `core.autocrlf=true`: the first snapshot of a worktree takes about 2.5 s instead of 0.9 s (every file is read once more, and its CRLF form is a new blob); a later one with a file changed about 0.68 s instead of 0.36 s; an Undo of one file about 0.4–0.5 s more than on master. Without conversions a snapshot costs about 0.08 s more (`check-attr --all` over every path), and an Undo of one file about 0.4 s more.

### Invariants

Mousse observes, records and reports; it never guards or polices agents. Three rules hold everywhere:

1. **Observe.** Snapshots, turn records and Undo never move HEAD, the index or branches. Explicit actions such as Publish do exactly the change their label names.
2. **Snapshot before and after.** Every turn is recorded from a snapshot at its start and one at its end.
3. **Never destroy bytes.** Every removal keeps the bytes somewhere recorded: a worktree is deleted only against a save that holds it (see "How a worktree leaves, and comes back").

In detail:

- Mousse never commits on, switches, resets or stages in the thread's branch or index. The one commit it makes is Publish's, in the primary checkout, with the person's own identity.
- Mousse never sets aside or drops a thread's uncommitted work to make room for an operation. An operation that cannot proceed on the files as they are refuses with the file names and changes nothing.
- A snapshot's parent is the real HEAD and snapshots never chain to each other. Releasing the expired refs of a receipt (`ReceiptRefReleaseService`) therefore frees the snapshots it pinned; nothing else keeps them reachable.
- An action's `startSha` and `endSha` mean "the code before / after". They are snapshots, or branch commits in actions recorded before snapshots; both are commits, so every consumer that reads a tree or a diff keeps working.
- `workspace.json` `branch` stays "the thread branch Mousse created". The worktree is made at the thread's first editing turn on a temporary branch `<prefix>/<8 random hex digits>` (Settings → Storage → Branches; `mousse` unless the person changed it). In the background the title model is asked for a name from the first message, and Mousse renames the branch once (`git branch -m`, under the repository's lease); a private thread, a failure, a timeout or a taken name keeps the temporary name, and the folder never moves. Ownership comes from the thread's journal, not the name: a completed `workspace-provision` proves Mousse made the branch (`worktree add -b` fails on a taken name), and a completed `workspace-branch-rename` moves ownership to the new name (`threadBranchRecord`). A rename a stop interrupts is settled from the repository at the next turn; until then neither name is deleted. Threads made before that keep `mousse/<slug>` or `mousse/thread/<threadId>/<branchId>` branches, which are still Mousse's by their `mousse/` prefix. One the agent makes elsewhere is never touched. The agent may be on another branch; nothing follows it. What the thread reports (`ThreadWorkspaceManager.executionContext().branch`) is the branch HEAD is on now, none when detached.
- Only files change when Mousse restores something. HEAD, branches, the real index and the stash are never touched.
- Every ref Mousse writes or deletes is written with `--no-deref`, and a branch name that is a symbolic ref is never followed, so a ref can never move or delete the branch it points at.
- A turn's changes are uncommitted files until someone commits them. That is the normal state between turns.

## Refs and records

| What | Where |
| --- | --- |
| Latest snapshot of a thread | `refs/mousse/threads/<threadId>/<branchId>` (`workspace.json` `retainedRef`), moved by every snapshot receipt |
| Before / after of a change | `refs/mousse/changes/<receiptId>/{before,after}` (exactly this pair; inventory and release assume it) |
| A conversation branch's code | `refs/mousse/conversation-branches/<id>` |
| A chat agent's start and result | `refs/mousse/agents/<id>/base`, `refs/mousse/agents/<id>/result` |
| A delegated task's start and result | `refs/mousse/delegations/<childThreadId>/<delegationId>/{base,result}` (`:` in the id becomes `-`; listed in the subagent thread's `subagent-results.json`) |
| A workflow agent's spawn snapshot and its result | `refs/mousse/workflows/<profile>/<thread>/<agent>-base`, `refs/mousse/workflows/<profile>/<thread>/<agent>` (`workspace record` `retainedRef`) |
| The thread's files as last published | `refs/mousse/published/<threadId>` (kept in the primary's repository) |
| A saved worktree | `refs/mousse/saved/<record>` (its files; the staged state is its second parent), until it is brought back or forgotten |
| A worktree an older version retired | `refs/mousse/lifecycle/<profile>/<thread>/<key>/{base,result,snapshot,admin,kept/<sha>}`, left as they were: nothing reads or removes them |
| The thread's last snapshot, as data | `workspace.json` `snapshotSha`; `headSha` is the last HEAD Mousse saw (informational) |
| The same, in a folder without Git | `snapshot-workspace.json` `snapshotSha`, and the pin `refs/mousse/threads/<threadId>/main` in the hidden store |

`ThreadAction` (`src/shared/threadActions.ts`):

- `startSha`, `endSha`: the snapshots around the action.
- `changedPaths`: the files that differ between the two trees.
- `commits`: the real commits the action added to HEAD, first parent only, oldest first. Empty when HEAD did not move or history was rewritten.
- `git`: `{ headBefore, headAfter, branchBefore, branchAfter, rewroteHistory, operationInProgress? }`. The same record is on the receipt; a receipt with `git` is a snapshot receipt.
- `notice`: a line Undo, Redo or revert shows with its result (see below).

## Turn admission and outside changes

`ThreadActionService.recordOutsideChanges` (called where `saveUserChanges` used to be):

1. Takes a snapshot of the files.
2. Compares its tree with the latest recorded snapshot: `snapshotSha`, else the latest action's end, else `headSha` (a workspace from before snapshots), else HEAD.
3. When they differ, the files were changed outside a Mousse action (an editor, a terminal, `git` in a shell). That is recorded as a completed action of the actor `user` with a receipt, a turn id `user-changes:<id>`, no messages and no conversation start boundary, so the app never offers it as a turn to undo. The turn then starts from that snapshot, and Undo of the turn leaves the edits alone. A terminal takes no lease and records nothing itself: what was done in it before a message is found here like any other edit.
4. When they are the same, nothing is recorded and the new snapshot becomes the latest.

A turn in the thread's own worktree skips the snapshot when nothing there changed since the last recorded one (`OrchestratorService.ownWorktreeStart`): HEAD and the retained ref are read from Git's files, and `filesAreAtSnapshot` asks Git, with the last snapshot's index, whether any file changed or was added.

Turn start no longer requires a clean worktree, no longer moves uncommitted changes aside, and no longer compares the branch name or HEAD. `ThreadWorkspaceManager.verify` reports a workspace ready when the worktree exists and no Mousse operation is waiting for recovery (`recovery_required`, `prepared`, `git_applied`, `context_pending`).

A turn's start (from the workspace check to the start check) and its end (around the checkpoint) each read the worktree's top, Git folder, in-progress markers, HEAD and branch once, in one `rev-parse` and, when the branch is needed, one `symbolic-ref` (`src/mms/git/repositoryFacts.ts`). Every caller in that window (workspace check, lock identity, snapshot, checkpoint, receipt) uses those answers. What was read before the repository's lease is read again once it is held, and nothing carries over to the next window, so HEAD at the end and a `.git` replaced between turns are always read fresh. Hidden stores and synchronous callers ask Git themselves.

### Hand-off to the next turn

A turn that the previous turn's settle starts begins from that turn's end snapshot, without checking the worktree or taking a start snapshot (`OrchestratorService.recordTurnHandoff`, `settleTurnHandoff`, `takeTurnHandoff`). That turn is either a queued message the settle's queue drain claims, or the wake for notices that arrived during the turn: at its settle the thread runs reconciler rule 4 for itself, and a wake deferred while it was busy is made due, instead of waiting for the next reconciler pass. The hand-off is kept in memory and is used once at most:
- It is recorded only when a worktree turn completed and its end is a real, reversible snapshot (no `unrecorded-end.json`) that is also `workspace.json`'s latest snapshot.
- Only the turn it was armed for may use it: the queued message the settle's drain claimed, under that claim, or the wake runs pending at the settle.
- The settle runs rule 4 only when it has a snapshot to hand off. In other cases the regular reconciler handles pending notices.
- Pending workspace recovery still stops the next turn before it accepts a queued message.
- It is dropped at the settle when nothing is waiting or the turn was stopped, by a Stop, when the thread is deleted, when the armed start is released or skipped without a turn, and by whichever turn starts next.
- Before use it must still hold: no journal entry since, the same latest action and recorded snapshot, the same generation and conversation branch, and the worktree still there. An Undo, Publish or revert in between makes the turn read and snapshot the worktree as usual. A turn whose setup waited more than a second (its folders, its drive, the thread's lease) does not use it.

A hand-off turn shows no setup step once the hand-off is confirmed. An edit made outside Mousse in the seconds between the two turns counts as made during the next turn, as an edit made while a turn runs does.

What still stops a turn: an operation Mousse left unfinished (an interrupted restore or checkpoint), until recovery settles it. Recovery runs before the next turn and admits `recovery_required` too, so a thread an older version left waiting unlocks on its own. A refused publish leaves nothing unfinished.

## Checkpoint

`checkpoint()` records the action's end: it takes a snapshot, describes the Git work between the start and the end (`describeGit`), diffs the two trees, records the receipt and pins its refs. A failed or stopped turn is recorded the same way. There is no commit, so a user's own commit that a hook rejected is recorded as a failed action without anything to bypass; the `onFailure: 'record'` option is gone.

The receipt's two refs and the worktree's pin of its newest snapshot (`retainedRef`) are written in one `update-ref --no-deref --stdin` transaction; the journal entry follows, and the worktree's record (`workspace.json`) only after it. A start whose snapshot was just made or found already there is not checked again before the turn begins (`OutsideChangesResult.startCheck`).

A nested snapshot recorded while the action runs becomes one of its `contributions`, found by the action's time window (a snapshot has no ancestry to test).

Interrupted checkpoints recover by taking the snapshot again from the files. If that fails too, the operation stays `recovery_required` with the new error, so the reason shown is what stopped the retake.

## Measuring a turn's start and end

A turn that reaches its provider writes three `[turn-boundary]` lines to the daemon log, `logs/daemon.log` in Mousse's home (`src/mms/diagnostics/turnBoundary.ts`), whatever its provider: `start` when it reaches its provider, `provider` at the reply's first text (`"ended":"firstText"`, or `"replyDone"` when the reply had no text), and `end` when it settles. Each lists its phases, each named by the mark that ends it (at the start `folders`, `lease`, `recovery`, `workspace`, then the snapshot's `locks`, `snapshotHead`, `snapshotIndex`, `snapshotState`, `snapshotExact`, `snapshotIgnored`, `snapshotCommit`, then `startCheck`, `accepted`, `starting`, … `harness`; then the provider's own marks and `firstOutput`, its first thinking, tool call or text, and `firstText`; at the end `finishing`, the same snapshot steps, `describe`, `receipt`, `completed`, `settled`) with their milliseconds and, per phase, the Git commands started (`git`), their summed lifetimes (`gitMs`), the time `spawn()` itself held the event loop (`spawnMs`), the commands run synchronously and their time (`sync`, `syncMs`), the wait for the repository's lease (`leaseMs`), and a lower bound on how long the service's main thread was held (`heldMs`, from the stall watch's heartbeat: it counts only how late each 250 ms beat came, and only lateness over 50 ms, so a hold under about 300 ms counts as 0 and a counted hold reads up to 250 ms short; each line has the total wherever the watch runs). The start line also has `waitedMs`, from the run's request (a bot's chat turn: its owner's message) to the start of its setup. Commands are counted at each Git spawn site (`timeGitChild`, `timeGitSync`, `timeGitRun`), whatever executable they name; Git run through `simple-git` is not counted.

A Codex turn adds a `[codex-turn]` line for the part after `harness` (`src/mms/harness/vendors/codex/codexTurnTiming.ts`): whether its app-server was `new` or `warm`, a new one's `spawnMs` and `initializeMs`, and milliseconds from the hand-off to `connected`, `account`, `admitted`, `thread`, `turnStarted` (Codex accepted `turn/start`), `firstOutput` and `settled`. Each app-server Codex starts writes one `[codex-process]` line with its spawn and `initialize` times, and one line when Mousse closes it, with the reason, the caller and the turns on it (a warning when a turn was on it).

## Undo, Redo and revert

All three are one operation, `restoreChange(worktree, { base, ours, theirs })`:

1. `ours` is a snapshot of the files as they are now, taken under the mutation locks.
2. `git merge-tree --write-tree --merge-base=<base> <ours> <theirs>` merges the change in. Undo of a turn uses `base` = the turn's end snapshot, `theirs` = its start snapshot. Redo is Undo of the compensation action (`base` = the state after the undo, `theirs` = the state before it). Reverting an older turn is Undo of that turn against today's files.
3. On conflicts the operation is refused with the conflicting paths (`restore_conflict`) and changes nothing: no journal entry, no file, no state.
4. Otherwise only the files the merge changes are rewritten (exactly, see "Exact bytes") with `read-tree -m -u <ours> <result>` in a temporary private index (a copy of the persistent one, so Git sees the files still match), and the result is recorded as a new snapshot. A file on disk at a path the restore writes or deletes that `ours` does not hold (an ignored or excluded file, or what fills a folder that becomes a file) is no snapshot's: it is stored first under `refs/mousse/preserved/<operation>-<sha>`, and the result's `notice` names the ref and the files. Every `moveFiles` caller (restore, reconstruction, fork seeding) gets the same protection. Kept files are not kept forever: once they are older than the thread's Undo retention window (30 days unless changed), the hourly retention sweep deletes the thread's own preserved refs (see Lifecycle). A folder in the way that is too large or deep to keep file by file (over 10,000 files or 64 levels), or that holds another repository, refuses the restore before anything is written, naming the folder; a restore never goes ahead with part of it unkept.

Refused beforehand: a merge, rebase, revert or cherry-pick in progress or an unresolved conflict in the worktree (`workspace_conflict`, with Discard for a merge, none for a rebase), an expired action, a published action, and a later change that depends on the target. Revert also refuses an action whose start and end trees are the same.

Deviation from the first design: Undo does not require the files to equal the turn's end snapshot. Requiring it would refuse whenever the person has an edit in progress, which Undo has handled since #432. The three-way merge keeps edits to other files and refuses only edits that overlap.

HEAD and the real index never move. Undoing a turn whose commits are still on the branch leaves those commits there; `git status` shows the restore as ordinary changes. When any of the turn's commits is reachable from a `refs/remotes/*` ref the result carries `notice`: "These commits were already pushed to <ref>; Undo restores files only." (Redo has none; revert says "Revert".) `PromptUndoControls` shows it next to "Turn undone" until dismissed.

### Recovery

`prepared` records the snapshot before (`ours`) and the tree the files are about to become (`expectedTree`). After an interruption (`UndoService.recoverPending`, `CodeRevertService.recoverPending`) the files tell what happened:

| Files | Meaning |
| --- | --- |
| A receipt exists for the operation | the restore landed; the action is finished from the receipt |
| The tree equals `expectedTree` | landed; a snapshot and the receipt are recorded now |
| The tree equals `ours` | not applied; the operation is cancelled and the target is undoable again |
| Anything else | stays pending (`recovery_required`) for a person; nothing is overwritten |

Intents written before snapshots (no `ours`) are proven the old way, by HEAD and the commit message, so an operation interrupted across the upgrade still settles.

## Subagent and workflow results

Mousse never merges a subagent's or workflow agent's work into its parent. Every completion reports a frozen result to the parent agent, in the result it already receives, and the parent agent brings the work in itself with Git.

The report (`SubagentResultReport`, built by `src/mms/agents/subagentResultReport.ts`) holds:

- where it worked: its worktree, or the parent's own folder, marked as shared;
- `baseSha` and `resultSha`, the files it started from and finished with, each pinned under a `refs/mousse/` ref (table above) that outlives the worktree's cleanup and is deleted only with its thread;
- the files that differ between the two;
- the Git state it left: the branch HEAD is on, HEAD, and the first-parent commits since it started (the latest few, with a count), or that it rewrote history.

As text it ends with how to bring the files in: `git diff --binary <base> <result> | git apply --3way`, or a cherry-pick of the listed commits. A subagent that shared the parent's folder reports the folder's change between its start and end (from the parent's own turn records) and says its changes are already in the parent's files. A worker that changed nothing says so.

Where the report goes:

1. A delegated task: the wake notice the parent reads when the task ends, outside the notice's text budget, and `thread_wait` (`workspaceResult`, `workspaceResultText`). The base is the start of the subagent's first turn, the result the task's own checkpoint.
2. A chat agent: `finalizeAgent` records the worker's result, pins it, logs the report and marks the agent completed. Nothing is merged.
3. A workflow agent: `reportOwnedAgentWorkspace` pins the spawn snapshot and the result and returns a revision that names the parent's files unchanged, with the report as `result`.

After the upgrade, a merge of a subagent's result that an older version left unfinished (`child-integration` or `change-integration` in `running`, `prepared`, `git_applied` or `recovery_required`) is never run again: `cancelPendingIntegrations` records it as `cancelled`, and the thread gets a message naming it, on the workflow path too. A `git merge` it left stopped in the folder is named in that message ("still in progress in <path>") and can still be aborted with `operations.abort`. The delegation guidance agents see tells the main agent all of this.

## Publish

`PublishService` puts the thread's latest snapshot into the primary checkout as **one commit** on the branch the primary is on, made with the person's own Git identity (`commit-tree` without Mousse's author), so no snapshot and no commit of the agent's reaches the primary's history.

1. The thread's files are snapshotted under the locks. Changes made outside Mousse since the last action are recorded as an action of the user first. If the files are not the ones that were reviewed (`expectedSourceSha` is a snapshot, or any commit with the same files), publishing refuses with "refresh review"; the recorded outside change is what the next review shows.
2. The primary must be on the target branch and clean. Uncommitted files in it are not set aside; they refuse with their names. Ignored files are never written over: a path the published tree adds or changes (or a folder above one) that holds an ignored, untracked file in the primary refuses with the file names before the commit is made, and the fast-forward runs with `--no-overwrite-ignore`.
3. The tree is `merge-tree --write-tree --merge-base=<base> <primary HEAD> <snapshot>`. `base` is the snapshot the thread last published (`refs/mousse/published/<threadId>`), else the workspace's `baseSha`. Using the last published files keeps a second publish from conflicting with the first over lines the thread changed again. A conflict returns `state: 'conflict'` with the file names and changes nothing.
4. When the tree is the primary's own there is nothing to add, and no commit is made. Otherwise the commit is created, `prepared` records it, and `merge --ff-only --no-overwrite-ignore` moves the branch, the index and the files together; Git refuses before touching anything it cannot update. A refused fast-forward closes the attempt as `cancelled` (the branch did not move), so it never leaves the thread waiting.
5. The receipt (`kind: 'publish'`) has `publishedReceiptIds`: the thread's receipts other than publishes, on the active conversation branch, whose action has not been undone. The files are the thread's latest, so those are the changes they contain. Undo of a published receipt stays refused.

Recovery (`PublishService.recoverPending`) only records or cancels; it never publishes again and never touches the primary's files, index or branches. It reads the target branch's tip: when the recorded commit is the tip or an ancestor of it (the person may have committed on top), the publish is recorded as completed; otherwise it is cancelled with the reason. When the primary checkout cannot be read (a disk that is not mounted) nothing is decided and the next recovery tries again; when it reads and the target branch no longer exists, the publish is cancelled ("target branch <x> no longer exists"). A publish waiting to be settled concerns the primary checkout only, so it never holds up the thread's turns; a new Publish settles it first. A merge a publish from an older version left in progress is reported ("still in progress in <path>") and can still be aborted with `operations.abort`. It settles `prepared`, `git_applied` and `recovery_required` entries alike. A publish interrupted before snapshots was a merge commit and is recognised as landed when the reviewed commit is its ancestor. Calling `publish` again with the operation id of an unfinished attempt settles that attempt the same way first; only when it did not land does the explicit Publish go on.

## Pushing from the Git panel

A push sends commits, so uncommitted files no longer stop it. The result carries `notice` ("Pushed the commits. N uncommitted files were not pushed.") when the worktree holds any. The panel's refusals in a thread's worktree (Pull, Stage, Unstage, Amend) keep their rules and now say they are not available there, not that the branch is "checkpointed".

## How a worktree leaves, and comes back

Every worktree Mousse makes is on the worktree list (`WorktreeList.ts`), and every one leaves the same way: saved, then deleted against the save (`worktreeSave.ts`; the design is in `docs/plans/storage-cleanup.md`). The save is one commit under `refs/mousse/saved/<record>` holding every file of the folder byte for byte, with the staged state as its second parent; the record says `sweeping` with the save before the first file is deleted, and `saved` once Git no longer registers the worktree. No branch is deleted.

- Storage cleanup sweeps a worktree unused for its rule's days, a deleted thread's at once, and an ended dispatch job's at once (`WorktreeList.endDispatch`). One with more ignored files than a save holds stays where it is, with that reason.
- A worktree nobody claimed (one prepared for a new thread, or one a pull request start made before it failed) leaves the same way, but at once, under the thread's and the repository's leases (`releaseUnusedWorktreeAsync`). When its save holds nothing but its commit, the save and the record go too, with the branch made for it.
- When the thread is used, a saved worktree is added again at its path and its saved files written back. A lost one (its folder deleted outside Mousse) is rebuilt from the thread's latest turn snapshot (`snapshotOrigin`): at the snapshot's HEAD, on its branch when the tip is still that HEAD, detached otherwise. Staging is not restored. A thread whose worktree folder is missing with no record at all (one an older version retired, or one deleted by hand before the list) is recorded lost then, unless its drive or folder root is not there, and comes back the same way.
- Older versions retired worktrees into a trash with a reconstruction manifest. Nothing reads those manifests any more, and nothing migrates them. Their pins under `refs/mousse/lifecycle/<profile>/<thread>/<key>/` stay in Git, untouched, so that work can still be recovered by hand.

## Conversation forks

`fork` pins the action's end snapshot (or, for "current code", a snapshot of the files now) under `refs/mousse/conversation-branches/<id>`. No Git branch is made. The first fork also writes a record for the thread's first branch (`main`, `creationReason: 'initial'`), whose code stays under the thread ref `refs/mousse/threads/<threadId>/main`, so it can be switched back to. A thread that left its first branch before these records existed gets no made-up record; switching back to it is refused with `conversation_branch_unavailable`.

`activate` is one three-way merge, worked out before anything is written: from the code of the branch being left, onto the files now, towards the selected branch's own code (its ref). The branch's code is its last record (`workspace.json` `snapshotSha`), or, while no action (a turn, an Undo, a Redo, a revert or an outside-changes record) has been recorded on it since it was switched to, its own code from then (`switchedIn.own`). Edits made since the last record, such as the person's own in an editor, and edits brought along on the way in, come along to the next branch. Once an action records them, they are that branch's: a later switch leaves them there and its result names them, with a command that brings back the file exactly as it was ("value.txt is now as it was on Older. Your version stays on Main: switch back to it, or bring it back by running this in <folder>: git cat-file blob '<ref>^:value.txt' > value.txt.", the snapshot's exact bytes; `--filters <ref>:value.txt`, Git's form converted back, for a snapshot from before exact trees). The ref is the branch's when it holds that file; otherwise it is the switch's outside-changes record or a kept copy, for the Undo window.

When edits overlap with the selected branch's code, the switch is refused with the files named and nothing changed ("Switching to Older would overwrite your edits in: NOTES.txt. They stay on Main. Nothing was changed."). Otherwise outside changes are recorded for the branch being left (their receipt pins the files as they are), its ref is set back to its own code, a `prepared` intent records the tree the files become, and the merged files are written as a restore writes them (files in the way are kept under `refs/mousse/preserved/`, and the result says so). `snapshotSha` is then the files as they are, the active branch's ref points at them (a rebuild of a missing worktree reads it), and `switchedIn` records the branch's own code next to them. A switch that does not happen leaves `switchedIn` on the branch being left, so its outside-changes record does not make the person's edits its own.

A switch that stopped after its intent is never replayed. Recovery reads the paths it writes straight from disk (so a file that is ignored now still counts, an unrelated new file does not, and only the bytes are compared where `core.fileMode` is false): every path exactly as planned finishes it, recorded as the planned tree, so a file that appeared since stays an edit made since; none cancels it; anything else, including a path the person changed since, leaves it for a person. When a file it writes is saved while it runs, Git refuses before writing anything; the switch is then settled as not done and the file named. A save that keeps the same bytes does not stop it. Undo's and Revert's recovery read the files the same way. HEAD, the Git branch and the index stay as they are. A fork's `gitBranch` is the thread's own branch.

Cross-thread fork seeding creates the new worktree at the HEAD the snapshot was taken on, then writes the snapshot's files and makes the snapshot the thread's first one (`provision(…, { snapshot })`).

## Folders without Git

A project that is not a Git repository, a repository with no commit yet, and a thread with no project (it runs in a private scratch folder its runtime keeps for it) get the same snapshots, Undo, Redo, revert and per-turn review as a Git thread. There is no worktree and no branch: the folder is the person's, so the snapshots live in a **hidden store** of Mousse's own and the folder never gains a `.git`.

### The store

A repository Mousse creates (`git init --bare --template=`) and uses only with `GIT_DIR=<store>` and `GIT_WORK_TREE=<folder>`. Its config is never written.

| Folder | Store | Shared by |
| --- | --- | --- |
| A project that is not a Git repository, or has no commit yet | `<MOUSSE_HOME>/project-data/<projectId>/snapshots.git` | the project's threads |
| A thread with no project (its runtime's scratch folder) | `<MOUSSE_HOME>/thread-snapshots/<threadId>/snapshots.git` | the thread |

A repository with no commit is treated like a folder with no repository: its own `.git` is excluded and never read or written by a snapshot. A project that is a bare repository is not a candidate. The store has no HEAD and no branch, so a snapshot there has no parent, and its `git` record has no `headBefore`, `headAfter` or branch.

The store's own index (`<store>/index`) is the persistent snapshot index, so `git diff <snapshot>` against the folder, which the review reads, sees the files as of the last snapshot. `info/exclude` is rewritten with each turn: `.git/`, `.mousse/`, `node_modules/`, `.venv/`, `venv/`, `__pycache__/`, `.DS_Store`, and, at the top of the folder only, `/dist/`, `/build/`, `/target/`, `/.next/`, `/.cache/` (a source folder called `build` deeper down stays). The folder's own `.gitignore` files apply as in any repository, but they cannot take the built-in list back in: after every `git add`, whatever is under it leaves the store's index (`git rm --cached` with the list as glob pathspecs, `builtInPathspecs`), and the size limits count without it.

A store records exact bytes. Every store command runs isolated from the person's Git setup (`isolatedEnv`): no system or global config (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL` pointing at an empty file), no system attributes (`GIT_ATTR_NOSYSTEM`), no config from the environment, and fixed settings (`core.autocrlf=false`, `core.safecrlf=false`, empty `core.attributesFile` and `core.excludesFile`, an empty `core.hooksPath`, `core.fsmonitor=false`, `core.symlinks` at the platform default). The store's `info/attributes`, which outranks every `.gitattributes`, sets `* -text -filter -ident !eol !working-tree-encoding !diff !merge`. So no filter, end-of-line conversion or re-encoding runs on the way in or out, whatever the person's global config or the folder's attributes say.

### How Git reaches the store

A store belongs to the threads that recorded turns in it, never to the folder. `src/mms/git/hiddenStore.ts` keeps a scope (`AsyncLocalStorage`); Mousse's own Git helpers (`actions/git.ts`) and the review's `guardedSimpleGit` add `--git-dir`/`--work-tree` (or `GIT_DIR`/`GIT_WORK_TREE`) only for a command run inside the scope of a store, on a path inside its folder. The scope is opened for a thread, from its own `snapshot-workspace.json` (`threadSnapshotStore`, `inThreadSnapshotScope` in `SnapshotWorkspace.ts`): `withGitMutationLocks` opens it for every snapshot, restore, receipt and recovery, and the read paths (the review's turn and thread scopes, `commitExists` for them, the restore review's `restoreDiff`) open it for the thread they read. Nothing else is redirected, so the Git panel and everything else see the folder as it is.

Every store command passes the central Git check (`gitPolicy.ts`) as it runs, through `guarded` (actions/git.ts), the review's runner, or `runStoreGit` for the store's creation, ref maintenance and garbage collection. The store is named by `GIT_DIR` and its folder by `GIT_WORK_TREE`, never by the folder's own `--git-dir`, and the check accepts that pair only for a store under the Mousse home (`isOwnedSnapshotStore`). The store's index, HEAD and refs are then Mousse's, and `gc` is allowed there and nowhere else. Writing the folder's files is the person's: Undo, Redo and revert carry their request. The store's config is never written; each command passes `gc.auto=0` and the isolation settings itself. `tests/gitPolicyHiddenStore.test.ts` runs a turn, the review, Undo, Redo, a permanent delete and the trash expiry with refusal on (the default) and no violation.

That is what lets a folder become a repository later. When someone runs `git init` in a project folder, a thread that recorded a snapshot in the store keeps it (`WorkspaceResolver` gives it no worktree, with `unavailableReason: 'snapshot-store'`); one whose turns were all refused recorded nothing there and uses the repository like a new thread, and its Undo, Redo and review keep working from the store. A new thread uses the repository like any other, and none of Mousse's commands for it, or for the Git panel, go through the store. The store's `info/exclude` leaves the new `.git/` out.

A hidden store has no index of the person's, merge or rebase: `inspectPendingChanges`, `operationInProgress` and `requireClean` report nothing waiting.

### What is saved, and what is not covered

What a snapshot leaves out is reported in the same shape as for a Git thread: `coverageGaps` on the snapshot and in the turn's `git` record, and a `notCovered` line ("Not covered: data/big.bin (over 50 MB), node_modules (dependency or build folder, never kept in snapshots).") on its receipt, on the action and on the result of an Undo, Redo or revert that involves it. Missing coverage never stops a turn and never locks the thread. Before a snapshot is taken in a hidden store, `git ls-files --cached --others --exclude-standard` lists what `git add -A` is about to add, and:

- a file over 50 MB is left out, dropped from the store's index (so no older copy of it can be restored over it) and reported;
- a folder the built-in list excludes that is there (`node_modules/`, `.venv/`, `/dist/` and the rest; not `.git/`, `.mousse/`, `__pycache__/` or `.DS_Store`) is reported; what the folder's own `.gitignore` files leave out is not, as for a Git thread;
- an unreadable file or folder, and a nested repository with no commit, are left out and reported, and a nested repository with uncommitted changes is named (only its commit is recorded), as for a Git thread. Git in a nested repository always runs as that repository's own (`outsideHiddenStore`), never through the store.

A whole folder cannot be snapshotted when it is a home or system folder (the filesystem root, the home folder or a folder that holds it, or a system folder such as `/etc`, `/usr`, `/System`, `/Library`, `C:\Windows`, `C:\Program Files` or `C:\ProgramData` and anything in it: `isUnsafeSnapshotRoot`), or past 50,000 files or 1 GB in total (`configureSnapshotLimits` changes the limits for a test; a listing that does not fit in memory or does not end in a minute counts as too many files). That is a `SnapshotRefusedError` with a message the person can read ("Undo is off for this folder because it is too large (more than 50,000 files).") and it never fails a turn:

- At turn start, the turn runs without snapshots. Its conversation is recorded alone (a conversation action) with the message as its `notice` and the whole folder as not covered (`notCovered: "Not covered: . (too large (more than 50,000 files))."`), so Undo of that turn takes back the conversation and says why the files stay. The reason is kept in `snapshot-workspace.json` (`off`) and cleared by the next turn that can take a snapshot.
- If no snapshot can be taken at the end of a turn (the folder grew past a limit, or anything else failed), the turn is recorded as Git threads record it: it ends where it started, cannot be undone, and its receipt and action name the whole folder (`.`) as not covered.
- Any other failure at turn start, with no earlier snapshot to start from, is handled like a refusal, with `Undo is off for this folder: <what Git said>`.

### Admission and turns

`OrchestratorService` decides per turn (`snapshotFolderFor`): a turn that changes files (`agent`, `build`, a skill; not a read-only turn, a bot's, or a subagent's shared view) in a thread with no worktree of its own and a folder as above is recorded in the folder's store. The project's folder is the project's path; for a thread with no project it is the folder the selected runtime keeps for the thread (`ProviderAdapter.standaloneWorkspace`, implemented by Claude Code, Codex, Antigravity, ACP agents, Grok, and Cursor). A runtime that keeps no such folder records the conversation only, as before.

The turn then runs exactly as a Git thread's: `recordOutsideChanges` takes the first snapshot (changes made outside Mousse become an action of the person), `beginTurn`, and `checkpointExistingTurn` at the end; interrupted checkpoints and Undo operations recover at the next turn start. `capability.checkpointable` stays false for these threads, so everything that needs an owned Git workspace (isolated subagents, workflow integration, Publish) refuses as it did before.

When the folder a thread's runtime uses changes (another provider's scratch folder), the thread keeps its history and the first turn in the new folder records the difference as outside changes.

### Restores never touch what was not recorded

Each snapshot keeps what it did not cover with it: a `Mousse-Uncovered:` line of its commit holds its coverage gaps and the ignored files and folders that were there (collapsed to their folder, at most 2,000, marked when there were more). A turn's gaps are both its start's and its end's, the start's named "…, at the start of the turn".

Undo, Redo and revert take the merge's result and put back, as it is now, every path that:

- was not covered on the side being restored to (left out, unreadable or ignored there, so its absence there says nothing): a file over the size limit at the start that the agent shrank, or a file ignored at the start that the agent un-ignored, is not deleted;
- would be deleted when that side's record of ignored files is incomplete;
- is not covered now (a file that grew past the size limit during the turn) and would be written over.

Those paths stay on disk as they are and the result names them: "Left as it is: data.bin (not covered at the start of the turn)." No raw Git error reaches the person for them. A snapshot taken before snapshots kept this record changes nothing here.

### Threads that share a folder

The store is the lock: `withGitMutationLocks` takes the store's lease, not the thread's repository, so threads of one project take turns on snapshots and restores. Their edits meanwhile are simply files in one folder: a thread's start snapshot includes what the others did before it, and what they do during its turn is part of its turn.

Undo is the same three-way restore, so one thread's Undo keeps the files another thread wrote, and an overlap refuses with the file names and changes nothing. While another thread's turn is running in the folder, the restore gate refuses with `workspace_shared`, as for any two threads in one workspace (`liveWorkspaceClaims`); idle threads sharing the folder do not count as sharing it, because the merge protects their edits.

### Undo, Redo, revert and review

The services take the folder as their `workspacePath` and need no other change. The code that reads a thread's `workspace.json` for them (the protocol handlers, the review, the retention sweep, recovery) reads `ThreadWorkspaceManager.loadOrSnapshot()` instead: `workspace.json` when the thread has a worktree, else the snapshot workspace as the same shape with `snapshotOnly: true`, `lifecycle: 'ready'`, `conversationBranchId: 'main'` and the thread pin as `retainedRef`. `snapshot-workspace.json` is a different file on purpose: `workspace.json` means "Mousse made this worktree and may retire, rebuild and delete it", and every worktree rule (retirement, cleanup, rebuilding, Publish, inventory) reads only that file, so none of them can reach a folder that is the person's.

`actions.list` offers Undo and Redo as for a Git thread, so `PromptUndoControls` needs no special case. The review's turn scope is the pair of snapshots read from the store; its thread scope starts at the first recorded action. The Git panel's working-tree scope says "Not a Git repository" until the folder is one, and then shows the repository.

Refused or absent, as before: Publish (`workspace_not_ready`), push, forks and branch activation, isolated subagents and workflow worktrees, retirement, cleanup and rebuilding.

### Lifecycle

- Receipts' refs expire with the Undo window as for a worktree. `releaseSnapshotRefs` (the hourly sweeper, and `actions.sweepRetention`) deletes an expired receipt's pair while it still points where the receipt says, then runs `git gc --prune=now` on the store. Collecting garbage after a release, here or after kept files expire (below), happens only in a store Mousse owns, never in a person's repository; the thread's latest-snapshot pin and the other threads' refs keep what they hold.
- Files a restore or an abort kept expire after the thread's Undo retention window (30 days unless changed; the result's notice says how long). A thread owns a kept-files ref only by the exact name its writer uses: `refs/mousse/preserved/<operation>-<12 hex>` for an Undo, Redo, revert, branch switch, Discard or Abort whose UUID is in the thread's journal, or the `<operation>-abort-<12 hex>` name an abort of an older version recorded as `preservedRef`. An operation id that is a prefix of another thread's never claims it. The time counted from is the thread's journal record of that operation, under Mousse's clock; the kept commit is also dated by Mousse's clock (`mousseCommitEnvNow`), so an inherited `GIT_COMMITTER_DATE` can only make the wait longer. The deadline follows the same rule as Undo's own (`UndoRetentionService.retainedUntil`). `expirePreservedFiles` is run by the hourly sweeper but never in its first pass after the daemon starts. It first waits for the folder through the folder access check. It does nothing while the retention clock needs review or an operation is unfinished (`UndoRetentionService.unfinishedOperation`). Otherwise it records the refs that are due in the thread's journal (`preserved-files-expired`, an intent in the `prepared` state, which thread recovery leaves to its owner; it touches no file, so nothing else waits on it), deletes them in one `update-ref --stdin` transaction with the values it read, and records the outcome with exactly the refs that went. A held lock fails the whole transaction and nothing goes. An expiry that stopped between intent and outcome is settled by the next one from what is gone. Only in a hidden store is the garbage collected, and only after the outcome is recorded. A preserved ref that no operation of the thread names (written by an older version, or by a rebuild that has no operation) is left.
- **Restore commands.** Every command a notice shows to bring a file back (`restoreCommands.ts`) writes Git's bytes straight into the file, run in the repository's top folder the notice names: one command for each of the first five files, and "the same way" for the rest. A ref that holds the bytes as they were on disk (a kept copy, files a restore preserved) uses `git cat-file blob <ref>:<path>`; `git restore` would convert line endings and run filters on them a second time. A snapshot that records exact bytes uses `git cat-file blob <ref>^:<path>`, its exact tree. A ref that holds Git's normal form only (a snapshot from before exact trees, or an older version's abort copy) uses `git cat-file --filters`, which converts back as a checkout would. In POSIX shells the command is one subshell that stops at the first step that fails: no folder above the path may be a link (`[ ! -L ./a ]` for each), and those that are gone (a folder the abort removed) are made again (`mkdir -p`); the bytes go to `<path>.mousse-<8 hex>` under `set -C`, which refuses a name already taken, so a copy that is gone changes nothing; then `rm -f` removes what stands at the path (a link itself, never what it points to; a folder refuses) and `mv` puts the bytes there. A kept link comes back with its exact target (`ln -s --`, read with a sentinel so trailing newlines survive), an executable file with `chmod +x`; each notice knows a path's kind from the ref that holds it. On Windows the line is `cmd --% /c git cat-file blob "<ref>:<path>" > "<path>"`, because Windows PowerShell 5.1's `>` re-encodes output as UTF-16 and it refuses `&&` even after `--%`, so nothing can be chained to it: PowerShell passes everything after `--%` to cmd unchanged and cmd reads only its `/c`, so the same line works typed into either. It writes through a file link at the path or a link above it (Windows makes links only with Developer Mode or as an administrator), and a copy that is gone leaves the file empty; a kept link is not made again on Windows, and its command prints where it pointed. Paths are quoted for each shell (single quotes for POSIX shells; double quotes, with `%` left outside them, for cmd). A notice offers the command that puts a staged version back (`git restore --source=<ref>^2 --staged -- <path>`) only for files whose staged version the copy holds; a conflicted file has none there, and its versions are named under `<ref>^3` instead.
- A purge takes a thread's kept-files refs with its other refs: from its repository for a worktree or project-folder thread, and from its hidden store (through `releaseThreadSnapshots`, into the store's trash) for a folder without Git. While they are within their Undo window (or have no recorded time) they may be the only copy of a file, so the item is `discardRequired`: automatic trash cleanup keeps the thread, and the permanent delete dialog lists them as "Kept files · Only copy" and asks for the discard tick.
- A project's store notes each thread that records turns in it (`<store>/mousse/threads/<threadId>`).
- Deleting a thread for good keeps its snapshots (the ledger's `keptWork`): nothing below runs for it. Only a thread's expiry releases what it holds (`releaseThreadSnapshots`). This runs on every pass of the permanent delete, before anything is removed, and is safe to run again; a failure stops the pass, and the purge resumes and tries again instead of leaving refs or a store behind. A thread with no project moves its whole store to the trash. A thread of a project drops its pin, receipt pairs and conversation-branch pins, and moves the files its restores and aborts kept (the thread's own `refs/mousse/preserved/` refs, which exist nowhere else) to `refs/mousse/trash/<time>/preserved/` (those still within their Undo window only with the person's discard, `discardAuthorized`); then the store is collected and the thread's note is removed.
- Removing a project never deletes its store while a thread still uses it: those threads keep their Undo and the files their restores kept. The store is marked, and the last thread to go moves it to the trash (`retireProjectSnapshots`, `trashProjectStoreIfUnused`). A store no thread uses goes to the trash at once.
- The trash is `<MOUSSE_HOME>/trash/snapshot-stores/`. A store waits there, and a trashed ref waits in its store, for an hour (`SNAPSHOT_TRASH_QUIET_MS`); the storage cleanup then deletes it (`expireSnapshotTrash`, `expireTrashedSnapshotRefs`).
- The thread's own folder holds only `snapshot-workspace.json`, so the permanent-delete preview, which hashes and bounds everything in a thread's folder, never reads a store.

### Deviations from the first design

- A thread with no project keeps its store beside the project stores, not inside its thread data: a permanent delete reads and bounds the whole thread folder, and a store can hold a gigabyte.
- `resolveRepositoryIdentity` no longer writes `mousse/repository-location.json` into a folder that is not a repository. It did so for every non-Git project, and the file would have been recorded by the first snapshot as a change of the person's.
- `.mousse/` is left out through the store's exclude list and, if a `.gitignore` takes it back in, by dropping it from the index; Git refuses `add` with an exclusion pathspec that names an ignored path.

### Known limits

- Nested repositories with commits are recorded as links, not read.
- A store only shrinks when a receipt or kept files expire, or a thread or project goes. A deleted thread whose purge never ran leaves its store until the profile's data is cleaned by hand.
- The three-way restore protects another thread's edits, not its running turn's: Undo waits for it (the gate refuses), but the two turns' edits to one file are not separated.
- A snapshot in a hidden store is taken with the person's own (global and system) Git configuration, such as `core.autocrlf` and an installed filter; the folder's own repository configuration, if it has one, is not read for its settings, only checked for programs that must not run.

## Legacy compatibility

- Actions and receipts recorded before snapshots keep commits as `startSha`/`endSha`; Undo, review, forks and retention work on them.
- A thread locked by the old branch or history check has a journal entry in `recovery_required` whose action sits in `actions.json`. `ThreadActionService.recoverPending` (run at the next turn and by `operations.recover`) retakes the snapshot, so the thread unlocks after the upgrade. The same goes for the old "commit landed with files still changed" entry. Tested in `tests/workspaceSnapshots.test.ts`.
- Conversation branches made before snapshots keep their Git branch names; activating one no longer switches to it.
- `isPublished` is a receipt id in a publish receipt's `publishedReceiptIds`, no ancestry. Publishes made before snapshots keep the list they recorded.
- A publish interrupted before snapshots (a merge commit) is recognised as landed by the reviewed commit being an ancestor of the target branch. An unfinished subagent integration from an older version is recorded as cancelled and reported, never replayed.

## Known limits

- Discard (`workspace.discardPendingChanges`), offered for a merge conflict, resets the worktree to HEAD, and uncommitted turn results are part of what it drops. It acts on the click, with no prompt; a toast then says a copy is kept, the notice in its tooltip. The files are first recorded as a snapshot of an action of the person (or a plain snapshot; when neither can be taken nothing is discarded), a copy of everything, staged files included, stays under `refs/mousse/discarded/`, and the result carries `backupRef` and a `notice` with the command that brings each file back (`keptCopyNotice`, see "Restore commands").
- A rebuild from the turn snapshot (a lost worktree) does not restore what was staged; it starts with an index equal to HEAD. A saved worktree comes back with its staged state.
- A worktree's delete renames its folder aside first, so a writer that opens files by path after that gets "no such file". A write through a handle opened before the rename into a file between that file's last comparison and its `unlink` is lost with it; a write the delete finds is added to the save first.
- Large untracked files are in every snapshot, as they were in every checkpoint (out of scope in #464).

## Still to do

The phase 5 documentation of the model's terms (the architecture doc's body and the glossary) follows.

## Tests

- `tests/workspaceSnapshots.test.ts`: the snapshot model, an agent that switches branches, rewrites history, commits and pushes, creates a repository with no commit, rebase in progress, outside changes, three-way Undo/Redo/revert, recovery including locked legacy threads and a retake that fails again, snapshots that follow force-added ignored files, the branch the thread reports, forks and fork seeding, subagent results (a report with pinned base and result that survive the worktree, the parent's files, HEAD, index and branches untouched, no change, unfinished legacy integrations cancelled and not replayed), Publish (one commit with the person's identity and no snapshot in its history, a second publish, stale review, conflict, dirty primary, missing identity, ignored files never overwritten, recovery that only records or cancels, a refused fast-forward that does not lock), rebuilding a worktree from its snapshot, and GC.
- `tests/restoreCommands.test.ts`: the command each notice shows (Discard's kept copy, files an Undo found in its way, an older version's abort copy) is run in the shells of the system, sh, zsh and bash, or cmd, Windows PowerShell and PowerShell 7 (in the Windows CI job), and each file comes back byte for byte: CRLF, UTF-16, files with conversion attributes, and paths with spaces, quotes, `%`, `$` and a leading `-`.
- `tests/worktreeSave.test.ts`: save then delete and bring back on real repositories (changed, untracked, staged, executable, link and small ignored files; a stop half way; a file written after the save; the branch moved on); a worktree deleted outside Mousse, with or without a record, is rebuilt from the thread's latest turn snapshot. `tests/repositoryIdentityLease.test.ts`: a reader in another process never meets an empty lease while it is refreshed.
- `tests/storageCleanupService.test.ts`: an unused worktree is saved and removed, and comes back with its files; one that cannot be saved stays with the reason; a deleted thread's is saved and removed whatever the settings. `tests/net/bridge/dispatch/service.test.ts`: an ended dispatch job's worktree is saved and removed the same way.
- `tests/snapshotWorkspace.test.ts` (folders without Git): a turn is a snapshot and Undo restores it with no `.git` in the folder, `.gitignore` and the built-in list are honored, a repository with no commit keeps its `.git`; what a snapshot leaves out (files over the size limit, excluded folders, unreadable files, whole folders past a limit) is reported as coverage gaps; a thread keeps its store after `git init` while a new thread uses the repository; review from the store; threads that share a folder (Undo keeps the other's edits, overlap refuses, the store is the lock); a thread with no project; release and garbage collection; thread and project deletion; and the whole of it through the daemon with a scripted runtime.
- `tests/dirtyWorkspaceProtocol.test.ts`: push with uncommitted files, and Discard's record and notice.
- Updated for the new model: `tests/dirtyWorkspace*.test.ts`, `tests/reviewRange.test.ts`, `tests/reviewProtocol.test.ts`, `tests/promptUndoUi.test.ts`, `tests/net/bridge/routed/editorFolder.test.ts`, the Git panel tests.
- Process lane, updated for the new model: `tests/turnCheckpointUndo.test.ts`, `tests/gitFoundation{Undo,Recovery,OperationRecovery,Protocol,WorkspaceLifecycle,Integration,PublishGc}.test.ts`, `tests/gitDaemonMethods.test.ts`, `tests/undoRetention.test.ts`, `tests/receiptRefRelease.test.ts`, `tests/conversationForkRetirement.test.ts`, `tests/platformWorkflowWorkspace.test.ts`, `tests/resourceLifecycleNamedGate.test.ts`, `tests/chatService.test.ts` (a project agent's uncommitted edit stays uncommitted), `tests/resourceLifecycleQualificationStorage.test.ts` (trash moves checkouts with uncommitted files into Mousse's trash and they come back with the same bytes).
