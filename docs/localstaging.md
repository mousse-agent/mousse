# Mousse localstaging

Mousse localstaging is a second Mousse app installed beside your normal one. It runs the open pull requests labelled
`ready`, combined onto master, so you can try them together on your own computer before they are merged.

It has its own name, teal icon, home (`~/.mousse-localstaging`), Electron data folder, keyring entry, service names and computer
id (`src/shared/appFlavour.ts`). Your phone and other computers see it as another computer, "<name> localstaging".
It never opens `~/.mousse`, never registers `mousse://` and never updates itself. Your normal Mousse stays on its
own channel and is never stopped or changed.

## Updating it

```
node scripts/localstaging.mjs update
```

Or, once it is installed, the copy it keeps of itself: `node ~/.local/share/mousse-localstaging/bin/localstaging.mjs update`.

1. **Combine.** The `ready` PRs (or `--prs 3298,3311`) are folded onto master with `git merge-tree` in a local mirror. Nothing is checked out or pushed. `CHANGELOG.md` lines are joined. A PR that clashes is left out, with the files and what it clashes with (master or another PR). Fixes belong on the PR.
2. **Build.** The combined commit is unpacked from `git archive` into the cache, and dependencies are linked from a cache keyed by the lockfile. The build runs beside the typecheck. When the typecheck fails, the PRs that touch the failing files are checked alone on master. The one that fails, or the last one that breaks it with others, is left out, and the rest is built again. The Rust helpers are cached by their source and rebuilt only when it changes. The network helper is built at the commit master pins.
3. **Update in place.** The new version goes into `versions/<id>` beside the previous one. `current` is switched, and localstaging restarts. If it does not report ready within 90 s, the previous version is started again. Two versions are kept.

The first update takes longer (dependencies and Rust helpers). After that, an update takes about two minutes on animatrix-k.

| Command | What it does |
|---|---|
| `combine` | Shows what gets in and what is left out, and why. Builds nothing. |
| `status` | The version in use, its PRs, and whether it is running. |
| `open` | Starts localstaging if it is not running. |
| `rollback` | Goes back to the previous version. |
| `remove` | Deletes the install and the launcher. `--with-profile` also deletes its home. |

## Where things are

```
~/.local/share/mousse-localstaging/        the install: versions/<id>/, current, electron/, deps/, bin/
~/.local/share/applications/mousse-localstaging.desktop
~/.mousse-localstaging/                    its profile: kept across updates, so pairings survive
/var/tmp/mousse-localstaging/              build cache: repo mirror, dependencies, helpers, logs
```

Each version's `resources/app/localstaging.json` lists the PRs in it, each with a one-line summary (the first sentence
of the PR's Problem section, else its Change section, else its title), and the ones left out, with the reasons.

## Trying the PRs

The flask in localstaging's navigation rail opens the checklist of the build it runs: the version, master's commit and
the PRs in it. Mark each PR **works** or **broken**; the same press again clears the mark. Marks are kept in
`~/.mousse-localstaging/localstaging/marks.json` by PR number and head commit, so they survive restarts and updates
until the PR gets a new commit. **Broken** opens a note: **Send to #N** posts it as a comment on that PR from your `gh`
account, saying it comes from localstaging and naming the version and the other PRs in the build. **Undo** in the toast
deletes the comment again. PRs that change only tests, docs or scripts, and the PRs left out with the reason, are listed
apart. The normal Mousse has no manifest and shows none of this.

## Asking Loki

When the owner says "localstaging", Loki starts a thread in the Mousse project on the computer it should update
(animatrix-k by default). The thread runs `node scripts/localstaging.mjs update` and sends back the report: the
PRs in, the PRs left out and why, and the time taken. "localstaging 3298 3311" passes `--prs 3298,3311`.
