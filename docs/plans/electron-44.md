# Electron 43 to 44

Status: proposed, waiting for review and the owner's OK. Level 1 (a dependency move that a revert undoes).

## 1. Problem

- **Who cannot do what today.** Mousse runs Electron 43.2 (Chromium 150). The owner wants Electron 44.12.2 (Chromium 152, Node 24.23, native module ABI 149) so the desktop keeps up with Chromium, and because Google refuses sign-in in the in-app browser on Windows while a comparable Electron 44 browser is accepted (the version is one of two differences left; the other shipped in #3139).
- **Flows that must keep working.** (a) Dictation: the pill pastes the spoken text into the app in front by putting it on the clipboard, pressing Paste, then putting the person's own clipboard back. (b) Pasting a copied photo into a message sends the photo's own file or JPEG bytes, not a PNG the window made (#3109). (c) Right-click Copy and Copy link, and copying a picture (as PNG) from the app. (d) The memory report copies its text when the link can't carry it. (e) The in-app browser, its automation over CDP, and the browser sign-ins.
- **Rules that must hold.**
  1. A dictation paste never loses the person's clipboard: what was there before is back after the paste, or left untouched when it can't be read whole.
  2. A clipboard marked private on Windows (history or cloud-sync markers) is never read or written back.
  3. A copy the person makes while a paste settles is never overwritten by the restore.
  4. A pasted photo's original is read from one moment's clipboard, never mixed with a copy made meanwhile.
  5. Every clipboard failure is caught where it happens and reported as today; no unhandled rejection.
  6. No renderer, preload or page gets Electron's clipboard.
  7. Windows x64 and arm64, macOS (Apple silicon and Intel) and Linux x64 and arm64 builds still package and start.
- **Fixed and free.** Fixed: the behaviour of every flow above, the IPC shapes the windows use, the packaged platforms. Free: how the main process talks to the clipboard. Out of scope: Electron 45, new clipboard features, the Linux selection clipboard.

## 2. What changes in Electron 44 and where Mousse meets it

From Electron's breaking changes for 44:

| Change | Mousse | Effect |
|---|---|---|
| `clipboard` rearchitected to the W3C shape: `read()` returns `Promise<ClipboardItem[]>` with lazy `getType()`, `write([ClipboardItem])` is atomic and async, `readText`/`writeText`/`has`/`clear` are async; `availableFormats`, `readHTML`, `readRTF`, `readImage`, `readBookmark`, `readBuffer`, `writeImage`, `writeBuffer` removed; raw OS formats through `electron application/osclipboard;format="…"`; bookmarks through `electron application/bookmark`; `text/uri-list` now maps to the native file list (`CF_HDROP`, `NSFilenamesPboardType`) | yes, 13 call sites below | must port |
| `clipboard` removed from renderers | none (renderers use `navigator.clipboard`) | none |
| `select-client-certificate` may pass no `webContents` | not used | none |
| `net.request` rejects frame destinations without navigate mode | not used (Mousse's `net.request` is its own engine RPC) | none |
| macOS 12, Windows ia32, Linux armv7l, Unity dropped | none built; macOS 12 users lose support | release note |
| ANGLE statically linked | Linux GPU launch flags (`src/main/linuxRendering.ts`) | check the Linux GPU path in CI and the nightly |
| Pre-macOS 13 login item attributes | not used | none |

Clipboard call sites on master:

| File | Calls | Flow |
|---|---|---|
| `src/main/pill/textDelivery/clipboard.ts:12,17,20,26,28,33,34,36,44,46` | `has(rawFormat)`, `availableFormats`, `readText`, `readBookmark`, `readHTML`, `readRTF`, `readImage` | dictation snapshot and the "still our text" check |
| `src/main/pill/textDelivery/index.ts:34,56,57` | `writeText`, `write(data)`, `clear` | dictation paste and restore |
| `src/main/clipboardOriginalImage.ts:63` | `readBuffer(format)` for `FileNameW`, `public.file-url`, `text/uri-list`, `x-special/gnome-copied-files`, `JFIF`, `public.jpeg`, `image/jpeg` | photo original |
| `src/main/contextMenu.ts:27,68,81` | `writeText`, `writeImage` | Copy link, copy picture, Copy |
| `src/main/diagnostics/memoryIpc.ts:253` with `memoryReport.ts:19` | `writeText` inside a sync `try` | memory report |

Other: `package.json:127` (`^43.2.0`) and the lockfile; `scripts/net-qa/owned-process/run.mjs:30` asserts `43.2.0`. node-pty is the only native module: `scripts/rebuild-native.mjs` rebuilds it from source on macOS and Linux (ABI 149), and Windows uses its prebuild.

**What is wrong at the root.** Thirteen call sites talk to Electron's clipboard directly and synchronously, so a change in its API shape reaches three flows at once and can only be checked by hand.

## 3. Options

- **A. One PR: bump and port each call site in place.** Smallest diff. Every flow changes at once together with Chromium; a problem in the port or in Chromium can't be told apart, and a revert takes both back.
- **B. Two PRs, an adapter first (recommended).** PR 1, still on Electron 43: one module, `src/main/clipboard/systemClipboard.ts`, owns every main-process clipboard access behind an async interface (`readText`, `writeText`, `snapshot()` for dictation, `restore(snapshot)`, `hasRaw(format)`, `readRaw(formats)`, `writeImagePng(bytes)`, `clear`). Its Electron 43 implementation wraps today's sync calls; every caller moves to `await` it. No behaviour change, shippable alone, and the async flow is proven on 43. PR 2: bump to 44.12.2 and swap only the adapter's implementation to the new API, plus the version script and rebuild. A revert of PR 2 alone returns to 43 with the proven async callers.
- **C. Stay on 43.** Nothing to port; Chromium falls behind, and the Google difference stays.

Rubric marks (one owner per state; rules kept by structure; next features fit; parts replaceable; no compat layer without its removal):

| | A | B | C |
|---|---|---|---|
| One owner of clipboard access | not met (13 sites) | met (one module) | not met |
| Rules by structure | partly | met (snapshot and restore in one place) | partly |
| Next known features fit (Linux selection clipboard; reading copied files for the composer) | partly | met (adapter methods) | not met |
| Replaceable alone | not met | met | n/a |
| No lingering compat layer | met | met (the 43 implementation is deleted in PR 2) | met |

## 4. Port details (the adapter's Electron 44 implementation)

- **Dictation snapshot.** One `read()`; collect `types` from all items. Refuse (no restore, today's `restore-skipped`) when any type is outside `text/plain`, `text/html`, `text/rtf`, `image/png`, plus a bookmark's `text/uri-list` next to `electron application/bookmark`. Read every kept type with `getType()` in one `Promise.all` straight after `read()`. Windows privacy markers: `has('electron application/osclipboard;format="<marker>"')` for the three markers, checked before and after the reads as today.
- **Restore.** One `write([new ClipboardItem({...})])` with every kept type (atomic), or `clear()` for an empty snapshot. The "still our text" check before it uses `read()` types equal to `['text/plain']` and `readText()`.
- **Photo original.** Raw formats through `getType('electron application/osclipboard;format="<name>"')`. Because `text/uri-list` now maps to the native file list, it is read once as a plain type and gives `file://` URIs on every platform; `FileNameW` and `public.file-url` stay as raw-format fallbacks. All formats are read in one `Promise.all` after one `read()`.
- **Copy picture.** `write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })])`, after the PNG is still checked with `nativeImage` as today.
- **Copy text and links.** `writeText`, awaited, with its failure caught where it is today.

**Mixing risk (rule 4).** `getType()` is lazy. A copy made between `read()` and the `getType()` calls could mix. Mitigation: read all types at once right after `read()`, and in the dictation flow compare the text read before and after the restore (as now). Whether Electron 44 holds a snapshot per `read()` is a fact to check in the spike below.

## 5. Unknowns to run (spikes, before PR 2)

1. On Windows and macOS runners: do the raw formats (`FileNameW`, `JFIF`, `public.jpeg`, the privacy markers) come back through `electron application/osclipboard;format=…` exactly as `readBuffer` gave them?
2. Does `text/uri-list` return the copied file's `file://` URI on Windows (from `CF_HDROP`) and macOS?
3. Is a `read()` a snapshot, or does `getType()` read the live clipboard?
4. Does `read()` list types the same way `availableFormats()` did (for example `text/plain` and not `text/plain;charset=utf-8`)?

## 6. Test plan

- **Unit (every platform, CI):** the adapter's callers against a fake adapter: dictation keeps rules 1 to 3 (restore, private marker, copy made while settling), photo original picks file then JPEG then nothing, copy failures are caught, memory report counts a failed async copy as not copied.
- **Real clipboard (CI desktops only):** GitHub's Windows and macOS runners have a desktop session. New round-trip tests run there in the "Windows focused checks" and "macOS focused checks" jobs, in an isolated temporary profile, saving and putting back the runner's clipboard: text, HTML, RTF, PNG, a bookmark, a privacy-marked clipboard, a copied JPEG file, and JPEG bytes. Linux CI has no display and skips them. They run on 43 in PR 1 and on 44 in PR 2, with the same expectations.
- **Nightly:** the full suite, including the in-app browser and CDP automation tests on Chromium 152.
- **By hand, by the owner, on the Windows laptop and the Mac:** dictation paste (and that the earlier clipboard comes back), pasting a copied photo (original file, not a PNG), right-click Copy and Copy link, copy picture, and Google sign-in in the in-app browser.

## 7. Rollback

PR 2 is one squash commit: reverting it returns to Electron 43 with the adapter's 43 implementation restored (PR 2 deletes it; the revert brings it back). PR 1 stands on its own. A nightly from before PR 2 stays installable.

## 8. Slices

1. **PR 1 (Electron 43): the clipboard adapter.** All 13 call sites move to the async adapter; behaviour unchanged; unit tests; real-clipboard tests on the Windows and macOS CI jobs. Thin slice: dictation paste and restore through the adapter.
2. **Spikes** (section 5) on the CI runners with Electron 44, in a throwaway branch.
3. **PR 2 (Electron 44.12.2):** the version and lockfile, the native rebuild, `scripts/net-qa/owned-process/run.mjs`, the adapter's 44 implementation, the same real-clipboard tests passing on 44, and the hand-test list in the PR body.

**Not checked without hardware:** Linux clipboard round trips (no display in CI or on the build machine), and Google sign-in (only the owner's laptop can show it).
