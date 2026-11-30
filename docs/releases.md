# Releases and versions

How Mousse is versioned, how nightly and stable builds are made, and what gets a version of its own.

## Channels

| Channel | Made by | When | Published as |
|---|---|---|---|
| CI build | `ci.yml` | Every PR and every push to `master` | Nothing; it only checks that the app builds |
| Nightly | `nightly.yml` | Once a day at 21:30 UTC (03:00 IST), only when `master` has new commits | A GitHub prerelease, never marked latest |
| Stable | `release.yml` | When someone pushes a `vX.Y.Z` tag | A draft GitHub release, published by hand |

Both nightly and stable builds publish only when everything passes: typecheck, lint, build, the Windows-relevant tests, the full suite (`npm test`) on Linux, packaging on Windows, Linux and macOS, each packaged CLI reporting the right version, and a secret scan of the packaged app (on the Linux packages, which hold the same app code as Windows). In these builds a failed test gets two more tries, because a few timing-sensitive process tests occasionally fail on shared runners; a test that fails every try still blocks. When anything fails, nothing is published and the last good build stays up. GitHub emails the person who last changed the workflow about the failed run.

The nightly compares `master` with the commit of the newest nightly release. With no new commits it stops after that check. A failed nightly leaves no release, so the next night tries again. Run it by hand from the Actions tab (Nightly → Run workflow); tick **force** to build even without new commits.

The newest 10 nightlies are kept; older ones and their tags are deleted.

