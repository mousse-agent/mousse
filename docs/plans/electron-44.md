# Electron 43 to 44

Status: Approved by the owner. PR 1 (the adapter, #3143) merged. PR 2 in progress.

## 1. Problem

- **Today.** Mousse runs Electron 43.2 (Chromium 150). Target: Electron 44.12.2 (Chromium 152, Node 24.23, ABI 149), to keep up with Chromium, and because Google refuses sign-in in the in-app browser on Windows while a comparable Electron 44 browser is accepted (the version is one of two differences left; the other shipped in #3139).
- **Flows that must keep working.** (a) Dictation pastes by putting the text on the clipboard, pressing Paste, then putting the person's own clipboard back. (b) Pasting a copied photo sends its own file or JPEG bytes, not a PNG the window made (#3109). (c) Copy, Copy link and copy picture. (d) The memory report copies its text when the link can't carry it. (e) The in-app browser, its CDP automation and sign-ins.
- **Rules.**
  1. A dictation paste puts back the person's clipboard when it was read whole. When it can't be (a private marker, or a format Mousse can't restore), the paste still happens and reports `restore-skipped`: today's behaviour, kept in this move (see 9, open question).
  2. A clipboard marked private on Windows is never read or written back.
  3. A copy the person makes before the restore's last check is never overwritten. The few milliseconds between that check and the write can't be closed with Electron's API and are named, not hidden.
  4. A pasted photo's original comes from one clipboard: the formats are read and then read again, list and bytes; if either changed, the paste falls back to the window's PNG.
  5. Every clipboard failure is caught where it happens and reported as today; no unhandled rejection, and IPC callers get the real error.
  6. No renderer, preload or page gets Electron's clipboard (checked: none does today).
  7. Windows x64 and arm64, macOS (Apple silicon, Intel) and Linux x64 and arm64 build, package and start, and their native modules load.
- **Fixed and free.** Fixed: the flows' behaviour, the windows' IPC shapes, the packaged platforms. Free: how the main process reaches the clipboard. Out of scope: Electron 45, the Linux selection clipboard, new clipboard features.

## 2. Where Electron 44 meets Mousse

**Clipboard** (W3C-style rewrite: `read()` returns `ClipboardItem[]` whose `getType()` reads the live clipboard on demand and rejects a type not listed; `write([ClipboardItem])` is atomic; `readText`, `writeText`, `has` are async, `clear()` stays sync; `availableFormats`, `readHTML`, `readRTF`, `readImage`, `readBookmark`, `readBuffer`, `writeImage`, `writeBuffer` removed; raw OS formats through `electron application/osclipboard;format="…"`; bookmarks through `electron application/bookmark` as `{ title, url }`; `text/uri-list` now means the native file list).

| Place | Today | Flow |
|---|---|---|
| `src/main/pill/textDelivery/clipboard.ts:12-48` | `has(raw)`, `availableFormats`, `readText`, `readBookmark`, `readHTML`, `readRTF`, `readImage` | dictation snapshot and "still our text" |
| `src/main/pill/textDelivery/index.ts:32-57` | `writeText`, `write(data)`, `clear` | dictation paste and restore |
| `src/main/clipboardOriginalImage.ts:25-27,61-65` | `readBuffer` for `FileNameW`, `public.file-url`, `text/uri-list`, `x-special/gnome-copied-files`, `JFIF`, `public.jpeg`, `image/jpeg` | photo original |
| `src/main/ipc/registerGuiIpc.ts:53,5277,5279` | `clipboard:writeImage` drops the returned promise; `clipboard:originalImage` passes Electron's `clipboard` straight in | copy picture, photo original |
| `src/main/contextMenu.ts:27,63-68,81` | `writeText`, `writeImage` in menu clicks, no catch | Copy, Copy link, copy picture |
| `src/main/diagnostics/memoryIpc.ts:253`, `memoryReport.ts:15-24` | sync `writeText` inside a sync `try` | memory report |
| `tests/fixtures/image-clipboard/main.ts`, `tests/fixtures/clipboard-original/main.ts` (and their `-electron` tests) | real-Electron fixtures using the removed helpers and `Electron.Data` | existing clipboard tests |

**What `read()` lists** (Electron 44 source): the standard types, plus every other OS format as `electron application/osclipboard;format="…"`, plus on macOS `electron application/findtext` whenever the separate Find pasteboard is non-empty. On Windows a plain `writeText` also shows `format="16"` (CF_LOCALE) and `format="7"` (CF_OEMTEXT); a bookmark also shows its raw URL formats. So a type list is not `availableFormats()`, and exact matches on it would fail every paste.

**Other Electron 44 changes:**

| Change | Mousse | Decision |
|---|---|---|
| `net.request` rejects frame destinations without navigate mode | Electron `net` is used only for `net.fetch` of fonts (`src/main/fonts/registerFontIpc.ts:19`), public URLs, no frames, no client certificates | unaffected; noted |
| `select-client-certificate` may pass no `webContents` | not handled anywhere | unaffected |
| Unity removed on Linux | `app.setBadgeCount` (`src/main/attentionBadge.ts:73`) | 44.12.2 keeps Linux badges through the launcher D-Bus entry; spike 5 confirms |
| macOS 12, Windows ia32, Linux armv7l dropped | none built; macOS 12 users can't run 44 | set the macOS minimum to 13 in packaging, so macOS 12 refuses the update instead of breaking; release note |
| ANGLE linked statically | the Linux GPU workarounds (`src/main/linuxRendering.ts:146-179`) | CI can't show it (no Wayland or GPU): hand check on a Linux desktop |
| Workers in subframes need `nodeIntegrationInSubFrames`; DevTools extension frame preloads | browser guests have no Node; no DevTools extensions | unaffected |

**Native modules.** `node-pty` is rebuilt from source only on Windows x64 and arm64 (`scripts/rebuild-native.mjs`), against Electron 44's headers; macOS and Linux use its N-API prebuilds. `koffi`, `node-datachannel`, `sharp` and the net reader (`scripts/build-net-native-reader.mjs`) are N-API, and the Rust helpers are separate programs. PR CI runs neither the rebuild nor packaging.

**Chromium 150 to 152** (in-app browser): Local Network Access tightened (the permission names allowed in `src/main/browser/browserGuestPreload.ts:42-49` must still be the ones Chromium asks); the client hints Mousse adds (`src/shared/browser/chromeIdentity.ts:46-70`) must equal what `navigator.userAgentData.brands` says on 152; the passkey preload; `<webview>` CDP (`src/main/browser/automation/session.ts:1442-1480`, `electronGuest.ts`). Their real-Electron tests run only in the full suite.

**At the root:** thirteen places talk to Electron's clipboard directly and synchronously, so an API change reaches four flows at once and can only be checked by hand.

## 3. Options and decision

- **A.** One PR, bump and port in place. Smallest diff, but port bugs and Chromium bugs land together and revert together.
- **B (chosen, both reviewers agree).** PR 1 on Electron 43: one module, `src/main/clipboard/systemClipboard.ts`, owns every main-process clipboard access behind an async interface (`writeText`, `readText`, `snapshot()`, `restore(snapshot)`, `isPrivate()`, `stillOurText(text)`, `readOriginalImage()`, `writePng(bytes)`, `clear()`), with an Electron 43 implementation; every caller awaits it and catches its failures. No behaviour change. PR 2: Electron 44.12.2 and the adapter's 44 implementation only.
- **C.** Stay on 43.

| Rubric | A | B | C |
|---|---|---|---|
| One owner of clipboard access | not met | met | not met |
| Rules kept by structure | partly | met | partly |
| Next features fit (selection clipboard, files from the clipboard) | partly | met | not met |
| Parts replaceable alone | not met | met | n/a |
| No lingering compat layer | met | met (PR 2 deletes the 43 implementation) | met |

## 4. The adapter's Electron 44 implementation

Updated after the spikes (section 5). Raw OS formats are written `os:X` here, for `electron application/osclipboard;format="X"`.

- **What can be kept.** One rule, `restorableTypes(types)`, used by the snapshot and "still our text": every `os:` type is ignored (they are the companions the OS and the copying app add, and Electron 43's `availableFormats()` never listed them), except that a Windows privacy marker (`os:ExcludeClipboardContentFromMonitorProcessing`, `os:CanIncludeInClipboardHistory`, `os:CanUploadToCloudClipboard`) refuses. The standard types kept are `text/plain`, `text/html`, `text/rtf`, `image/png` and `electron application/bookmark`; any other standard type (`text/uri-list`, an app's own type) refuses. A clipboard of `os:` types alone (a JPEG an app copied, Linux's GNOME file list) also refuses, since putting back nothing would clear it. Unit-tested against the type lists spike 4 recorded on each system.
- **Snapshot.** `read()`; refuse by the rule above. Read each kept type that is listed: text, HTML and RTF as strings, `image/png` as bytes (0 bytes refuses), `electron application/bookmark` as `{ title, url }` (an empty url, or one that differs from `text/plain`, refuses; Windows gives no title). Then `read()` again and read the kept types again: a different set of types (`os:` types included) or different values means the clipboard changed while reading: refuse. Electron has no count of copies, so reading twice is how a snapshot is tied to one copy. Any rejection refuses; nothing throws.
- **Still our text.** The kept types are exactly `text/plain`, there is no privacy marker, and `readText()` equals ours (CRLF folded on Windows), as today; then the list is read again and must not have changed, so the text and the list belong to one copy.
- **Restore.** `stillOurText` immediately before one atomic `write([new ClipboardItem(all kept types)])`, or `clear()` for an empty snapshot. The gap between them is the one rule 3 names.
- **Photo original.** `read()`; read only the listed formats, each caught on its own: `text/uri-list` (the file list on Windows and macOS, and on Linux when the copying app offers it), `os:x-special/gnome-copied-files`, and the JPEG bytes `os:JFIF`, `os:public.jpeg` and `os:image/jpeg` (plain `image/jpeg` is never listed). `FileNameW` and `public.file-url` are gone: Electron 44 never lists them, and folds them into `text/uri-list`. A file format naming more than one file returns no original before any single-file or JPEG fallback; then `read()` again and compare the list and the bytes (rule 4). Byte-for-byte equality is tested.
- **Copy picture and text.** The PNG check stays (`nativeImage`); `write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })])`; IPC handlers return the promise; menu clicks catch and log; the memory report awaits the copy inside its `try`.

The renderer-to-main gap (`src/renderer/components/ChatComposer.tsx:1264`, the window asks for the original after its paste event) stays as today; rule 4's second read narrows it, and a mismatch falls back to the PNG.

## 5. Spikes (CI runners, Electron 44.12.2, Chromium 152, before PR 2): results

Run on `windows-latest`, `macos-15` and `ubuntu-24.04` (xvfb). Real Explorer, Finder and image viewers were imitated (the shell's data object, `NSURL`/`NSPasteboardItem`, a GTK4 copy), not used.

1. **Raw formats:** `os:JFIF`, `os:public.jpeg`, `os:image/jpeg`, `os:x-special/gnome-copied-files` and the three privacy markers are listed and read byte for byte. `FileNameW` and `public.file-url` are never listed and can't be read.
2. **A copied file** is `text/uri-list` on Windows and macOS. On Linux it is `text/uri-list` only when the copying app offers it, otherwise `os:x-special/gnome-copied-files`.
3. (Answered by Electron's source: `getType()` reads live, so section 4 reads twice.)
4. **Type lists:** `read()` gives one item. Many `os:` companions are listed: on macOS `writeText` adds `os:NSStringPboardType`; on Linux `os:STRING`, `os:TEXT`, `os:UTF8_STRING` and `os:text/plain;charset=utf-8`; .NET apps add `os:DataObject` and `os:Ole Private Data`. Windows `format="16"`/`"7"` and macOS `electron application/findtext` never appeared. JPEG bytes come only as the `os:` formats; a JPEG-only macOS clipboard also lists `image/png` (made from TIFF). A bookmark is `electron application/bookmark` on Windows (title `""`) and macOS (with `text/plain`); Linux lists only `os:text/x-moz-url`, so there is no bookmark support there, as on 43. `getType` rejects an unlisted type and never returns an empty blob; a returned blob's type is lower-cased.
5. **Linux badge:** `app.setBadgeCount` works on 44.12.2. No change.
6. **Client hints** equal `navigator.userAgentData.brands` on 152, and the Local Network Access permission names match `browserGuestPreload.ts`. No change.

## 6. Tests

- **Unit (all platforms, every PR):** callers against a fake adapter (rules 1 to 5, including a copy made while settling and a changed list on the second read); the normaliser against the type lists spike 4 records; IPC handlers propagate a delayed rejection; menu clicks don't leave unhandled rejections; the memory report counts a failed async copy as not copied.
- **Real clipboard, in CI only:** the two existing fixtures move onto the adapter in PR 1; new round trips (text, HTML, RTF, PNG, bookmark, a private-marked clipboard, a copied JPEG file and its bytes) run on the Windows and macOS focused jobs and the Linux full suite (which runs under a virtual display in CI), each with a temporary profile, putting back the runner's clipboard. All real-clipboard tests run serially (`tests/test-lanes.json`), as they share one OS clipboard. `macOS focused checks` installs with `--ignore-scripts` today, so PR 1 adds the Electron download there.
- **Before PR 2 merges:** a `ci.yml` run with the full suite (all real-Electron browser, CDP, passkey and clipboard tests on Chromium 152), and a `package.yml` run building all six targets, with a smoke start of each package that loads its native modules and opens a terminal.
- **By hand, by the owner, on the Windows laptop and the Mac:** dictation paste (and the clipboard comes back), pasting a copied photo (original file), right-click Copy and Copy link, copy picture, Google sign-in in the in-app browser. On a Linux desktop: the app starts and draws on Wayland/Xwayland.

## 7. Rollback

PR 2 is one squash commit; reverting it returns to Electron 43 with the adapter's 43 implementation. A rollback keeps in-app browser sign-ins: in a one-time CI check before PR 2 merged (Windows, macOS, Linux under xvfb), a browser profile Electron 44 wrote opened in Electron 43 with its cookies, local storage and IndexedDB intact. Not covered: Linux with a desktop keyring, and real sites' own checks. A nightly from before PR 2 stays downloadable while it is among the ten newest.

## 8. Slices

1. **PR 1 (Electron 43): the adapter.** All call sites and both fixtures move to it; IPC and menu promises handled; `macOS focused checks` downloads Electron; real-clipboard tests serial. Behaviour unchanged.
2. **Spikes** 1, 2, 4, 5, 6 on CI runners.
3. **PR 2 (Electron 44.12.2):** version and lockfile, `scripts/net-qa/owned-process/run.mjs:30`, the macOS minimum, the adapter's 44 implementation with the spike-4 companion list, the full-suite and packaging runs above, and the hand-test list in the PR body.

**Not checked without hardware:** Linux GPU on Wayland/Xwayland; Google sign-in (the owner's laptop).

## 9. Open question for the owner

Rule 1 keeps today's behaviour: when the clipboard can't be read whole (private, or an app format Mousse can't restore), dictation still pastes and the clipboard is lost. The alternative is to not paste automatically then and show the text to copy by hand. This move keeps today's behaviour unless the owner asks otherwise.
