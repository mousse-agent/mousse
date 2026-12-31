# Releases and versions

How Mousse is versioned, how nightly and stable builds are made, and what gets a version of its own.

## Channels

| Channel | Made by | When | Published as |
|---|---|---|---|
| CI build | `ci.yml` | Every PR and every push to `master` | Nothing; it only checks that the app builds |
| Nightly | `nightly.yml` | Once a day at 21:30 UTC (03:00 IST), only when `master` has new commits | A GitHub prerelease, never marked latest |
| Stable | `release.yml` | When someone pushes a `vX.Y.Z` tag | A draft GitHub release, published by hand |

Both nightly and stable builds gate offering updates on the full check set: typecheck, lint, build, the Windows-relevant tests, the full suite (`npm test`) on Linux, each packaged CLI reporting the right version, and a secret scan of the packaged app (on the Linux packages, which hold the same app code as Windows). In these builds a failed test gets two more tries, because a few timing-sensitive process tests occasionally fail on shared runners; a test that fails every try still blocks. Stable builds draft the release only after every check and every platform finishes.

A nightly publishes each platform on its own, Linux first, and never waits for one that has no machine:

| Platform | Its checks (`ci.yml` with `platform`) | Published |
|---|---|---|
| Linux | **Linux checks**: workflow tools, typecheck and lint, build, full suite, voice engine | **Publish nightly** creates the prerelease with the x64 files as soon as they are built (about 6 minutes). Once the Linux checks pass, the x64 update feed (`nightly-linux.yml`) and the arm64 files with theirs (`nightly-linux-arm64.yml`) follow |
| Windows | **Windows checks**: the Windows-relevant tests | Files, once the Linux and the Windows checks pass, then `nightly.yml` once both the x64 and the arm64 app have been uploaded or failed |
| macOS | The macOS tests and the macOS voice engine, on the Mac that builds the app (`package.yml`) | Files, then `nightly-mac.yml`, once the Linux checks and the Mac's own pass |

- **The Linux checks cover the code every platform shares.** If they fail or are cancelled, that run's prerelease and git tag are deleted and the run fails. Windows and macOS files are uploaded only after them, so there is nothing else to take back.
- **Failed Windows or Mac checks, or a failed build, leave out only that platform** and fail the run. The others stay published.
- **Nightlies reuse what has not changed:** the compiled network helper and Groups client, and, on Linux and Windows, the installed npm packages (`.github/actions/install`, `.github/actions/cache-rust-helper`). Each copy is kept for its exact sources, lockfile and runner image. A stable build compiles both and installs every package again.
- **No machine is not a failure.** GitHub drops a job that waited about an hour for a Mac. macOS is then left out of that nightly. While the release exists, **Re-run failed jobs** on the run asks for the Mac again and adds macOS to the same release.
- **Finalize release** lists each platform as published, left out or failed, with the reason. It fails the run only when a platform failed. GitHub itself may still show a run whose Mac job it dropped as cancelled.
- **`SHA256SUMS-<version>.txt`** is updated with every upload, before the update feed that names the files.
- **Nightlies may run at the same time**, so one that waits for a Mac never holds up the next. Each writes only to its own release: the tag ends in the run's number, and the cleanup deletes a release only when its run number and commit are the run's own.

GitHub emails the person who last changed the workflow about a failed run.

### One Mac per nightly

GitHub gives this repository only a few Macs at a time, so a nightly asks for one: it builds, signs and packages the app, then runs the Mac checks (`.github/actions/mac-checks`). Pull requests and pushes ask for none. To run the Mac checks for a branch that changes macOS code, start **CI** by hand on that branch (Actions → CI → Run workflow); that also runs the full suite.

### When a nightly runs

The nightly compares `master` with the commit of the newest nightly release. With no new commits it stops after that check. A nightly whose Linux checks did not pass deletes its release and tag, so the next night tries again. Run it by hand from the Actions tab (Nightly → Run workflow); tick **force** to build even without new commits.

The newest 10 nightly releases are kept; older releases are deleted. Their tags stay, so the changelog can tell which nightly first had each line.

