# One live tab across devices

A bot opens a tab on the host PC. A phone must see it before anyone opens the desktop window. A laptop can edit a different tab at the same time. Opening the host sidebar must reveal the original page, including unsaved edits.

## Ownership

- Electron main owns a single WebContentsView per live tab. The tab has one ID until close. The desktop panel mounts the native view directly; a renderer reload or window close returns it to the hidden host. The collapsed sidebar's PiP is a preview: it shows small pictures of the hidden page, so the page keeps its own size there and shows whole. Only closing the tab ends it for all viewers.
- A page nobody needed for 10 minutes is unloaded to free its memory (`NativeTabs.unloadIdle`): its process ends, and the tab stays in the strip with its ID, address, title, icon and history. It loads again when a person shows it, a device watches it or an agent looks at it, and when a run starts in the thread whose agent worked in it last (`AgentBrowser.runStarted`). Address, history, scroll position and cookies come back; what a page keeps only for its tab (`sessionStorage`) or in memory does not. A page stays loaded while it is on screen, held by an agent or from another device, waiting on an ask, playing sound, downloading, or still able to reach the page that opened it or one it opened (`window.opener`, as a sign-in does), and when loading it again could lose something: typed words, a chosen file, a page that objects to being left (`beforeunload`), or the answer to a submitted form, which would come back as another page.
- MMS derives the session owner from the authenticated profile and thread. Independent threads have separate persistent partitions. A bot and its own threads use that bot's partition. An independent thread created on the user's behalf gets its own. Session sharing alone grants no tab access.
- Each desktop owns its selection. Opening B for the agent leaves a person on A. The phone and collapsed sidebar PiP follow the agent target. Dismissing PiP lasts until the next sidebar open and close.
- A remote viewer requests one frame at a time while visible. Closing the viewer stops requests. Viewing alone never grants input. A tunnel can expose a localhost preview separately, but cannot transfer the running document.
- MMS owns control per tab. An idle tab may be claimed by a run. Human takeover cancels pending agent work and records the controlling connection. A newer human takes priority. Hand back resumes only a still-live run. On disconnect, release the connection and keep an interrupted run paused until explicit hand back. Navigation and control changes invalidate outstanding element references and queued input.
- A host restart may restore persistent sign-ins. Unsaved documents are lost on process exit. Reconnect reconciles the host's actual tab list. Never open a second browser because the first is unreachable.

## Desktop control

A free tab accepts local input immediately, and the first click or key takes it for this window (`browser.host.control`, `used`), so no agent takes the keyboard halfway through a word. When an agent or another viewer holds it, Electron places a transparent input shield above the native view. **Take over** in the panel or PiP transfers control to the current window page. The PiP takes no other input: a click on it opens the panel. **Hand back** lets an interrupted run continue after observing again. Reloading the window ends the takeover and leaves that run paused.

Main sends the current document version with the control epoch. If the service first notices a navigation during takeover, it checks that the desktop already showed that document and that the prior epoch still matches. A later navigation or change of holder requires a fresh request.

## Remote bot access

Use access allows a live `mousse.botview` stream of the tabs owned by the selected bot, and `bots.browser.tab` to show another of them. Full access also allows `hold`, `send`, `resume` and closing a tab. The host checks access again after each lookup of the tabs.

The viewer holds the tab of the last picture it has. Each input names the picture it was made on, and typed text the field it was meant for. A newer takeover cancels pending input on that tab. Never retry a click or text insertion automatically.

## Agent and viewer handoff

An authorized run uses `browser_open` to load an address and see the page, `browser_tabs` to select or close one of its thread’s tabs, `browser_observe` to see it and `browser_act` for a click, scroll, text or a key. The model uses pixels of the observed picture. The host checks the document version again before dispatching input. Read-only observations do not claim a tab.

An agent loads an address over a page only if it brought that page up itself, in the same run, and nobody used it. Anything else gets a tab of its own. The pages a run leaves close when a later run that browsed ends. `AgentBrowser.kept` decides both, from what main reports of the tab (`openedBy`, `pageCount`, `onScreen`) and what `TabControl` keeps of the page (`loadedByRun`, `touched`, `typed`). [bots.md](../bots.md) has the full rule under "Tabs of its own".

