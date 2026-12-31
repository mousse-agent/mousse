# Applet runtime decision

Each running applet is a `<webview>` in the window's own page, drawn where its card or panel is. The webview's page is Mousse's own and holds one sandboxed frame as big as itself, the applet ("Staying drawn" below). Its page runs in its own renderer process and its own session, which the main process owns and can stop. A plain sandboxed iframe in the main renderer would share the window's process, so a loop in an applet would freeze the window and nothing could stop it alone.

## Why a webview, not a native view

Applets used to be a native `WebContentsView` laid over the window at the card's position. A native view is not part of the page: it moves in a different compositor step from the page's own scrolling, and it draws above everything in the page. Following scroll events left it a frame behind the card, so scrolling flickered, and it covered the composer, menus, tooltips and the title bar (on macOS it drew over all of them). Keeping it in place took a cached picture of the applet shown while scrolling, a clip path, suspend and resume, and hand-off rules between the picture and the live view.

A webview's page is composited inside the window's page. The page's own scrolling, clipping, z-order and zoom place it, so none of that machinery exists any more: the applet moves with its card in the same frame, sits under the composer, menus and dialogs, and is clipped by the conversation like any other content.

## What a page may do

The renderer chooses nothing about an applet's page. `applets:mount` returns an address the main process minted for that mount, `mousse-applet://runtime/<uuid>`, and the card draws a webview with only that `src`. In `will-attach-webview` (`src/main/index.ts`) an `mousse-applet:` address is routed to `AppletRuntimeManager.attach`, which:

- refuses an address it did not mint, an address already claimed, and any webview that names its own `partition` or `preload`;
- removes every inherited preference except zoom and default fonts, then sets the applet's own: its slot partition (in memory, never persistent), `sandbox`, `contextIsolation`, no Node integration anywhere, `webSecurity`, no plugins or nested webviews, no popups, no dialogs, transparent, and background throttling.

`did-attach-webview` hands the guest to the manager, which marks it as an applet page and denies new windows, navigation, redirects and nested webviews, reports crashes and hangs, and ends it when its element goes. The Browser panel's webviews take a separate path that this does not change.

Each guest has no preload, Node integration, desktop bridge, persistent browser profile, network, popups, or granted device permissions. A session-local protocol serves only the current immutable source document. Its response includes `Content-Security-Policy: sandbox allow-scripts`, and the document adds a nonce-based resource policy. The response sandbox makes every frame the page makes a separate opaque origin; the probe verifies that access to one throws `SecurityError`.

Pictures from the web (`docs/plans/web-pictures.md`) reach a page without giving it a network. `applets:mount` hands the manager the picture addresses its source writes out and a way to read one through the service. The manager reads them all as the page starts, whatever the page does. The page's policy then allows `https:` images, its session lets through only an image request for a listed address, and the session's own `https:` handler answers that from the bytes already read. Nothing in the session ever reaches the web, and an applet that names no picture keeps a policy with no `https:` at all. The response also carries an empty `Connection-Allowlist`: it names no host the page may connect to, and listed pictures still load, since the session answers them itself.

The public `window.mousseApplet` API reports bounded, untrusted state, size, errors, and text for the conversation. Host ownership comes from authenticated GUI IPC and durable bundle lookup, never generated source. Console transport is restricted to the private bounded bootstrap sender. Browser dialogs and printing are disabled.

Text the page hands back (`requestConversationInput`) goes straight to the end of its chat's draft and is never sent by itself, so the manager passes it on only right after a press in that page, one text for each press. Whether the page was pressed is Chromium's answer (its transient user activation, which lasts about five seconds), read from an isolated world the page's scripts can't reach; the page's input events tell one press from the next. A page that calls it on load, on a timer or in a loop adds nothing. While the text an applet added last still stands in the draft unchanged, its next text takes that one's place (`appletActions.ts`).

## Stopping a page

Removing the webview ends its page. A visible applet that loses its heartbeat for five seconds is reported as stopped and its renderer is ended; guests out of sight, and guests in a hidden or minimized window, are exempt. A crashed or hung page is reported to its card as an error.