Every desktop build exists for x64 and arm64: Windows (`Mousse.Setup.<version>.exe` and `Mousse.Setup.<version>-arm64.exe`), Linux (`Mousse-<version>.AppImage` and `Mousse-<version>-arm64.AppImage`) and macOS. Each packages on a runner of its own architecture, and carries the network helper built for it (see [the engine's desktop builds](net/engine-desktop-builds.md)).

macOS gets two disk images: `arm64` for Apple silicon and `x64` for Intel Macs. When the signing and notarization secrets (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) are configured, builds are signed with Developer ID, Hardened Runtime and Apple notarization (stapled to both `Mousse.app` and the `.dmg`). Each build also has `Mousse-<version>-<arch>-mac.zip`, the file in-app updates download. Without a Developer ID certificate they fall back to ad-hoc signing without notarization and do not update themselves, and macOS blocks the first launch: open Mousse once, then choose **Open Anyway** in System Settings → Privacy & Security. Its `mousse-cli` is inside the app at `Mousse.app/Contents/Resources/mousse-cli`.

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
3. When the workflow finishes, open the draft release. It has the installers (`Mousse.Setup.<version>.exe`, `Mousse-<version>.AppImage`, `Mousse-<version>-arm64.dmg`, `Mousse-<version>-x64.dmg`), the CLIs, `SHA256SUMS-<version>.txt` and notes generated from the PR titles since the previous stable tag. Add the highlights, download the assets once and check them against the checksums (see [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md)), then publish.
4. Open a PR that bumps `package.json` to the next patch version: `npm version 0.1.3 --no-git-tag-version`.

Nightlies stop with an error while `master` still holds a version that is already tagged, so step 4 cannot be forgotten for long.

Installed builds see the new stable release only once its draft is published.

## In-app updates

Installed Mousse updates itself from these GitHub releases (`src/main/updates/`, built on `electron-updater`).

- **Channel.** The channel follows the installed build: a nightly build follows nightlies and a stable build follows stable releases. Settings has no channel picker. A stable build always follows stable releases and never offers a nightly, even when a nightly build saved the nightly channel in the same user data folder. On a nightly build, a channel saved by an earlier version is still read from `updates.json` in Electron's user data folder. Moving from a nightly to stable never installs an older build: it waits for a stable release newer than the running one, because an older build may not read data a newer one saved.
- **Checks.** The first check runs 15 s after the app starts, then every 30 minutes, and again when a window gains focus at least 10 minutes after the last check. Failed checks back off up to 2 hours without showing anything; a check started from Settings shows its error. Each check reads GitHub's release feed and one small manifest, with no GitHub API calls and no rate limit.
- **Download.** Nothing downloads until the user clicks Download in the update popover (the rail button that appears under Settings). After the first update, Windows and macOS download only the changed blocks listed in the `.blockmap` of the installer or zip. Downloads are checked against the manifest's SHA-512.
- **Install.** The user confirms in "vX is ready": one line when nothing else is affected, otherwise a row each for this computer, the turns running in every profile (counted by the service, `updates.remote.turns`) and each computer using this one, which reconnects after. Running agent turns are stopped and marked interrupted (the Run Engine does not resume them on its own; each is continued from its thread). Mousse disconnects, stops the background service, runs the installer silently and opens the new version, which starts a new service. On macOS, Mousse quits once macOS has unpacked the new app and checked that the same team signed it (up to 10 minutes); an update macOS refuses (another signer, Mousse running from the disk image) fails the install with macOS's reason. The update is handed to macOS only then, never at download, because macOS would otherwise install it on any quit. If the service does not stop within 30 s, or the installer cannot be started at all, the service comes back, the download stays, and the popover offers to try again. If Mousse has already started quitting, or the installer ran but the version did not change, the next launch says the update did not install and offers it again. The installer opens the new version with a normal environment, so settings passed only through environment variables, such as `MOUSSE_HOME`, apply again only when Mousse is next started that way.
- **Linux AppImage and launchers.** The new AppImage replaces a file named without a version in place; otherwise it goes beside the old one under its release name, and the old file is removed only after the new one is in place. The new version starts once the old one has exited, with the same command-line arguments. On every start and every install, Mousse points the user's launchers (`.desktop` files in `$XDG_DATA_HOME/applications`, usually `~/.local/share/applications`) that name this AppImage, the file an update replaced, or a Mousse AppImage that no longer exists beside it at the current file, keeping their arguments. It sets their icon to `mousse`, or `mousse-nightly` on nightlies, installs the build's icon at every standard size (16 to 512 pixels) in the user's `hicolor` theme, removes other copies of that icon name there (other sizes, `scalable`), and asks GNOME and KDE to reload their menu and icon caches (KDE through the `org.kde.KIconLoader.iconChanged` signal). When there is no Mousse launcher, it creates `mousse.desktop`.
- **From another computer.** Settings → Devices shows **Update** under a computer that is behind this one when its app is open and takes update requests (`net.info` says `update.requests`). Only a computer with Full control there can ask: its `update.*` calls are refused at any other access level, also over the new networking. The other computer downloads exactly this computer's version from its own feed, and the confirmation here shows how many turns run there. Install starts a 10-second countdown on its screen, "Updating from <computer> in 10 s", with Cancel. If more turns run when the countdown ends than were confirmed, it waits for them. Right before installing, it checks the asking computer's access again. Every Mousse home sharing the install stops too, and one install folder runs one update at a time. A computer this one set up over SSH is still updated over SSH. The limits are `MOUSSE_NET_UPDATE_*` (`src/shared/remoteUpdates.ts`).
- **Update everywhere.** When another computer is behind the version this computer updates to (the one offered here, or its own when it is up to date), the update list shows this computer and each paired computer with its version change and how it updates (from here, over SSH, or downloads then restarts) or why it can't (Mousse isn't open there, paired one way, too old to update from here, its own reason, offline), with one **Update everywhere…** at the bottom; this computer keeps its own download or restart on its row. The pill always opens this list. A computer counts when it runs an older version than that target on the same channel: a computer between this one's version and the offered one counts too. Another channel is left alone. A computer whose app is closed or can't update itself is listed to update by hand, and one that is offline is listed as offline. The confirmation, "Update N computers to X?", starts every computer downloading the exact version at once, this one included. Install waits until all are ready or the prepare deadline passes, then installs the ready ones; machines this computer set up over SSH are installed from here; this computer restarts last, and only when it needs the version. The background service keeps the rollout in the profile's database (`src/mms/updates/rollout.ts`), resumes it after this computer's restart when a window reads it, and asks each computer its version itself. No answer by the reconnect deadline reads "Couldn't verify", corrected when that computer later reports the version. A computer that was offline, failed or was cancelled is updated again only by its row's retry, which asks its version and access first. Unfinished rows (`Couldn't verify`, `Update by hand`, `Offline`, `Failed`) flip to `Updated` when that computer reports the target version; once every computer is updated, the results linger briefly and clear on their own, and stale results for an older version or past the done TTL are dropped automatically. The deadlines are `MOUSSE_NET_UPDATE_ROLLOUT_PREPARE_MS` (20 min), `MOUSSE_NET_UPDATE_ROLLOUT_RECONNECT_MS` (10 min), `MOUSSE_NET_UPDATE_ROLLOUT_RECHECK_MS` (1 min) and `MOUSSE_NET_UPDATE_ROLLOUT_DONE_TTL_MS` (24 h). An app that starts from the install folder clears an install lock whose process is gone, so a retry does not wait out the lock.
- **macOS.** Only a build signed with the Developer ID (as official releases are) updates itself, because macOS installs an update only when the same team signed it. Ad-hoc builds, such as forks or a release built without the signing secrets, say "Updates on macOS need a signed build." A Mac on a build from before in-app updates came to macOS installs one newer disk image by hand once.
- **Not covered.** Ad-hoc signed macOS builds, Linux builds not started from their AppImage (a headless Linux install updates itself instead, see "Updating Mousse without its desktop app" below), development builds, and the portable `mousse-cli-<version>-win-x64.exe` download. `MOUSSE_DISABLE_UPDATES=1` turns updates off.

Release files the updater reads, attached by `package.yml` and checked there:

| Release | Windows | Linux | macOS |
|---|---|---|---|
| Stable | `latest.yml`, `Mousse.Setup.<version>.exe(.blockmap)` | `latest-linux.yml`, `Mousse-<version>.AppImage`; on arm64 `latest-linux-arm64.yml`, `Mousse-<version>-arm64.AppImage` | `latest-mac.yml`, `Mousse-<version>-arm64-mac.zip(.blockmap)` and `Mousse-<version>-x64-mac.zip(.blockmap)` |
| Nightly | `nightly.yml`, same installer files | `nightly-linux.yml`, same AppImage; on arm64 `nightly-linux-arm64.yml` | `nightly-mac.yml`, same zips |

Windows on arm64 has no feed of its own: its installer is attached, and the feed names the x64 one. macOS has one feed for both architectures: each Mac build writes its own, and the `mac-feed` job joins them (`scripts/mac-update-feed.mjs`); an Apple silicon Mac takes the zip whose name has `arm64`.

To try the updater from a checkout, serve a folder with a `latest.yml` (or `nightly.yml`) and its installer over HTTP and start `npm run dev` with `MOUSSE_UPDATE_FEED_URL=http://127.0.0.1:<port>/`. On Windows, checking and downloading work in a development build; on Linux, downloading needs a real AppImage. Do not install from a development build.

### Updating Mousse without its desktop app

A Linux computer that runs only the Mousse service (a server, WSL) installs updates itself (`src/mms/updates/selfInstall/`): from another computer's **Update**, from Update everywhere, and from `mousse-cli update`. It reports `update.self` to its other computers, so they offer it like a computer whose app is open. A desktop app that connects to the same service takes the requests over while it runs.

- **Layout.** It updates in place when it runs from a versioned install with a Mousse launcher: every version unpacked under one root (`<root>/<version>/squashfs-root/mousse-cli`, or `mousse` for the full package), and a launcher script, the stable path the service unit and the shell start, that `exec`s one of them. Add over SSH installs this layout (`~/.local/share/mousse/cli`, `~/.local/bin/mousse-cli`). Anything else says why it can't, and `mousse-cli update status` names the reason. `service install` run from such an install writes the launcher into the unit, and an update points an older unit that names one version's program at the launcher.
- **Download and checks.** Only the exact version asked for, only from the project's GitHub releases over HTTPS (redirects are held to HTTPS too), and only a file whose SHA-256 matches its one line in the same release's `SHA256SUMS-<version>.txt`. The file is the same package that runs (`mousse-cli-<version>-linux-<x86_64|arm64>.AppImage`, or `Mousse-<version>[-arm64].AppImage` for the full one). An update only goes forward, and a stable build takes stable releases only. It needs about 1.2 GB free.
- **Install.** The file is downloaded into a private staging folder under the root (same file system), unpacked with its own `--appimage-extract` (no FUSE needed), and started once with `--version`, which must report the version asked for; a build that cannot start here (a missing library) fails now, with its message, and nothing changes. The folder then moves beside the running version, and the launcher is rewritten in one rename. The profile, settings and credentials in `MOUSSE_HOME` are not touched.
- **Restart.** The service hands the restart to a process outside itself (`systemd-run --user` when the systemd user unit runs it, otherwise a detached process), which restarts the unit, or stops the service cleanly and starts it again through the launcher, then waits for the service to report ready on the new version. If it does not within `MOUSSE_NET_UPDATE_RESTART_MS` (3 min), the launcher goes back to the previous version, the service restarts on it, and the reason is kept. A switch the journal still holds after its handoff is long gone (the computer restarted mid-update) is settled when the service next starts.
- **Roll back.** The previous version stays unpacked until the next update; `mousse-cli update rollback` switches back to it and restarts the service the same way. Data a newer version wrote may not read in an older one, as with any downgrade.
- **Progress.** The request's `step` (checking, downloading, verifying, unpacking, testing, installing, restarting) and, on failure, `detail` travel with `update.status`; the asking computer's Update everywhere row shows the reason. A computer from before ignores both.
- **Command line.** `mousse-cli update status | check | install [version] | rollback`. `install` asks the running service, so it takes the same path as a request from another computer, and asks before restarting while turns run (`--yes` skips the question). With no service running it installs, and the service starts on the new version next time. The journal (`<root>/.mousse-update.json`) keeps the version kept for Roll back and how the last switch ended.
- **Not yet.** macOS and Windows without their desktop app, and a Linux service started from an AppImage file or a folder outside this layout. A test feed for development: `MOUSSE_UPDATE_RELEASES_URL=http://127.0.0.1:<port>` serves `/releases` (the GitHub API list) and `/download/v<version>/<file>`.

To move an existing headless Linux install into this layout once (for example a full x64 AppImage unpacked by hand), as the user that runs the service, with `V` the release to install. On Ubuntu 22.04 that release must also carry the fix for the networking helper's glibc (#2450), or the computer cannot be reached after the move.

```sh
V=0.1.5-nightly.YYYYMMDD.N
HOME_DIR=$(systemctl --user show mousse-mms -p Environment --value | tr ' ' '\n' | sed -n 's/^MOUSSE_HOME=//p')
echo "MOUSSE_HOME stays: ${HOME_DIR:-~/.mousse}"
F=mousse-cli-$V-linux-x86_64.AppImage
D=~/.local/share/mousse/cli/$V
mkdir -p "$D" ~/.local/bin && cd "$D"
curl -fLO "https://github.com/mousse-agent/mousse/releases/download/v$V/$F"
curl -fLO "https://github.com/mousse-agent/mousse/releases/download/v$V/SHA256SUMS-$V.txt"
grep "  $F\$" "SHA256SUMS-$V.txt" | sha256sum -c -
chmod +x "$F" && "./$F" --appimage-extract >/dev/null && rm "$F" "SHA256SUMS-$V.txt"
cat > ~/.local/bin/mousse-cli <<EOF
#!/bin/sh
# mousse-managed manual
export ELECTRON_DISABLE_SANDBOX=1
if [ -z "\${DISPLAY:-}" ] && [ -z "\${WAYLAND_DISPLAY:-}" ]; then
  set -- "\$@" --ozone-platform=headless --disable-gpu --password-store=gnome-libsecret
fi
exec "$D/squashfs-root/mousse-cli" "\$@"
EOF
chmod 755 ~/.local/bin/mousse-cli
~/.local/bin/mousse-cli --version
~/.local/bin/mousse-cli service install --headless ${HOME_DIR:+--home "$HOME_DIR"}
systemctl --user restart mousse-mms
~/.local/bin/mousse-cli update status ${HOME_DIR:+--home "$HOME_DIR"}
```

`service install` rewrites the unit to start the launcher with the same `MOUSSE_HOME`; `update status` shows the service ready on `V` and "Installs its own updates". For the full package instead, download `Mousse-$V.AppImage` and end the launcher with `exec "$D/squashfs-root/mousse" --cli "\$@"`. Remove the old unpacked folder once the service runs on `V`.

## Contract versions, not component versions

The orchestrator and providers are internal modules. They ship together in one build and nothing outside the app depends on them, so they have no versions of their own: the app version identifies all of them. A separate version per module would move in lockstep with the app version and say nothing new.

What does need its own version is anything **another build can see**: older or newer daemons, peers on Mousse Net, and data saved by an earlier release. These are the contract versions, listed in [`src/mms/contractVersions.ts`](../src/mms/contractVersions.ts) and printed by `mousse-cli --version --json`:

| Contract | Covers |
|---|---|
| `daemonProtocol`, `daemonOwnerLease` | Clients talking to the daemon, and the daemon's lease file |
| `netProtocol`, `netEnvelope` | Mousse Net between installations |
| `runDatabase` | The Run Engine database schema |
| `mousseConf`, `installation`, `profile` | Saved configuration and profile layout |
| `workflowFormat`, `agentDefinition` | Saved workflows and agent definitions |
| `resourceLifecycle`, `execution`, `browserWorker` | Contracts between the daemon and its helper processes |

Rules:

- Bump a contract version only when an older or newer build could misread the change. Adding an optional field usually does not need a bump; renaming or removing one does.
- `tests/contractVersions.test.ts` lists every value, so a bump fails that test until the list is updated in the same PR. Say what changed in the PR description.
- A release that bumps a contract version is a minor release, and its notes say what stops working across versions.
- A new provider API that outside code implements, such as a plugin API, gets its own contract version when it exists.