With the picture comes the page's visible text and, in brackets, what its fields hold: typed text, passwords, the chosen option, `[x]` or `[ ]` for a checkbox. A saved sign-in password never reaches the agent this way: in the page Mousse typed it in, everything typed reads as `[hidden]` until the page is loaded anew. In any tab on a site it was typed on, password fields read as `[hidden]` and the password itself is dotted out. Frames are not read.

On a phone or another computer, **Follow bot** selects the last tab the bot targeted among those this viewer can see. When there is no live target it falls back to an available tab. Selecting a specific tab or taking control pins that viewer to it. Hand-back lets a live run act again only after a new observation. The viewer waits for the next picture to load before accepting more input.

The laptop test in `tests/netEngine/checks/botRouter.test.ts` pairs two local services, supplies a test picture at the browser boundary and drops a click reply. It checks that reconnecting did not resend the click. The separate `tests/nativeTabs-electron.test.ts` runs a real page in Electron, exercises handoff with a simulated viewer and verifies the resulting form contents.

## Implementation and acceptance

1. Verify native tab lifetime, session isolation, hidden painting and independent input with real Electron. Check changing pixels before first show, after hidden navigation and after moving back from the panel on Wayland, macOS and Windows. Test two watched tabs. Check eventual delivery of the changed frame and reject input for an obsolete document.
2. Verify native sign-in, popup handling, persistence across restart and an authorized read with the spare Gmail account. Keep login data out of test artifacts. Begin with scoped Electron operations. Expose no raw debugger endpoint.
3. Connect the main host to MMS and the desktop panel. Test overlays, resizing and reload, including when a bot starts before the desktop UI. Close a tab with work pending and verify the agent receives the closure.
4. Connect the same host to remote clients. Test laptop input in A while the phone controls B, then competing input in B and hand back. Verify that a disconnected viewer cannot send stale events after reconnect.

Native local rendering is required wherever a person uses the page. The PiP's pictures are only a preview: do not ship a streamed desktop fallback or restore the previous worker, pilot routes or duplicate bot and thread controllers.

## Evidence from the Linux prototype

Electron 44.12.2 on Wayland captured the first frame on a never-shown window but stalled on subsequent captures, including with no navigation. Mounting the live view on a temporary hidden BaseWindow for each requested frame restored painting. The native panel never uses that capture path; the PiP's preview does, and holds the page awake meanwhile, or each picture would tell the page that it shows and hides again (`NativeTabs.preview`). An agent's own picture or input ends a preview's picture under way. On Linux, Chromium 152 keeps drawing the pictures of a page at the scale of the window the page was made in after it moves to a window of another scale, which misplaced an agent's clicks in the panel on a screen that is not at 1; the app turns the feature behind it off (`STALE_PAGE_SCALE_FEATURE` in `src/shared/chromiumSwitches.ts`). The two-tab fixture also passed on X11, where the first sample after an edit can still be the previous frame. Input must be tested against the frame actually displayed.

On Linux, the native-tabs Electron fixtures run on the headless Ozone platform whatever `DISPLAY` says; only the takeover test uses X11, on a private Xvfb display. Software-only Wayland timed out on the first hidden capture. The hardware-accelerated Wayland experiment passed.

A 400-frame Wayland run at 1024 × 768 produced no stale color samples. Capture took 34 ms at the median and 59 ms at the 95th percentile. This measures a local fixture with simple pages and excludes encoding and transport. In a separate JPEG test, the main process held about 290 MiB after a second idle and returned to 225 MiB after diagnostic garbage collection. Pacing alone did not remove that peak. Keep one capture in flight per tab and measure a real remote session before choosing a frame rate.

In an isolated Linux desktop, the MMS agent browser opened a second local page while the first held an unsaved draft. The panel stayed on the first page. Collapsing it showed the second page in PiP, and opening PiP selected that same live page. Takeover in PiP and repeated hand-back in the panel kept the same live page. (PiP mounted the live view then; it shows pictures of it now.) Closing the desktop to the tray and reopening it preserved the draft and host connection.

The Electron restart fixture verified a persistent test preference and isolation from a separate thread. The Gmail probe reached password entry but could not confirm inbox readiness. Real sign-in and restart remain open. No account data belongs in the fixture.

### Native tabs announce plain Chrome, except on `accounts.google.com`