Desktop builds exist for x64 and arm64 on Windows (`Mousse.Setup.<version>.exe` and `Mousse.Setup.<version>-arm64.exe`) and Linux (`Mousse-<version>.AppImage` and `Mousse-<version>-arm64.AppImage`), and for arm64 on macOS. Each packages on a runner of its own architecture, and carries the network helper built for it (see [the engine's desktop builds](net/engine-desktop-builds.md)).

macOS gets one disk image, `Mousse-<version>-arm64.dmg`, for Apple silicon. When the signing and notarization secrets (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) are configured, builds are signed with Developer ID, Hardened Runtime and Apple notarization (stapled to both `Mousse.app` and the `.dmg`). The build also has `Mousse-<version>-arm64-mac.zip`, the file in-app updates download. Without a Developer ID certificate they fall back to ad-hoc signing without notarization and do not update themselves, and macOS blocks the first launch: open Mousse once, then choose **Open Anyway** in System Settings → Privacy & Security. Its `mousse-cli` is inside the app at `Mousse.app/Contents/Resources/mousse-cli`.

Packaging gives `Mousse.app`'s main executable its own build ID (`LC_UUID`), before signing (`scripts/macho-uuid.mjs`). macOS uses that ID to find the app behind a process for the Local Network permission, and the one Electron ships is the same in every app on that Electron version. Mousse's ID comes from its app id and processor type only, so it is the same in every build: don't change how it is made. The Electron helpers inside the app keep Electron's IDs, because macOS counts their traffic as the main app's. Crash reports of the small launcher itself no longer match Electron's published symbols; those of the Electron framework, where nearly all the code is, still do.

There is no ready-made Intel Mac build: 0.3.0 is the last stable release with one. Mousse still builds and runs on an Intel Mac from source: follow [For developers](../README.md#for-developers) to run it, or run `npm run dist:mac` there for a `Mousse.app` and disk image of its own (it needs Rust; see [the engine's desktop builds](net/engine-desktop-builds.md#building)). An Intel app installed from an older release still shows newer versions, but can't download them. The Intel app on an Apple silicon Mac moves to the arm64 one with its next in-app update.

## The app version

- `package.json` holds the only version. The GUI (bottom of the Settings sidebar), `mousse-cli --version`, the daemon's `hello_ok.serverVersion`, provider client info and installer names all come from it.
- `master` always holds the **next** stable version. After `v0.1.2` ships, the next PR sets `0.1.3`.
- Nightlies are SemVer prereleases of that version: `0.1.2-nightly.20261022.17` is the nightly built on 22 October 2026 (UTC) by workflow run 17. It sorts before `0.1.2`, so a nightly never looks newer than the stable release it leads to. The release page names the commit.
- Windows file and product versions take only numbers, so a nightly's `Mousse.exe` shows `0.1.2.<run number>` in Explorer. `mousse-cli --version` and Settings show the full version.
- Nightlies use their own app icon, a periwinkle glass on a raised navy tile, so they are easy to tell apart from stable. Packaging copies `resources/nightly/icon.png` and `icon.ico` over the stable icons when the version is a nightly.

Which number to bump, while Mousse is below 1.0:

- **Patch** (`0.1.x`): fixes and features that keep existing data, daemons and peers working.
- **Minor** (`0.x.0`): large features, or any change that bumps a contract version below in an incompatible way.

## Cutting a stable release

1. Make sure `package.json` on `master` holds the version you are releasing, for example `0.1.2`, and that a recent nightly of that commit passed.
2. Tag that commit and push the tag: `git tag v0.1.2 <commit> && git push origin v0.1.2`. The workflow refuses a tag that does not match `package.json` or is not on `master`.
3. When the workflow finishes, open the draft release. It has the installers (`Mousse.Setup.<version>.exe`, `Mousse-<version>.AppImage`, `Mousse-<version>-arm64.dmg`), the CLIs, `SHA256SUMS-<version>.txt` and notes generated from the PR titles since the previous stable tag. Add the highlights, download the assets once and check them against the checksums (see [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md)), then publish.
4. Open a PR that bumps `package.json` to the next patch version: `npm version 0.1.3 --no-git-tag-version`.

Nightlies stop with an error while `master` still holds a version that is already tagged, so step 4 cannot be forgotten for long.

Installed builds see the new stable release only once its draft is published.

## In-app updates

Installed Mousse updates itself from these GitHub releases (`src/main/updates/`, built on `electron-updater`).

- **Channel.** The channel follows the installed build: a nightly build follows nightlies and a stable build follows stable releases. Settings has no channel picker. A stable build always follows stable releases and never offers a nightly, even when a nightly build saved the nightly channel in the same user data folder. On a nightly build, a channel saved by an earlier version is still read from `updates.json` in Electron's user data folder. Moving from a nightly to stable never installs an older build: it waits for a stable release newer than the running one, because an older build may not read data a newer one saved.
- **Checks.** The first check runs 15 s after the app starts, then every 30 minutes, and again when a window gains focus at least 10 minutes after the last check. Failed checks back off up to 2 hours without showing anything; a check started from Settings shows its error. Each check reads GitHub's release feed and one small manifest, with no GitHub API calls and no rate limit.
- **A nightly without this platform.** Nightlies are published one platform at a time, and one may be left out. The desktop app reads only the newest nightly's update feed: when that release has none for this platform, the app says it is up to date until a nightly has one. `mousse-cli update check` and `install` take the newest release that has this computer's file. Updating such a computer from another one to that version is refused with the reason, and nothing changes there.
- **Download.** Nothing downloads until the user clicks Download in the update popover (the rail button that appears under Settings). After the first update, Windows and macOS download only the changed blocks listed in the `.blockmap` of the installer or zip. Downloads are checked against the manifest's SHA-512.
- **Install.** The user confirms in "vX is ready": one line when nothing else is affected, otherwise a row each for this computer, the turns running in every profile (counted by the service, `updates.remote.turns`) and each computer using this one, which reconnects after. Running agent turns are stopped and marked interrupted (the Run Engine does not resume them on its own; each is continued from its thread). Mousse disconnects, stops the background service, runs the installer silently and opens the new version, which starts a new service. On macOS, Mousse quits once macOS has unpacked the new app and checked that the same team signed it (up to 10 minutes); an update macOS refuses (another signer, Mousse running from the disk image) fails the install with macOS's reason. The update is handed to macOS only then, never at download, because macOS would otherwise install it on any quit. If the service does not stop within 30 s, or the installer cannot be started at all, the service comes back, the download stays, and the popover offers to try again. If Mousse has already started quitting, or the installer ran but the version did not change, the next launch says the update did not install and offers it again. The installer opens the new version with a normal environment, so settings passed only through environment variables, such as `MOUSSE_HOME`, apply again only when Mousse is next started that way.
- **Linux AppImage and launchers.** The new AppImage replaces a file named without a version in place; otherwise it goes beside the old one under its release name, and the old file is removed only after the new one is in place. The new version starts once the old one has exited, with the same command-line arguments. On every start and every install, Mousse points the user's launchers (`.desktop` files in `$XDG_DATA_HOME/applications`, usually `~/.local/share/applications`) that name this AppImage, the file an update replaced, or a Mousse AppImage that no longer exists beside it at the current file, keeping their arguments. It sets their icon to `mousse`, or `mousse-nightly` on nightlies, installs the build's icon at every standard size (16 to 512 pixels) in the user's `hicolor` theme, removes other copies of that icon name there (other sizes, `scalable`), and asks GNOME and KDE to reload their menu and icon caches (KDE through the `org.kde.KIconLoader.iconChanged` signal). When there is no Mousse launcher, it creates `mousse.desktop`.
- **From another computer.** Settings → Devices shows **Update** under a computer that is behind this one when its app is open and takes update requests (`net.info` says `update.requests`). Only a computer with Full control there can ask: its `update.*` calls are refused at any other access level, also over the new networking. The other computer downloads exactly this computer's version from its own feed, and the confirmation here shows how many turns run there. Install starts a 10-second countdown on its screen, "Updating from <computer> in 10 s", with Cancel. If more turns run when the countdown ends than were confirmed, it waits for them. Right before installing, it checks the asking computer's access again. Every Mousse home sharing the install stops too, and one install folder runs one update at a time. A computer this one set up over SSH is still updated over SSH. The same **Update**, and going back below, are on the Devices page of another computer that this one has Full on: that computer then asks its device, for its own version. Not for the computer in use, or for a device of the older networking. The limits are `MOUSSE_NET_UPDATE_*` (`src/shared/remoteUpdates.ts`).
- **Update everywhere.** When another computer is behind the version this computer updates to (the one offered here, or its own when it is up to date), the update list is a wider dialog on the shared modal surface: the target version once at the top with what it brings (its first four changes, the rest behind **Show N more**), then this computer and each paired computer with the version it runs and, on its own line, how it updates (from here, over SSH, or downloads then restarts) or why it can't (Mousse isn't open there, paired one way, too old to update from here, its own reason, offline), with one **Update everywhere…** under them; this computer keeps its own download or restart on its row, and no row has its own notes. The pill always opens this list. A computer counts when it runs an older version than that target on the same channel: a computer between this one's version and the offered one counts too. Another channel is left alone. A computer whose app is closed or can't update itself is listed to update by hand, and one that is offline is listed as offline. The confirmation, "Update N computers to X?", starts every computer downloading the exact version at once, this one included. Install waits until all are ready or the prepare deadline passes, then installs the ready ones; machines this computer set up over SSH are installed from here; this computer restarts last, and only when it needs the version. The background service keeps the rollout in the profile's database (`src/mms/updates/rollout.ts`), resumes it after this computer's restart when a window reads it, and asks each computer its version itself. No answer by the reconnect deadline reads "Couldn't verify", corrected when that computer later reports the version. A computer that was offline, failed or was cancelled is updated again only by its row's retry, which asks its version and access first. Unfinished rows (`Couldn't verify`, `Update by hand`, `Offline`, `Failed`) flip to `Updated` when that computer reports the target version; once every computer is updated, the results linger briefly and clear on their own, and stale results for an older version or past the done TTL are dropped automatically. The deadlines are `MOUSSE_NET_UPDATE_ROLLOUT_PREPARE_MS` (20 min), `MOUSSE_NET_UPDATE_ROLLOUT_RECONNECT_MS` (10 min), `MOUSSE_NET_UPDATE_ROLLOUT_RECHECK_MS` (1 min) and `MOUSSE_NET_UPDATE_ROLLOUT_DONE_TTL_MS` (24 h). An app that starts from the install folder clears an install lock whose process is gone, so a retry does not wait out the lock.
- **macOS.** Only a build signed with the Developer ID (as official releases are) updates itself, because macOS installs an update only when the same team signed it. Ad-hoc builds, such as forks or a release built without the signing secrets, say "Updates on macOS need a signed build." A Mac on a build from before in-app updates came to macOS installs one newer disk image by hand once.
- **Not covered.** Ad-hoc signed macOS builds, Linux builds not started from their AppImage (a headless Linux install updates itself instead, see "Updating Mousse without its desktop app" below), development builds, and the portable `mousse-cli-<version>-win-x64.exe` download. `MOUSSE_DISABLE_UPDATES=1` turns updates off.

Release files the updater reads, attached by `package.yml` and checked there:

| Release | Windows | Linux | macOS |
|---|---|---|---|
| Stable | `latest.yml`, `Mousse.Setup.<version>.exe(.blockmap)`; on arm64 the same feed, `Mousse.Setup.<version>-arm64.exe(.blockmap)` | `latest-linux.yml`, `Mousse-<version>.AppImage`; on arm64 `latest-linux-arm64.yml`, `Mousse-<version>-arm64.AppImage` | `latest-mac.yml`, `Mousse-<version>-arm64-mac.zip(.blockmap)` |
| Nightly | `nightly.yml`, same installer files | `nightly-linux.yml`, same AppImage; on arm64 `nightly-linux-arm64.yml` | `nightly-mac.yml`, same zip |

Windows has one feed for both architectures (`scripts/windows-update-feed.mjs`), because electron-updater reads the same file on each. It takes the installer with the running architecture in its name, else the first, so the x64 installer comes first and the arm64 one second. A nightly whose arm64 installer was built but not uploaded gets no feed until **Re-run failed jobs** uploads it. When the arm64 build itself failed, the feed names x64 only, and Mousse on arm64 says it is up to date until a release has its installer (versions from before this check install the x64 app). The x64 app stays x64 on an arm64 computer: to get the arm64 app back, run `Mousse.Setup.<version>-arm64.exe` once. The macOS feed is the one the Mac build writes plus the oldest macOS it runs on (`scripts/mac-update-feed.mjs`); it names only `arm64` files, which an Intel Mac's updater never takes.

To try the updater from a checkout, serve a folder with a `latest.yml` (or `nightly.yml`) and its installer over HTTP and start `npm run dev` with `MOUSSE_UPDATE_FEED_URL=http://127.0.0.1:<port>/`. On Windows, checking and downloading work in a development build; on Linux, downloading needs a real AppImage. Do not install from a development build.

### Updating Mousse without its desktop app

A computer that runs only the Mousse service (a server, WSL, a Mac mini, a Windows box with no window open) installs updates itself (`src/mms/updates/selfInstall/`): from another computer's **Update**, from Update everywhere, and from `mousse-cli update`. It reports `update.self` (and `update.rollback`, the version it kept, while no desktop app is open there) to its other computers, so they offer it like a computer whose app is open. A desktop app that connects to the same service takes the requests over while it runs. No computer polls for updates on its own: the computer that asks picks the version (Update everywhere's rollout, or the version named on the command line).

Every platform takes the same steps; only how a version is switched differs.

- **Download and checks.** Only the exact version asked for, only from the project's GitHub releases over HTTPS (redirects are held to HTTPS too), and only a file whose SHA-256 matches its one line in the same release's `SHA256SUMS-<version>.txt`. The file is written through one stream, so a full disk fails the request with its reason and the service keeps running. An update only goes forward, and a stable build takes stable releases only.
- **Staging.** The file becomes a version folder in a private staging folder on the install's own file system, is checked there (below), and only then moves to `<root>/<version>`. The running version is kept beside it for Roll back. The profile, settings and credentials in `MOUSSE_HOME` are never touched.
- **Kept versions are checked again before use.** Each version folder made from a release file records that file's name and SHA-256 (`.mousse-release.json`), and on Linux a digest of the unpacked tree taken right after unpacking. On macOS the record holds a digest of the bundle, taken when it was unpacked from the checked zip, or right after the running bundle was cloned and its signature checked (`"source": "running"`, no release checksum). A kept version (the one for Roll back, or one staged earlier) is used only while it still matches: the tree digest on Linux, the file's SHA-256 for Windows programs and setup programs, the bundle digest and the signature checks on macOS. It is checked again at the switch, under the install lock, before anything is journaled, switched or run: a version whose bytes changed after it was prepared is refused (prepare it again), and on macOS the clone about to be swapped in is compared with the record too, with no network. Otherwise, or with no record (a version installed by hand), it is downloaded and checked again, and the folder is replaced only once the new copy checks out. Nothing of a changed folder runs, not even `--version`.
- **One install lock with the desktop app.** The lock is keyed by the folder the desktop app locks for its own updates (`Mousse.app/Contents/MacOS`, the installed app's folder, the portable file's folder; Linux's root), so the app and the service never update one install at once.
- **Handoff.** The switch runs outside the process that asked: `systemd-run --user` under systemd; on Windows the scheduled task `MousseUpdateHandoff`, which is outside the service's process tree and the task that started it; elsewhere a detached process of its own session. It takes the install lock over in one step, waits for the commands that asked to end (on Windows they hold the files it replaces), stops the service cleanly, switches, starts it the way it ran and waits for it to report ready on the new version. If it does not within `MOUSSE_NET_UPDATE_RESTART_MS` (3 min), the previous version goes back the same way and the reason is kept. The switch is settled only once what starts is confirmed: the launcher names the version, the bundle at its path is the kept one, the portable file is the kept copy byte for byte, the installed app's `Mousse.exe` carries the version. Until then the switch stays pending with its reason and both versions stay. A switch whose handoff is gone (the computer restarted) is settled the same way when the service next starts.
- **Restarting the way it ran.** A systemd user unit is started by its name, whatever it is. A login agent is kickstarted by its label only when it starts this bundle's program (`Contents/MacOS/Mousse`, or the older `mousse-cli`). The `MousseMMS` scheduled task is run only when its action is exactly this install's service (the portable file, or the installed `mousse-cli.cmd`/`mousse-cli.exe`, or `Mousse.exe --cli`, with `service run` and at most `--home`) for this home (`--home`, else the user's `MOUSSE_HOME`, else `~/.mousse`), and only when it started the service that runs (the task is running and its process is the service or one of its parents). Any other task, or a service started by hand, is left alone and the service starts with its own arguments and `--home` instead.
- **A failed restart, reported.** The journal keeps the request a switch carried out and the computer that asked. When the restart fails and the previous version comes back, the service answers `update.status` of that request with the reason. Update everywhere's row and the Devices dialog of the asking computer show it once they reach the computer again.
- **Roll back.** The previous version stays until the next update. `mousse-cli update rollback` switches back to it here; from another computer, Settings → Devices → **Roll back** asks for exactly the version that computer reported keeping, through the same request, countdown and Full control; any other older version is refused. Data a newer version wrote may not read in an older one, as with any downgrade.
- **Progress.** The request's `step` (checking, downloading, verifying, unpacking, testing, installing, restarting) and, on failure, `detail` travel with `update.status`. Update everywhere's rows and the Devices dialog show them, and a failed computer shows its reason under its name. A computer from before ignores both.
- **Command line.** `mousse-cli update status | check | install [version] | rollback`. `install` asks the running service, so it takes the same path as a request from another computer, and asks before restarting while turns run (`--yes` skips the question). With no service running it installs, and the service starts on the new version next time. On Windows the command ends once the switch is handed off, so it does not hold the files being replaced; `update status` shows how it ended. The journal (`<root>/.mousse-update.json`) keeps the version kept for Roll back, a switch not yet confirmed, and how the last switch ended.

Per platform:

| | Release file | Checked by | Switched by | Started by |
|---|---|---|---|---|
| Linux, x64 | `Mousse-<v>.AppImage` (full) or `mousse-cli-<v>-linux-x86_64.AppImage` (CLI), the package that runs | `--appimage-extract` (no FUSE), then `--version` must report `<v>` | rewriting the launcher in one rename | the systemd user unit, whatever its name, or the same command |
| Linux, arm64 | `Mousse-<v>-arm64.AppImage` or `mousse-cli-<v>-linux-arm64.AppImage` | same | same | same |
| macOS | `Mousse-<v>-arm64-mac.zip` | `ditto`, then `codesign --verify --deep --strict` against the running bundle's designated requirement (the same signer), the same Team ID, Gatekeeper (`spctl`) whenever it accepts the running bundle, and `--version` | a checked clone of the kept bundle exchanged with `Mousse.app` in one call (`renameatx_np` with `RENAME_SWAP`); the old bundle stays beside it until the new version is ready, and is exchanged back in one call otherwise | the login agent (`launchctl kickstart`), whose program path stays |
| Windows, portable | `mousse-cli-<v>-win-<x64\|arm64>.exe` | its SHA-256, and its `ProductVersion` (the portable launcher prints nothing) | replacing the portable file in one rename with the checked kept copy, once the service and the commands that asked let go of it | the `MousseMMS` scheduled task when it is this install's, or the same command |
| Windows, installed | `Mousse.Setup.<v>.exe` (`-arm64` on arm64) | its SHA-256, again right before it runs | its setup program run silently for this user into exactly the installed folder (`--updated /S /currentuser /D=<folder>`, `/D=` unquoted and last), from a recovering PowerShell handoff outside the folder | the scheduled task when it is this install's, or `Mousse.exe --cli` with the same arguments |

- **Linux layout.** Every version unpacked under one root (`<root>/<version>/squashfs-root/mousse`, or `mousse-cli`), and a launcher script, the stable path the unit and the shell start, that `exec`s one of them. Add over SSH installs this layout with the CLI package (`~/.local/share/mousse/cli`, `~/.local/bin/mousse-cli`). `service install` run from such an install writes the launcher into the unit, and an update points an older unit that names one version at the launcher. Paths with spaces are quoted for the shell in the launcher and for systemd in the unit. Anything else says why it can't; `mousse-cli update status` names the reason.
- **macOS.** `Mousse.app` must be signed (an ad hoc signature can't be checked against) and sit in a folder this user can write; the kept versions go in `.mousse-versions` beside it. A Mac where the one-call exchange can't be loaded does not update itself rather than swap in two steps. A bundle elsewhere (owned by another user) says to move it to `~/Applications` and run `mousse-cli service install` there.
- **Windows, portable.** Versions are kept in `.mousse-versions` beside the file; the handoff runs from the kept copy of the version it replaces, never from the file it swaps. A portable launch unpacks itself first, about 30 s each time.
- **Windows, installed.** The setup program has no atomic switch: it removes the installed files, then writes the new ones. So the handoff keeps the setup programs of both versions in `%LOCALAPPDATA%\Mousse\updates`, records where it is (`handoff-state.json`) and arms itself to run again at this user's next sign-in (HKCU RunOnce `!MousseUpdateRecovery-1`) before it touches the folder. It stops this home's service with the installed CLI, or, with no CLI left, ends only that service's own process (the pid its owner file `mms.owner.json` names, checked to run from the folder) and what it started. Anything else running from the folder (the desktop app, a service of another home) is never ended: the update is refused with the reason and the previous version starts again. It accepts the new install only when the folder's `Mousse.exe` and `mousse-cli.exe` both carry the version (`FileVersion`) and `mousse-cli.exe --version` runs and says so, and otherwise runs the previous setup program the same way. Interrupted (a restart in the gap), it runs again on its own, but only in this user's session: the RunOnce entry runs at this user's next interactive sign-in, so a computer nobody signs in to stays as it was until someone does. It finishes a confirmed new version, else puts the previous one back. Windows deletes a `!` entry once its command ended, so a put-back that fails arms the next attempt under its own name (`-2`, up to `-5`), and both setup programs stay. Its result goes to `handoff-result.json`, which whoever comes first settles: the service, or, when none runs, the next `mousse-cli update` command (status, install, rollback). Either does it under the install lock, only for the switch the journal holds, and only once the folder's `Mousse.exe` is checked to carry the version the result names. An app installed for all users (Program Files) needs an administrator, so it says so instead.
- **Proof.** Linux is proven end to end in Ubuntu 22.04 (see the PR). The macOS and Windows paths are proven by tests and by the native test scripts in the PR; a test feed for development: `MOUSSE_UPDATE_RELEASES_URL=http://127.0.0.1:<port>` serves `/releases` (the GitHub API list) and `/download/v<version>/<file>`.

**Moving an existing headless Linux install into this layout, once.** For example a full x64 AppImage unpacked by hand and run by a systemd user unit. Use the first release that has both this updater and the networking helper that runs on Ubuntu 22.04's glibc (#2465); an older one updates but can't be reached over the networking afterwards. The block keeps the package the computer runs (full), the unit's name, its arguments and its `MOUSSE_HOME` exactly as they are: only the program at the start of `ExecStart=` changes. It works for any home path, spaces included. It stops at the first failure, before anything changes if the checksum does not match.

```sh
(
set -eu
V=0.1.5-nightly.YYYYMMDD.N   # the first release with the self-updater and #2465
UNIT=mousse-mms              # the name of your unit, if you named it otherwise
BASE=https://github.com/mousse-agent/mousse/releases/download
F="Mousse-$V.AppImage"       # on arm64: Mousse-$V-arm64.AppImage
D="$HOME/.local/share/mousse/app/$V"
L="$HOME/.local/bin/mousse-cli"
case "$L" in *'$'*|*'%'*) echo "This block does not handle a home path with \$ or %." >&2; exit 1;; esac
mkdir -p "$D" "$HOME/.local/bin"
cd "$D"
curl -fL -o "$F" "$BASE/v$V/$F"
curl -fL -o "SHA256SUMS-$V.txt" "$BASE/v$V/SHA256SUMS-$V.txt"
awk -v f="$F" '$2 == f' "SHA256SUMS-$V.txt" > "$F.sha256"
test "$(wc -l < "$F.sha256")" -eq 1
sha256sum -c "$F.sha256"
chmod +x "$F"
"./$F" --appimage-extract >/dev/null
rm "$F" "$F.sha256" "SHA256SUMS-$V.txt"
DQ=$(printf '%s' "$D" | sed 's/["\\`]/\\&/g')
cat > "$L.new" <<EOF
#!/bin/sh
# mousse-managed manual
export ELECTRON_DISABLE_SANDBOX=1
if [ -z "\${DISPLAY:-}" ] && [ -z "\${WAYLAND_DISPLAY:-}" ]; then
  set -- "\$@" --ozone-platform=headless --disable-gpu --password-store=gnome-libsecret
fi
exec "$DQ/squashfs-root/mousse" --cli "\$@"
EOF
chmod 755 "$L.new"
"$L.new" --version
mv -f "$L.new" "$L"
U=$(systemctl --user show -p FragmentPath --value "$UNIT")
test -f "$U"
cp "$U" "$U.before-self-update"
Q="\"$(printf '%s' "$L" | sed 's/["\\]/\\&/g')\"" awk '
  !done && /^ExecStart=/ {
    v = substr($0, 11); p = ""
    while (v ~ /^[-@:+!|]/) { p = p substr(v, 1, 1); v = substr(v, 2) }
    q = substr(v, 1, 1)
    if (q == "\"" || q == "\047") {
      i = 2
      while (i <= length(v)) { c = substr(v, i, 1); if (c == "\\") { i += 2; continue }; if (c == q) break; i++ }
      rest = substr(v, i + 1)
    } else { i = index(v, " "); rest = i ? substr(v, i) : "" }
    if (rest == " --cli" || substr(rest, 1, 7) == " --cli ") rest = substr(rest, 7)
    print "ExecStart=" p ENVIRON["Q"] rest; done = 1; next
  }
  { print }' "$U.before-self-update" > "$U.new"
mv -f "$U.new" "$U"
grep '^ExecStart=' "$U"
systemctl --user daemon-reload
systemctl --user restart "$UNIT"
)
```

Then check it from the service's own home: `MOUSSE_HOME="$(tr '\0' '\n' < /proc/$(systemctl --user show -p MainPID --value mousse-mms)/environ | sed -n 's/^MOUSSE_HOME=//p')" ~/.local/bin/mousse-cli update status` (with your unit's name, and adding `--home` instead if the unit passes one). It shows the service ready on `V` and "Installs its own updates". Remove the old unpacked folder once the service runs on `V`; `$U.before-self-update` is the unit as it was. The CLI package (`mousse-cli-$V-linux-x86_64.AppImage`, launcher ending in `exec "$DQ/squashfs-root/mousse-cli" "\$@"`) works the same way, but only the full package's networking helper is checked by the release workflow.

## The changelog

`CHANGELOG.md` is what users read: Settings → General → About → Changelog lists every version newest first, and the first launch after an update shows "What's new": up to 8 highlights (the first lines) of every version since the one last used on this computer, with "See all changes" opening the full list in Settings. Both work offline: the build bundles the list into the app (`scripts/changelog.mjs`, called from `electron.vite.config.ts`).

- **Adding a line.** A pull request with a change people will notice adds one line under `## Unreleased`: plain words, one short line, no jargon, no em dashes. Nobody moves lines at release time.
- **Which version a line belongs to.** The build files each Unreleased line under the oldest release tag that contains the commit that added it (git blame), or under the version being built when no tag has it yet. A line under a `## <version> (<yyyy-mm-dd>)` heading stays there; use one to fix where an old line landed. Rewording or moving an Unreleased line counts as adding it again, so a line already released is first moved under its version heading, then reworded. A nightly's date is the day in its version; a stable release's is its tagged commit's day. Nightly builds list every nightly; stable builds list stable versions only, with the nightlies' lines folded into the stable version they led to. Before publishing a stable release, its notes can be curated by moving its lines under a `## X.Y.Z (date)` heading.
- **Release builds need the history.** `package.yml` checks out with `fetch-depth: 0` and sets `MOUSSE_CHANGELOG_STRICT=1`, so a checkout without history or tags fails the build instead of filing every line under the new version.
- **When "What's new" shows.** Only in a packaged build (a development build may share the installed app's user data; `MOUSSE_WHATS_NEW_IN_DEV=1` turns it on to check it), and only when this computer runs a newer version than the one whose changes it last showed (`whats-new.json` in Electron's user data folder, written atomically), and only when some version in between has lines. It never shows on a fresh install, on the same version, or after a downgrade. The first launch of the first version with this feature reads the version an in-app update replaced from `updates.json`. Closing it (Escape, the close button or a click outside) records the version; quitting without closing shows it again next launch.

## Contract versions, not component versions

The orchestrator and providers are internal modules. They ship together in one build and nothing outside the app depends on them, so they have no versions of their own: the app version identifies all of them. A separate version per module would move in lockstep with the app version and say nothing new.

What does need its own version is anything **another build can see**: older or newer daemons, peers on Mousse Net, and data saved by an earlier release. These are the contract versions, listed in [`src/mms/contractVersions.ts`](../src/mms/contractVersions.ts) and printed by `mousse-cli --version --json`:

| Contract | Covers |
|---|---|
| `daemonProtocol`, `daemonOwnerLease` | Clients talking to the daemon, and the daemon's record in the home folder |
| `netProtocol`, `netEnvelope` | Mousse Net between installations |
| `runDatabase` | The Run Engine database schema |
| `mousseConf`, `installation`, `profile` | Saved configuration and profile layout |
| `workflowFormat`, `agentDefinition` | Saved workflows and agent definitions |
| `resourceLifecycle`, `execution` | Contracts between the daemon and its helper processes |

Rules:

- Bump a contract version only when an older or newer build could misread the change. Adding an optional field usually does not need a bump; renaming or removing one does.
- `tests/contractVersions.test.ts` lists every value, so a bump fails that test until the list is updated in the same PR. Say what changed in the PR description.
- A release that bumps a contract version is a minor release, and its notes say what stops working across versions.
- A new provider API that outside code implements, such as a plugin API, gets its own contract version when it exists.
