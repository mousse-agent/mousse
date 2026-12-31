# Disk usage and retention

Mousse agent worktrees share Git objects and, when available, the repository's root
`node_modules`. Discovery-first agents use sparse checkouts containing their declared edit
files plus the transitive dependency/dependent blast radius. This avoids copying unrelated
tracked files or installing an identical dependency tree for every worker.

## New worktrees: parallel and sparse checkout

A thread's or subagent's new worktree is written by Git's parallel checkout (`checkout.workers=0`, one
worker per core) unless your Git config sets `checkout.workers` itself.

To give a large project's new worktrees only some of its paths, name a file of sparse-checkout
patterns in the project's Git config, and turn on Git's per-worktree settings so the sparse
checkout stays in Mousse's worktrees:

    git config extensions.worktreeConfig true
    git config mousse.sparseCheckout .mousse-sparse   # relative to the project's top folder, or absolute

The file holds one path per line (`#` starts a comment). Plain folder names use Git's faster cone
mode; a line with a pattern character (`*`, `?`, `[`, `!`, `\`) switches to Git's pattern mode.
Your own checkout of the project stays whole. A missing or empty file, or per-worktree settings
turned off, stops the new worktree before anything is made. If the file goes away later, a worktree
restored from its snapshot comes back whole.

## Spare worktrees

Mousse keeps one spare worktree ready for each repository in use, so the files of a new thread's worktree
are there sooner. Git does not list it and it has no branch. A new thread takes its files and Mousse makes the
next one in the background. Settings → Storage → Spare worktrees shows each one with its size, removes one, and
turns them off for this computer, which deletes them all.

- Only a repository that got a new worktree in the last 7 days has one. It also goes when the repository's
  project is removed, and when new worktrees go to another folder.
- A repository whose files take more than 1 GB gets none. For a sparse checkout only its own paths count. The
  size is worked out before anything is written.
- All of them on one drive take at most 2 GB. The most recently used repositories come first.
- One is made only when 20 GB stay free on its drive. With less than 10 GB free they are deleted before
  anything else, also when that rule in Storage is off.

They count under Worktrees in the disk usage, apart from the worktrees of threads.

## Packaging

Packaging commands delete the reproducible `release/` staging tree before building. This
prevents unpacked applications and installers from older builds accumulating indefinitely.
The cleanup is deliberately restricted to `<project>/release`; it never removes `tmp/`,
source, dependencies, user projects, conversations, recoverable agent branches, or Mousse
runtime data.

`tmp/` is user/developer-owned and has no automatic retention policy. Remove its contents
manually only after verifying they are no longer needed. Runtime worktree cleanup deletes a
worktree only after saving every file of it, uncommitted ones included, and the save brings it back
when its thread is used; see `src/mms/worktree/worktreeSave.ts`. What is due, and why, is decided in
`src/mms/lifecycle/storagePlan.ts`; the rules are in [plans/storage-cleanup.md](plans/storage-cleanup.md).

Run `npm run disk:report` for a read-only category report. Symbolic links are not followed,
so a shared worktree dependency tree is counted once instead of once per agent.

## Old named agents

Named agents (created from the former Agents tab) no longer exist, and nothing creates new ones.
Data from earlier versions stays where it was: a task's `agent-episodes.json`, its saved agent
contexts, and the result branch of each isolated write episode. Disk usage counts the worktrees they
left under Worktrees, with the folders no record names, and a deleted thread's data goes with it. Nothing merges them automatically. To keep an old result, merge its retained branch by
hand, for example `git merge mousse/agent/<id>` from the project checkout (the branch name is in
`agent-episodes.json` under the episode's `binding.branch`, and `git branch --list "mousse/agent/*"`
shows what is left).