Native tab sessions report Chrome's reduced User-Agent (`Mozilla/5.0 (...) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36`, with no `mousse/...` or `Electron/...` token) and Chromium's own low-entropy client hints (`Sec-CH-UA`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`) on trustworthy origins where Electron omits them on navigations (`src/main/browser/browserIdentity.ts`). Sites that block unknown product tokens or `Electron/` (such as WhatsApp Web and Microsoft Teams) then work normally.

Outgoing requests to `accounts.google.com` keep Electron's original default User-Agent without injected client hints, and `app.userAgentFallback` stays untouched. In an A/B on the built app with a real Google account (two fresh threads, fresh partitions, the same steps, typing the email on `accounts.google.com`), plain Chrome (`Chrome/152.0.0.0`) routed to `GlifWebSignIn` and was answered with `/v3/signin/rejected` ("This browser or app may not be secure"), while Electron's default routed to `WebLiteSignIn` and completed a full password sign-in whose session survived restarts. `tests/nativeBrowserUserAgent.test.ts` and `tests/fixtures/native-tabs/guards.ts` hold this.

### Typing into a frame of another site

Card fields (Stripe), Apple ID sign-in on icloud.com (an `idmsa.apple.com` frame) and other embedded logins put the field in a frame of another site, which runs in its own renderer process. On Electron 44, agent and phone typing there goes through Chrome's DevTools protocol (`Input.insertText`, and `Input.dispatchKeyEvent` for the nine keys), attached for that one input and let go after it. Only that case uses it; the main page and same-site frames keep `insertText` and `sendInputEvent`. Tried on a hidden and a shown tab:

- `webContents.insertText`: the page's renderer crashes.
- `sendInputEvent` `char` per character, and `keyDown`/`char`/`keyUp`: no crash, but nothing arrives. It delivers keys to the main page's widget only, so keys like Backspace don't arrive either.
- DevTools `Input.insertText` and `Input.dispatchKeyEvent` `char`: the text arrives whole, no crash.

A saved sign-in password typed there is checked in that frame: its origin as Electron knows the frame, and its focused password field. After typing, Electron must still report that frame as focused and the frame its checked field, or what got the password is emptied and the typing fails. Each such input attaches the protocol for itself and lets it go when it ends; it is bounded (1.5 s) and cancellable, and letting go ends whatever it still had to deliver. A saved password whose typing did not finish in time counts as failed. Letting go of the protocol does not take back typing that already reached the frame's process, so the check runs as a script in that frame: its main thread runs it after any input it already has (a fixture holds the insert in a slow `beforeinput` and checks this). The check then runs once more 300 ms later, emptying any field of that page that grew by the password's length (a page that applies typed text later, into that field or another). Typing that reaches the page later still, or lands in another frame after both checks, is not caught. A person's own developer tools (from the menu) do not clash with it. Focus moves between fields inside such a frame are read in that frame too, with a token of the frame's document, so text fenced on one field is refused when the frame moved the keyboard to another field or to a new document. A person's own keyboard is untouched: real X key presses (the XTest extension, on a private X display) typed into such a frame of a shown tab. That check is not in the fixtures, which never show a window. The `focus.ts` fixture covers agent typing, keys and the sign-in guard there.

### A thread's browser from other devices

Released phones and desktops before the native browser watch and use a thread's browser through the routed rows `browser.view.get`, `hold`, `tab` (version 1) and `send` (version 2), and a view stream that is a `mousse.rpc` stream of the thread's lane (`routed.browser.view.stream`) whose first message is a `browser.watch`. `LegacyThreadBrowsers` answers them over the native tabs, on the same layer as a bot's (`LegacyBrowsers` in `legacyBotBrowser.ts`, one `TabControl`): a device reaches only that thread's own tabs, watching is held to `browser.view.get`'s checks and holding and input to `browser.view.hold`'s, and refusals keep the codes those clients read (`hold_ended`, `held_elsewhere`, `stale_ref`). `browser.view.resume` (an agent's ask) and `browser.view.files` (a page's file picker) have no native counterpart and stay unlisted, so those clients hide them.

A desktop here shows the browser of a thread of another computer as a bot's remote browser is shown (`RemoteThreadBrowser`), through `threads.remote.browserView` and `threads.remote.browserControl`. Underneath it speaks that same wire as a client (`remoteThreadBrowser.ts`), so it works with a native-browser computer and with one before it. Each call goes once (`noRetry`), and each input carries its own number.