Three ephemeral partitions are reused per owning window across profile-manager recreation. At most three applets run per window. A card out of sight tells main (`applets:visible`), and a new mount may release the oldest of those; its card drops the webview and starts again from saved state when it comes back. When all three are on screen, the side panel takes the slot of a transcript card (the same applet's first, else the card that started first), and a new transcript card gets `busy` instead of an error: it stays in its loading state and tries again when a page of the window is unmounted or released, or a card leaves the screen (`src/main/applets/slots.ts`). Destroying a manager removes its document routes, guests, download and owner listeners, and owner-capturing request handlers. Stateless denial remains installed between managers. Old document URLs never become valid in a replacement manager.

## Staying drawn

One graphics thread draws for every page of the app, so a page that takes long to draw holds the whole window. Chromium hides a webview that leaves the screen, and a hidden page drops what it drew: an applet with detailed drawings was drawn again on every return, 100 to 400 ms each time. So the webview's page is never hidden (`backgroundThrottling: false`). That alone still redraws an applet taller than the window on the way up, because Chromium draws only the part of a webview's page near the screen; a frame that always lies fully inside the page is drawn whole and kept. That is why the applet is a frame in a page of ours.

- **The page around it** has no script and names nothing. It has no `Connection-Allowlist`, which would stop it loading the frame; the applet's own document has it. The applet has an opaque origin, so it reaches nothing of that page. A link to another page does nothing; a script that goes to one ends the applet, and its card says so. Both run in one process, so stopping the applet ends both.
- **Out of sight**, an applet that does nothing stays drawn and costs nothing. One that uses the processor (over 1% of a core for two seconds) is moved out of its page's sight, where Chromium stops its animation frames and slows its timers to one a second; it is drawn again when it returns. From then on it sleeps as soon as it leaves. The cards of a hidden or minimized window count as out of sight.
- **Heavy drawings** (an SVG with a filter or a clip path) get a layer of their own and appear one every second frame as the page starts, all within about a second.

The preview host draws an applet as the webview's own page (`direct`): it draws each once and never scrolls it.

## Scrolling and wheel

A card scrolled away keeps its webview and its page, with all its in-memory state. Chromium chains a wheel turn the page cannot use (nothing in it left to scroll that way) to the conversation, so the conversation scrolls under the pointer as it would over any other content. The conversation's own wheel listeners (following the end of a streaming turn) do not hear a chained turn, so the page reports each one it could not use (`wheel`, bounded and rate-limited) and the card replays it as a wheel event on the webview element, which bubbles to the conversation. The replay only informs listeners; it does not scroll anything.

A long thread (over 40 turns) mounts only the turns near the screen. A turn it unmounts takes its card and page with it, and the page starts again from saved state when the turn comes back, as a released page does. Keeping such a turn mounted would mean splitting the transcript's spacers around it; since three running pages at most can be kept anyway, every applet must already come back well from saved state, so that restore is the one path.

For a guest that was released and must start again, the owner/profile manager keeps a bounded ephemeral cache of DOM scroll positions (32 revisions, 64 targets each) and restores them after generated DOM setup on remount. It does not write these positions to disk.

## Evidence

`node scripts/check-applet-runtime.mjs` runs the production manager in a window that draws applets in webviews, without a development server, and checks:

- isolation: an unminted, partitioned or preloaded webview is refused, a second claim is refused; the page has its own process and in-memory session, `top === window`, no `require`, `process` or host bridge, no network, file or storage access, no popups, WebRTC throws `SecurityError` in a child frame, device permissions are denied, it cannot navigate away, and Escape returns focus to the window;
- stopping: removing the element ends the process; a looping page is stopped by the watchdog and the window stays responsive;
- 120 wheel steps over the conversation with every frame captured: the card's name strip and its page never separate and the page is never blank;
- layering: the composer, a menu, a tooltip, a dialog and the title bar draw over the page;
- scrolling into view or focusing inside the page does not scroll the conversation;
- an unpainted page shows the window behind it;
- a page scrolled 5,000 px away and back is the same page with the same state;
- at window zoom 1.25 the page zooms with it and stays interactive.

`node scripts/check-in-thread-applets.mjs` runs the production card, preload and IPC: the minted address with no renderer session, a click saved through IPC, the page under the composer and a menu, an inner scroller taking the wheel before the conversation does, the same page and unsaved state after scrolling away, and a live theme change.

`tests/applet-runtime-input-electron.test.ts` covers which wheel turns the page reports and which scroll the conversation, and when the text a page hands back is passed on; `tests/renderer/appletWebview.test.ts` covers when a card starts, parks, restarts and closes its page; `tests/applet-pictures-electron.test.ts` shows pictures from the web in a real page that then tries to send out what was typed into it, with Chromium's network log as the witness.

Measured against the native view on macOS with three running applets: the same guest memory (about 275 MB together), the whole app within 5 MB, no idle CPU, and the same 50 to 90 ms from mount to ready.

## Appearance inheritance

I pass a validated, finite set of resolved visual tokens into each guest. Theme/accent colors, solid surfaces, typography, spacing, radii, semantic colors, controls, focus treatment and reduced-motion preferences update through an immutable bootstrap function without rerunning generated JavaScript. Acrylic settings never cross this boundary, and backdrop filters are disabled. In the app the page itself is unpainted (the webview is transparent), so the chat or panel behind it shows through, its theme surface or the acrylic window; surface tokens stay solid, so whatever an applet paints is opaque. Standalone exports keep the opaque theme surface as the page background. Token values are read on one line, and a value the guest would refuse is left out rather than rejecting the whole appearance.

The same shared document generator supplies standalone HTML exports. Thin scrollbars are enforced in the first important CSS layer, including nested scrollers, and reveal on hover, focus or scroll activity. The root always keeps its scrollbar (transparent when idle), so a page that fits its content to its width cannot flip it on and off at the frame's height; source CSS that hides the root's overflow still wins. The curated offline catalogue contains 51 actual Mousse Hugeicons, listed by name in the applet guidance; an unknown name draws a dotted placeholder instead of stopping the script. Applets can create safe SVG elements with `mousseApplet.icon` or declarative `data-mousse-icon` markers. Generated canvas content can redraw on `mousse-appearance-change`.

`node scripts/check-applet-appearance.mjs` checks guest controls, icon geometry, scrollbar cascade/autohide, live appearance, acrylic exclusion, reduced motion, isolation and export parity. `node scripts/check-in-thread-applets.mjs` checks the production renderer/preload/IPC path and that a theme change keeps the same page and its state.

## Previewing before publishing

`preview_applet` lets an agent (a thread's, a subagent's, a bot's main turns and the threads a bot starts) render an applet it has not published yet and read back a short text report, so it can fix what is wrong before the owner sees it. It takes `publish_applet`'s arguments, checks them exactly as publishing does (`onPrepareApplet` beside `onPublishApplet` in `OrchestratorService`, the same refusals, nothing staged), and is held exactly where `publish_applet` is (`tests/run/__snapshots__/toolAuthorityParity.json`). It is optional and never a gate: where it cannot render it says so in one line and the agent publishes anyway.

The daemon has no window and the app may not be open, so the daemon starts the app's own binary in a third mode, `--applet-preview-host` (`src/main/index.ts`, before the CLI and the app), for each preview (`src/mms/applets/preview/AppletPreviewService.ts`): one at a time, a cold start of about 1.5 s, killed with its process tree after 25 s or when the turn stops; the next preview starts only once the last host has exited. In development the daemon runs the CLI's script, so it starts the app's script beside it (`out/main/index.js`). A page's JavaScript heap is capped at 512 MB (past it the page crashes and the report says so), and the host ends itself when all its processes together pass 1 GB. Its environment keeps only what Chromium needs (no credentials). The request and the result go through a private temporary folder the daemon makes and removes, which also holds the host's user data, because Electron's main process cannot read standard input on Windows. A folder a stopped daemon left behind is removed by a later preview. A daemon that runs on plain Node cannot start one and says so. On Linux the host always runs Chromium's headless platform, so it needs no display.

The host (`preview/host.ts`) runs the production `AppletRuntimeManager` in a window that is never shown and renders off screen, so it is the same document, sandbox, CSP, session rules and watchdog as in the app. The daemon reads the draft's pictures from the web first (up to 15 s, kept for when it is published) and hands the host their files; one that could not be read is a finding with why. For an agent that may not use `web_fetch` it reads none, since nobody has been shown the applet yet. `watchUnshown` keeps the five-second watchdog on although the window is not visible. It has its own manager, so it never takes one of a window's three slots. Each frame is a fresh page: `chat` (736 px inline, its height following the page as the card's does), `panel` (440 × 600, a stage the page scrolls in) and `narrow` (320 px inline). The theme is the profile's light or dark with its accent, as whole token sets so a page's script reads the colours its CSS draws; the exact values of other themes live only in a window's styles, so the report names them as approximated (the system theme renders dark and says so).

Once a page has reported no new height for 600 ms (at most 3.5 s), a collector runs in an isolated world (`APPLET_PREVIEW_COLLECTOR`, `src/shared/appletPreview.ts`): it sees the page's DOM and styles but none of its globals, visits at most 4,000 elements and writes at most 24 outline lines. `formatAppletPreview` turns what the host saw into the report: a line per frame, `!` findings (overflow, clipped, zero-size or off-screen elements, a default-size canvas shown stretched, unknown icons, inline handlers that never run, failed images, Chromium's refused loads, script errors, resize loops, height jitter, a page that never settles, a blank page, a page the watchdog stopped), each written once with the frames it appears in, then a trimmed outline with boxes and visible text. On seven real applets from this machine the default report was 113 to 262 tokens (o200k). A PNG of one frame comes only when the agent asks for it and its model reads images, in the frame's CSS pixels and over the theme's surface (in the app the chat shows behind the page). The report is bounded: 200 characters a line, 10 findings, 20 outline lines and 3,000 characters in all.

`tests/applet-preview-electron.test.ts` runs the preview service and the production host on real pages: a clean page, one with each kind of fault, a resize loop, a blocking loop the watchdog ends, and a screenshot. `tests/run/appToolApplets.test.ts` covers the tool: the same refusals as publishing, nothing staged, the prepared source sent, the screenshot only when asked.
