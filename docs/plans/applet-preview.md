# Previewing an applet before publishing it

Decision record for `preview_applet` (design level 3). How it works now is in `src/main/applets/README.md`, "Previewing before publishing".

## Problem

An agent that makes an applet (a thread's agent or subagent, a bot's own turns, the threads and subagents a bot starts) publishes it blind. The owner is the first to see a clipped chart, a table that scrolls sideways, a page that resizes forever or a script error. The only applet host lives in the app's Electron main process, tied to a window, while every agent tool runs in the daemon, which has no window and keeps running when the app is closed.

Rules: render through the same document, sandbox, CSP, frame rules and watchdog as the app; publish and keep nothing; held exactly where `publish_applet` is; the page reaches nothing more than in the app; bounded in time and memory; never take one of a window's three applet slots; a small text report by default, a screenshot only on request; nothing started until the first preview.

## Options

| Option | Verdict |
|---|---|
| The open app renders it in a second hidden window | Rejected as the design: a bot with no window open, or a server, gets nothing. |
| The daemon renders in its own process (it is already windowless Electron) | Rejected: untrusted pages, their crashes and their memory would share the process that holds every run. |
| **A short-lived preview host: the app's own binary in a preview mode, started by the daemon per preview** | **Chosen.** Works with the app closed, on any computer the daemon runs on; a loop or crash stays in a process the daemon kills. |
| The browser tools' managed Chromium | Rejected: not the applet host, so a second copy of its rules, and it needs the managed browser installed. |

Two proposers from different model families wrote proposals alone (the third family was unavailable). Both chose the preview host and the same tool shape, so the shape was taken without a judging round. Grafted from one: the flag table, the outline rules and the failure lines that tell the agent to publish anyway. From the other: one preview at a time with a busy answer, a stripped environment, the daemon owning cleanup of a private folder, the same declaration as `publish_applet` so a read-only subagent lacks both, and no warm pool until start-up time proves it is needed.

Spike (Windows): a windowless-configured Electron process renders a real applet in the production manager both in a window shown off screen and in a never-shown off-screen window, about 0.3 s from mount to first height, 1.5 to 1.9 s per cold process.

## What was left out, and when to revisit

- **The app's exact theme.** Its token values exist only in a window's computed styles. The preview uses the profile's light or dark surfaces and its accent, and names other themes as approximated. Revisit if agents report colour or contrast problems the preview missed: the app could hand its resolved applet appearance to the daemon whenever it changes.
- **macOS and Linux.** The design depends on off-screen rendering there too (on Linux with Chromium's headless platform). Where it fails the tool answers in one line and the agent publishes anyway.
- **Error line numbers** would need the debugger attached to the page. **Scripted interaction** (click, then report) fits the host without moving a boundary.
- **A warm host** between previews: only if the 1.5 s cold start turns out to matter.
