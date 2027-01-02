# The pill, Quick chat, voice chat and meeting notes

Plan slug: `pill`. Tracking issue: #565. The slice checklist lives in that issue and is the one that gets ticked; the
table in section 9 is the plan as first written.

Status: Built. See [the pill guide](../pill.md) for the shipped behavior and [#565](https://github.com/mousse-agent/mousse/issues/565) for the slice checklist.

This plan covers five things that share one design:

1. **The pill**: a small floating window that stays above other apps, with one bot's face on it.
2. **Quick chat**: a short composer in the pill. The bot answers in a toast above it. Each Quick chat is a thread.
3. **Voice chat**: talking back and forth with an agent or a bot, in the pill and in the main window's composer.
4. **Dictation into other apps**: a global shortcut that turns speech into text in whatever app has focus.
5. **Meeting notes**: record a meeting, transcribe it, and have a built-in bot write the notes.

It also adds two **built-in bots** (Mousse and Meeting notes), because the pill always needs a bot.

## Mockup

[mockups/pill-ui/10-pill.html](mockups/pill-ui/10-pill.html) is the design: the clay bead, Quick chat with reply
toasts, voice, dictation, meeting notes and Settings › Pill, with a table that maps every pill part to the app
component it copies ([README](mockups/pill-ui/README.md)). Screenshots of each state are on #565.

The owner decided four things after the mockup was drawn. Where the mockup differs, this plan wins:

| Mockup | Decided |
|---|---|
| The bot is picked only in Settings › Pill. | A small arrow beside the face in the pill opens a list of bots. There is still one pill. |
| "Mousse" is built in, is not in the bots list and has no memory. | Mousse is a real bot in the bots list, made automatically. |
| The pill's bot writes meeting notes. | A built-in **Meeting notes** bot writes them, whichever bot the pill shows. |
| A Quick chat is listed under No project with no mark. | The thread carries a "Quick chat" label. |
| Dictation: hold or tap the shortcut. | Tap only in the first version. Hold needs a key-release event Electron's global shortcuts do not give (section 6.5). |

## 1. The problem

Speech in Mousse works only inside the main window's composer: dictation fills the box, read aloud speaks a reply.
To ask something quickly, talk hands-free, dictate into another app or take notes in a meeting, a person has to
switch to Mousse or use another tool. Inside Mousse, there is no way to hold a spoken conversation with a thread or a
bot at all.

### The flows

**Quick chat**

1. Press the shortcut or click the bead. The bead grows into a composer (360 px wide) and takes focus.
2. Type and press Enter. The bead shows the bot working. The reply streams into one toast above the pill.
3. Type again to go on: same thread. The toast shows the latest reply only.
4. The toast leaves after 8 s unless the pointer or focus is on it. Copy copies the reply. Open in Mousse shows the
   main window on that thread, where the whole conversation is.
5. Esc or a click on the face closes Quick chat (× on the toast closes only the toast). The conversation is over; the thread stays in the sidebar under No project, labelled
   "Quick chat". The next Quick chat is a new thread.
6. Failure paths: the agent asks a question or for an approval → the toast shows the choices and stays until
   answered. The run fails → an error toast with Open in Mousse. Quick chat is closed while a run is going → the run
   carries on, the bead shows "working", and its reply comes as a toast with Open in Mousse. Opened again while that
   thread still waits (a question, a reply on its way, a usage limit), the same Quick chat comes back; the next one
   after it settles is new. After a change of bot it does not come back: its toast, with Open in Mousse, stays until
   the next message, which starts a new thread with the new bot.
7. Nothing typed → no thread is made.

**Changing the bot**: click the arrow beside the face → pick a bot. If a Quick chat is open it ends; the next message
starts a new thread with the new bot.

**Voice chat in the main window**

1. The composer of a thread or a bot chat is empty and no turn is running. Where Send was, a Voice chat button shows.
   Typing a character brings Send back.
2. Click it. The footer becomes the voice bar: wave, Mute, End. The words appear in the box as they are heard.
3. Stop talking for 0.8 s. The words are sent as a normal message. The reply streams in the conversation as it always
   does, and is spoken sentence by sentence as it arrives.
4. Tap the wave while it is speaking → the voice stops and the run goes on. Talking over it does the same when
   interrupting by voice is turned on (off by default, section 4.4). End, Esc or opening another thread ends voice
   chat. The conversation looks like any typed one.
5. Failure paths: no speech model chosen → the existing model picker opens first. Microphone refused → the composer's
   microphone error. Nothing heard → nothing is sent.

**Voice chat in the pill**: the shortcut or the bead's voice button starts it. It is the same loop, and it talks in the
pill's bot's own chat, so the bot's chat in the main window shows the whole spoken conversation. The voice bar takes the composer's place (face, wave and the words heard, Mute, End, Send now) and
takes no focus. The model picker is in the main window, so with no speech model chosen the pill says which one is
missing in an error toast with Open Mousse instead of opening it; a refused or held microphone is said the same way.

**Dictation into another app**

1. Focus is in another app. Press the dictation shortcut. The pill shows the recorder (red dot, time, wave) and does
   not take focus.
2. Press the shortcut again (or Done). The pill shows "Transcribing…", then the text is put into the other app and a
   toast says "Typed" with Undo.
3. Failure paths: typing is not allowed (macOS Accessibility not granted, a Wayland session, an elevated window) →
   the text is on the clipboard and the toast says "Copied. Press Ctrl+V", with a button to the system setting where
   one exists. Nothing heard → "Nothing heard", nothing changes. Cancel → nothing is typed.

**Meeting notes**

1. Choose Meeting notes in the pill's More menu (or its shortcut). A start card shows what will be recorded
   (microphone, computer audio), where the speech is turned into text (this computer, or the provider's name) and one
   line: tell the others you are recording. Start begins it. Nothing records before Start.
2. The bead shows a red dot and the time. Pause and Stop are in the pill. The transcript is saved as it goes.
3. Stop. The pill shows progress while the rest is transcribed. Then a thread opens under No project, labelled
   "Meeting notes", with the transcript as a file and the Meeting notes bot's notes (summary, decisions, action
   items) as its reply. A toast says "Notes ready" with Open in Mousse.
4. Failure paths: computer audio cannot be captured on this system → the card says so before Start and records the
   microphone only. Mousse quits or crashes while recording → the transcript so far is kept and the pill offers "Make
   notes from what was recorded" the next time it opens.

### The rules

These are what the code must keep. Each slice lists inputs against the ones it touches.

1. **The GUI stays a client.** Threads, bots, settings and meeting records live in the daemon. The pill window holds
   nothing another window needs.
2. **One pill, one bot.** There is at most one pill window per running Mousse. It shows exactly one bot, which is a
   bot of this profile on this computer or of another of the owner's computers. If that bot is deleted, the pill shows
   Mousse.
3. **A Quick chat is an ordinary thread.** It is in No project, listed and searched like any thread, and can be
   continued from the main window. It is created by its first message, never before. Closing Quick chat never deletes
   or archives anything.
4. **A bot's own threads stay hidden and read-only.** `botOwned`, `withoutBotThreads` and `bot_thread_read_only` do
   not change. Nothing in this plan lists or sends to `bot:<id>…` threads.
5. **Making a built-in bot approves nothing.** It is made with no grant, sends no greeting and makes no model call.
   Its starter permissions are approved the way they are for any bot without a grant: by the owner's first message
   in its chat. It reaches only this computer.
6. **A spoken turn is a normal message.** It is sent through the same path as Send, stored and shown like a typed
   message, as it happens. Ending voice chat leaves nothing behind but the conversation.
7. **One microphone use at a time.** Voice chat, dictation and a meeting recording never run together, in any window.
   Starting a second one says which one is running.
8. **Recording is never silent and never starts itself.** While the microphone is open, the place it was started from
   shows it (red dot or wave). A meeting records only after Start on its card. While a meeting records, the pill
   cannot be hidden and "Show the pill" cannot be turned off: both say to stop the recording first.
9. **Dictated text is never lost.** If it cannot be typed into the other app, it is on the clipboard and the pill says
   so.
10. **The pill takes focus only for typing in it.** Dictation, toasts, status changes and hover never take focus from
    the app in front.
11. **At rest the pill costs nothing.** No animation loop, no timer under a second, no speech model in memory.
12. **Off means gone.** With "Show the pill" off there is no pill window, no global shortcut is registered and no
    microphone is open because of the pill. Turning it off ends a voice chat or a dictation in the pill; rule 8 covers
    a meeting.
13. **Speech stays on this computer unless a provider model is chosen**, as dictation and read aloud work today. A
    meeting's audio is not kept: only its transcript is. Sound that was waiting to be transcribed when Mousse
    stopped is deleted the next time it starts.
14. **Where the system forbids something, the pill says what works instead.** It never fails without a word.

### Fixed and free

- **Fixed:** the daemon/client split (`docs/ARCHITECTURE.md`); the bot rules in `docs/bots.md` not named in section
  6.2; the speech models, their downloads and Settings › Speech; the app's design tokens and components
  (`moostack/skills/mousse-ui/SKILL.md`). Old builds must still read a profile this build wrote: every new stored
  field is optional.
- **Free:** main's assumption that there is one window; where `registerGuiIpc` gets "the window" from.
- **Platforms:** Windows, macOS, Linux (X11, and Wayland sessions through Xwayland, which is how the GUI already runs:
  `src/main/linuxRendering.ts:5-15`).
- **Out of scope:** the pill on phones; joining meetings as a bot; telling speakers apart beyond "you" and "the
  others"; starting Mousse at login; hold-to-talk; keeping meeting audio;
  speech models run on another computer (PR #2165) for voice chat.

## 2. What exists

Read at `e067e95b9`; file and line references are from that commit.

**Windows and main**

- One `BrowserWindow`, made at `src/main/index.ts:293-339`. `createWindow` refuses a second (`:279-284`).
  `alwaysOnTop`, `skipTaskbar` and `focusable` are used nowhere.
- `registerGuiIpc(..., () => mainWindow)` (`index.ts:468-483`) calls `getWindow()` in 31 places: window controls,
  toasts (`registerGuiIpc.ts:669-700`), applets.
- The daemon side already handles several windows: main opens one daemon connection per window's `webContents`, binds
  it to a profile and subscribes to events (`src/main/mms/GuiMmsController.ts:863-924, 980-993`). `events.subscribe`
  takes only `afterSequence`, so every window gets every event of the profile.
- What a window does with an event is decided per window in `registerGuiIpc`'s `window-event` handler
  (`registerGuiIpc.ts:1259-1377`): notifications, thread toasts, focus intent and the warm-start cache. For profile
  events, the first connection to deliver an activity transition can consume it, and focus intent focuses each
  recipient. Installation-wide events already have a separate handler on the base connection.
- Selecting a thread is broadcast to every window of the profile (`thread:selected`, `registerGuiIpc.ts:2524`), and
  the main window follows it (`App.tsx:464`).
- On Linux, closing the last window quits the GUI (`index.ts:637-643`). The daemon keeps running. On macOS,
  `activate` shows `mainWindow` whenever any window exists (`index.ts:645-656`), and `mainWindow` is never cleared.
- The tray exists on Windows only (`src/main/serviceTray.ts:9-27`).
- No `globalShortcut`, no portal use, no native key hook. In-app shortcuts are `COMMANDS` in `src/shared/commands.ts`
  with overrides in `MousseSettings.shortcuts` (`src/shared/settings.ts:561`).
- A second launch reaches main through `second-instance` (`index.ts:216-227`), which already reads its arguments for
  pair links.
- Showing the main window on a thread exists: `app:openThread` (`registerGuiIpc.ts:717-724`).
- Settings pages are registered in `src/renderer/lib/settingsSearch.ts:7` and
  `src/renderer/components/SettingsPage.tsx:43-58`. Settings live in the daemon and reach every window through
  `settings:changed`.

**Speech**

- Dictation: `src/renderer/dictation/useDictation.ts`. The microphone opens with echo cancellation on
  (`microphone.ts:40-42`). Local models run in a Web Worker on the CPU (`localEngine.ts`); `LiveChunker` cuts the
  sound at pauses by loudness (`liveChunker.ts:19, 107-120`). The text arrives once, after Done.
  `startLiveTranscription` has an `onPartial` that nothing passes (`liveTranscription.ts:24, 66`;
  `useDictation.ts:167`).
- Read aloud: `src/renderer/readAloud/readAloudStore.ts`. One session at a time. Kokoro runs in the Rust
  `native/voice-engine` process, shared through per-window slots (`src/main/readAloud/NativeTtsSlots.ts`); the other
  local voices run in Workers. `speakWithLocalModel` needs the whole text before it starts
  (`readAloud/localEngine.ts:171-180`). The local engine also offers clip-by-clip synthesis for phone speech,
  with playback owned by its caller.
- Speech choices are in the renderer's `localStorage` per profile (`src/renderer/speech/speechPreferences.ts`), not
  in the daemon.
- Missing entirely: end-of-turn detection, speaking text that is still arriving, interrupting by voice, choosing an
  audio device, capturing the computer's audio, recordings longer than a message (the provider path caps at 2.2 MB,
  `src/shared/dictation.ts:421`).
- The main window and the pill (B1) both enable `SharedArrayBuffer` for multithreaded speech-to-text.

**Composers**

- Threads and bot chats share one composer: `ChatComposer.tsx`, with its buttons in `ComposerFooter.tsx:401`. The
  send slot is Stop when a run is going and the box is empty (`:450`), else Send, disabled when there is nothing to
  send (`:569-575`). That disabled Send is where the Voice chat button goes.
- A thread sends through `OrchestratorChat.sendMessage` (`:1146`, `handleSend` `:1578`); a bot chat through
  `submitBotChat` (`components/bots/runBotCommand.ts:28`). Replies stream through `liveTextStore` and
  `botLiveReplies`.

**Bots**

- A bot's record is a JSON definition (`src/shared/bots/personal/definition.ts:232-260`); its state is in `bots.db`.
- A bot's threads (`bot:<id>`, `…:act:…`, `…:ctx:…`) are `botOwned`: hidden from every list and refused ordinary
  sends (`src/mms/protocol/threadVisibility.ts:37`, `OrchestratorService.ts:2318-2335`). The bot chat is the only
  view of them, and its chat lane runs one turn at a time.
- A thread a bot starts is an ordinary thread with `startedByBot: { botId, name }` (`src/shared/types.ts:1740`). The
  name shows in the thread header (`ThreadStartedByBar.tsx`), the Threads filter (`lib/threadFilter.ts:49-69`) and
  the palette. **The sidebar row shows no bot label today.**
- **No bot is made automatically today.** `BotEngine.createBot` approves the starter permissions in the same step,
  because "pressing Create bot is that approval". Making a bot also sends a greeting turn and, without a name, makes a
  naming model call (`BotChatService.ts:378, 414`).
- `BotFace` has the states idle, working, needs_you, stuck, paused and happy. It has no listening, thinking or
  speaking.
- A new bot reaches only this computer (`DEFAULT_BOT_DEVICE_ACCESS`), because `BotChatService.create` holds it
  (`holdNewBot`, `BotChatService.ts:404`). A bot with no entry when the one-time device snapshot runs gets every
  linked device (`BotDeviceAccessStore.ts:128-146`, `MmsProfileServices.ts:397-407`).
- A bot with no grant row has its starter permissions approved by the owner's first chat message
  (`approveStarterIfNeeded`, `BotEngine.ts:1925`).
- At this baseline, `withHiddenBots` in `src/mms/bridge/remote/botReach.ts` hides the `startedByBot` name from
  devices outside the bot's Reach.

**The root of it:** speech is built into one composer of one window, and a bot can be talked to only in its own
chat. The pill needs a second window, speech that is not tied to a composer, and a way for a bot to answer in an
ordinary thread.

## 3. What a good design does

The five every design is held to (`moostack/skills/design/SKILL.md`), and three for this problem. Section 4.6 marks
the chosen design against them.

1. Every piece of state has one owner.
2. The rules are kept by structure, not by every caller remembering.
3. The next two features fit without moving a boundary. They are: hold-to-talk, and voice chat on speech models of
   another computer (PR #2165).
4. Each part can be replaced or deleted on its own.
5. No compatibility layer without the slice that removes it.
6. One voice loop serves the composer, the bot chat and the pill.
7. `BotEngine` and `OrchestratorService`, which other work changes every day, change little.
8. Idle costs nothing, and where a system forbids something the pill says what works instead.

## 4. Options and decisions

This is level 2 work under `moostack/skills/design/SKILL.md` (a new subsystem across main, renderer and daemon). The
owner asked for the plan and the build in one day, so the options below were written by one author and the proposer
and judge steps were skipped. One independent reader checked the finished plan against the code (section 11).

### 4.1 Where the pill runs

| Option | For | Against |
|---|---|---|
| **A. A second window of the GUI (chosen)** | Uses the existing main process, preload, daemon connection per window, speech code and components. | Main assumes one window: 31 `getWindow()` calls to sort. The pill is there only while the GUI runs. |
| B. A separate small app started by the daemon | Could outlive the GUI. | A second runtime to build, sign and update; none of the renderer's speech or components can be reused. |
| C. No floating window: the same features inside the main window | Smallest change. | Does not solve the problem, which is use outside the app. |

**A.** With the pill shown, closing the main window leaves the GUI running with only the pill. "Open Mousse" in the
pill's menu brings the main window back.

### 4.2 How a bot answers a Quick chat

| Option | For | Against |
|---|---|---|
| **A. An ordinary No project thread that is answered as the bot (chosen)** | Rule 4 stays whole. The thread view, sidebar, search, voice chat and the main window treat it like any thread. The bot's chat lane is not blocked. One new optional field on the thread and one block in the turn's preamble. | The bot's own tools (reminders, schedules, handing off work) and its grant are not in a Quick chat; the thread has an ordinary thread's tools and permission mode. |
| B. A new kind of bot-owned thread that is listed and sendable, run by `BotEngine` on its own lane | The bot's tools and grant apply. | Changes three bot rules (hidden, read-only, "the UI never shows a tool row"), adds a lane to `BotEngine`, and a bot thread opened in the main window would need its own view. |
| C. Show the bot's own chat in the pill | Nothing new in the daemon. | Not a thread per Quick chat, which the owner asked for. |

**A.** In a Quick chat the bot brings its name, its role, what it remembers (read only) and its Talk model. What it
may do is what a No project thread may do, with the usual approvals shown in the toast. The bot's journal gets one
entry per Quick chat so the bot knows it happened. The same mechanism serves the Meeting notes thread. Giving a Quick
chat the bot's memory tool is a later step, not in this plan.

### 4.3 Where the voice loop runs

| Option | For | Against |
|---|---|---|
| **A. In the window where it was started, from shared modules (chosen)** | Echo cancellation only works when the microphone and the voice are in the same page. No change to how the engines load. | If voice was used in both windows within five minutes, both hold a speech-to-text worker. |
| B. A hidden window that owns the engines and serves the others | One copy of each model. | Audio would cross windows, which breaks echo cancellation unless playback moves too; a large change to code PR #2165 is changing. |
| C. Speech engines in the daemon | Outlives the GUI. | A native engine for every model family; not needed for anything here. |

**A.** Main keeps one small lock so only one window uses the microphone (rule 7).

### 4.4 How the end of a turn is found

| Option | For | Against |
|---|---|---|
| **A. A voice-activity model, then 0.8 s of no speech (chosen)** | Tells speech from a keyboard, a fan or the bot's own voice leaking back, which interrupting by voice needs. | A 2 MB model and a spike on its cost. |
| B. Loudness, as `LiveChunker` does | Already there. | Triggers on noise; cannot be trusted to stop the voice. |
| C. Press to finish each turn | Smallest. Always right. | Not a conversation. |

**A**, with C always there as well: the voice bar's Send-now button and the shortcut end a turn at once. S3 could not
verify echo cancellation on laptop speakers, so voice interruption requires the opt-in setting, and a tap interrupts otherwise.

### 4.5 How dictated text reaches another app

| Option | For | Against |
|---|---|---|
| **A. Put it on the clipboard and press Paste for the person, then put the clipboard back (chosen)** | One key chord to synthesize. Right for long text and every script. | Needs a way to press keys in another app. |
| B. Type it key by key | No clipboard use. | Slow for long text; breaks with input methods. |
| C. Clipboard only | Needs nothing. | The person must paste by hand. |

**A, with C as the floor** (rule 9). S6 chose the bundled Rust helper (`native/input-helper`, built and shipped like
`voice-engine`) because Cua Driver is installed separately from Mousse.

### 4.6 The chosen design against section 3

| | Mark | Why |
|---|---|---|
| 1. One owner | Yes | Threads, bots, `settings.pill` and meetings: the daemon. Window place, focus and the microphone lock: main. The pill's mode: `pillStore`. A voice chat: its `VoiceSession`. |
| 2. Kept by structure | Mostly | Rule 6 by the target calling the Send path. Rule 7 by one lock in main. Rules 3 and 4 by Quick chat being an ordinary thread. Rule 10 by showing the pill without activating it and requesting focus only for typing. Rule 11 is kept by a test, not by structure. |
| 3. Next two features | Yes | Hold-to-talk replaces only how a shortcut starts and stops (6.1, 6.5). Remote speech models replace the engines under `turnDetector` and `streamingSpeaker`, not the loop. |
| 4. Replaceable parts | Yes | The pill uses voice chat, Quick chat threads and built-in bots; none of them needs the pill. Meeting notes needs only the recorder and the notes thread. |
| 5. No compatibility layer | Yes | Every stored field is new and optional. Nothing old is kept alive beside a replacement. |
| 6. One voice loop | Yes | `VoiceSession` with three targets. |
| 7. Small change to the busy files | Mostly | `OrchestratorService`: one pack at an existing seam and one line for spoken turns. `BotEngine`: one pure builder and a delete refusal. |
| 8. Idle and honesty | Yes | Rule 11's check; rule 14's fallbacks in 6.1, 6.5 and 6.6. |

**Worth revisiting if:** spike S1 fails on two systems (then the pill is two windows); a Quick chat without the bot's
own tools turns out not to feel like the bot (then option B of 4.2); holding two speech-to-text workers is measured
as too much memory (then option B of 4.3).

## 5. The shape

```
                         daemon (owns everything stored)
   threads · bots (+ built-in) · settings.pill · meetings          ┌── native/voice-engine (Kokoro)
        ▲                 ▲                    ▲                    │
        │ one connection per window            │                    │
  ┌─────┴─────────────────┴────────────────────┴───┐                │
  │ Electron main                                   │────────────────┘
  │  window roles: main | pill                      │──── global shortcuts, `--pill=<action>`
  │  pill window: place, size, focus, lifetime      │──── text into other apps (helper / clipboard)
  │  microphone lock                                │──── computer audio
  └───────┬───────────────────────────────┬─────────┘
          │ same preload                  │
  ┌───────┴──────────────┐       ┌────────┴────────────────────┐
  │ main window renderer │       │ pill renderer (pill.html)   │
  │  composer voice bar  │       │  bead · composer · toast    │
  └───────┬──────────────┘       │  voice · dictation · meeting│
          │                      └────────┬────────────────────┘
          └──────── src/renderer/voice ───┘   (shared: turn detector, streaming speaker, VoiceSession)
                    src/renderer/dictation, readAloud, speech    (existing engines, unchanged in shape)
```

## 6. The parts

### 6.1 The pill window (main)

- **Window roles.** A small registry (`src/main/windows/windowRoles.ts`) knows each window's role, `main` or `pill`.
  `registerGuiIpc` gets it instead of `() => mainWindow`. Each of the 31 `getWindow()` uses is sorted into "the main
  window" (window controls, thread toasts, applets, `app:openThread`) or "the window that asked". What the
  `window-event` handler does on its own account, notifications, thread toasts, focus intent and the warm-start
  cache, runs only for windows of the `main` role, so a second window can never become the notification target, double
  a banner or be focused by an agent. With one window none of this changes behaviour; it is the enabling change.
- **The window** (`src/main/pill/PillWindow.ts`): frameless, transparent, no shadow, not in the taskbar, always on
  top, not resizable by hand. It is made when `pill.enabled` turns on and destroyed when it turns off. It uses the
  same preload as the main window, so the renderer's speech and bot modules work unchanged, and gets
  `SharedArrayBuffer` the same way. The preload gains one namespace, `window.mousse.pill`.
- **Size and place** (`pillPlacement.ts`, pure and unit-tested). The renderer tells main the size its content needs
  and main sets the bounds, anchored on the bead: the composer grows sideways from it, the toast grows away from the
  nearest screen edge. The window is always exactly as large as what is drawn, so nothing outside the pill is
  covered (click-through with forwarding does not exist on Linux). The place is stored per screen layout in
  `settings.pill`, clamped to a visible screen on start.
- **Focus** (rule 10). Mousse shows the pill without activating it and requests focus only when typing opens.
  On Windows and macOS the pill is unfocusable at rest. On Linux the pill is created focusable, so a click on the
  bead can focus it, and closing typing hides and re-shows the pill without activating it.
- **Lifetime.** While the pill window exists, closing the main window does not quit the GUI. `mainWindow` is cleared
  when the main window closes, and "is there a main window" replaces "is there any window" where main decides to
  make or show one (`activate` on macOS, `second-instance`, Open Mousse), so the main window comes back from the dock
  with only the pill open. The pill's More menu has Open Mousse, Hide the pill and Quit Mousse. The Windows tray
  gains Show the pill / Hide the pill. Quitting follows the existing path (`src/main/trayQuit.ts`), which already
  closes every window.
- **Events.** The pill's daemon connection gets every event of the profile. Main forwards to the pill renderer only
  what it uses: settings, the bots list and their states, and the messages, turn state and requests of the pill's
  current thread. The filter is by window role in `registerGuiIpc`'s `window-event` handler, beside the main-only
  rule above. The pill ignores `thread:selected` and menu commands (`commands:run` goes to the focused window).
- **The pill never selects a thread.** `threads:select` is broadcast and would switch the main window. The pill
  creates its thread without selecting it, and opens it in the main window through one call of its own,
  `pill:openThread`, which makes or shows the main window and then sends it `app:openThread`.
- **Global shortcuts** (`src/main/pill/globalShortcuts.ts`). The existing app-wide scope is named `app`, freeing `global` for five desktop commands:
  Quick chat (Ctrl+Alt+Space), Voice chat (Ctrl+Alt+V), Dictate (Ctrl+Shift+Space), Show or hide the pill
  (Ctrl+Alt+P) and Meeting notes (none). Main registers them with Electron's `globalShortcut` while `pill.enabled`
  and again when `settings:changed` says they changed. A chord another app holds is reported in Settings as "In use
  by another app".
- **`mousse --pill=<action>`.** A first or second launch can run the same five actions without opening the main
  window. S2 found that Xwayland key grabs cannot reach focused Wayland apps and portal support depends on the
  desktop, so in Wayland sessions Settings › Pill directs people to bind the command in the system's shortcut settings.

### 6.2 Bots (daemon)

**Built-in bots** (`src/mms/bots/builtIn.ts`)

- `BotDefinition` gains an optional `builtIn: 'mousse' | 'meeting_notes'`. Old builds ignore it.
- `ensureBuiltInBots` makes Mousse when a profile opens with the pill enabled or turns it on. The first
  `meetings.finish` makes Meeting notes through the same path, which finds bots by `builtIn` so they survive a rename.
  - **Voice bot** (first made as Mousse; renamed on open while it keeps that name): look kind `mousse`. Role: a general helper for quick questions. Its bot chat is where the pill's voice chat talks. Made by slice A4.
  - **Meeting notes**: role: turn a meeting transcript into a summary, decisions and action items, and answer
    questions about past meetings. Made by slice E4.
- They are made by a path of their own, not `BotChatService.create`: a fixed name and role, no naming call, no
  greeting turn and no grant (rule 5). The owner's first message in the bot's chat approves the starter permissions,
  as it does for any bot without a grant (`approveStarterIfNeeded`). Their model rows are unpicked, so Mousse chooses
  until the owner picks; this is the one case where a new bot starts unpicked, and `docs/bots.md` says so.
- **Reach.** The path writes an explicit this-computer entry in the device-access store before publishing the bot, so
  a built-in bot starts with the same Reach before and after the one-time device snapshot.
- A built-in bot can be renamed, given another look, role and models, and paused. It cannot be deleted or moved to
  another computer: the daemon refuses, and the Chats tab does not offer either.
- `docs/bots.md` and `docs/GLOSSARY.md` gain "Built-in bot" in the same slice. The glossary's "Bot" entry ("an agent a
  person makes…") gets the exception.

**Threads answered as a bot**

- `Thread` gains an optional `answeredAs: { botId, name, kind: 'quick_chat' | 'meeting_notes' }`. `name` is the bot's
  name then, as `startedByBot` keeps it, so the label survives a rename or the bot's deletion.
- `threads.create` accepts `answeredAs: { botId, kind }`. It is refused unless the thread is in no project and the
  bot is this profile's own, on this computer and not deleted. The thread's model is the bot's Talk pick, written
  as the thread's own model (`modelOverride`), not passed as `model`, which would also make it the profile's
  last-used model (`handlers.ts:2583-2586`). From there it is an ordinary thread: the owner can change its model,
  send from the main window, archive it.
- The GUI passes the field through: `createParams` in `registerGuiIpc.ts:2598-2617` forwards only fields it knows,
  so it and the preload's `threads.create` gain `answeredAs`.
- On a turn started by this computer's GUI or CLI or by a device within the bot's Reach, the orchestrator adds a short pack, the bot's name, role and what it remembers, to
  the turn's preamble through the seam bot turns already use (`botPreamble` and `withBotPack`,
  `OrchestratorService.ts:1218, 5056-5062`). The pack comes from a new pure builder in the bot code. It cannot reuse
  `instructionsOf`, which describes bot tools this thread does not have (`BotEngine.ts:3701`), or the chat's memory
  pack, which needs an activation and an epoch (`contextPack.ts:195-206`): it reads the bot's definition and its kept
  memories and changes nothing. A sender without Reach or a known identity gets ordinary thread history, as does a turn after the bot is deleted. Steering requires the same access to the bot.
- `withHiddenBots` (`botReach.ts`) hides `answeredAs` from a device outside the bot's Reach, as it hides
  `startedByBot`. Shared streams and cached mutation replies omit `answeredAs` because they can be replayed to a
  reader whose Reach has changed.
- When the first turn of such a thread ends, the bot's journal gets one entry: the kind, the thread's title and its
  link.
- Nothing else about bots changes. In particular rule 4.

**The label**

- The thread header shows "Quick chat with Mousse" (or "Meeting notes by Meeting notes") in the bar that shows
  "Started by …" today.
- The sidebar row gets a small "Quick chat" tag. This is new: rows carry no bot label today.
- The Threads filter and the palette treat `answeredAs` as they treat `startedByBot`: in the filter, picking a bot or
  typing its name finds the thread; the palette names the bot on the thread's row and finds threads by title only. A
  Quick chat stays out of the filter's "Bot threads" and the palette's "Bot threads" group: it is the owner's own thread.

### 6.3 The pill (renderer)

- A second page in the renderer build: `src/renderer/pill.html` and `src/renderer/pill/`. It imports the app's
  tokens and the components the mockup's table names (`BotFace`, the toast surface, the composer's field and
  buttons, the speech waves, the context menu). `moostack/skills/mousse-ui/SKILL.md` applies.
- One store, `pillStore`, holds the mode: `rest`, `quickChat`, `voice`, `dictation` or `meeting`, and what each
  shows. Every size change goes to main as one request.
- **At rest**: the bot's face, still. Signs on the bead: working, waiting for you (an ask is open in the pill's
  thread), reply ready, recording. Hover shows the buttons; the arrow beside the face opens the bot list (every bot
  of this profile on this computer, 16 px face and name, a check on the current one), which writes
  `settings.pill.botId`. An open menu asks main for its own `menu` size, which grows toward the side with room.
  Known gap in rule 11: each time the pill window is made, its first face compiles the shared face shader and asks
  for a frame every display frame until it is ready (a few seconds), even when a saved picture of the face exists;
  after that the still face asks for no frame.
- **Quick chat**: the first Send calls `threads:create` with `answeredAs` and no project, then
  `orchestrator.sendToThread`. It never calls `threads:select` or `createAndSelect` (6.1). Later sends go to the same
  thread. The toast shows the streaming reply of the latest turn. Questions and approvals use the existing request
  calls. Open in Mousse calls `pill:openThread`. The composer and its toast ask main for the `menu` size, which keeps the
  bead in place and grows the window sideways like the composer and up or down toward room; main's `toast` size
  centres the window on the bead, which a composer that grows sideways from it does not fit.
- The renderer build makes one stylesheet for all pages (`cssCodeSplit: false`), so the pill page loads the app's
  whole stylesheet: every rule in `pill.css` is scoped under the pill's root class and none of it styles a bare
  element.
- **"Waiting for you"** is the pill's name for an open ask. "Needs you" is taken by the Inbox.

### 6.4 Voice chat (`src/renderer/voice/`)

- **`turnDetector`**: 16 kHz sound in, events out: speech started, speech ended (0.8 s without speech; 0.5 to 1.5 s
  in Settings). The bundled voice-activity model uses dictation's runtime in a Worker that lives only during voice chat.
- **Live words**: voice chat passes the existing `onPartial` to `startLiveTranscription` and feeds the detector from
  the same PCM capture. `flush(endSample)` transcribes through the detector's turn boundary and keeps later samples
  for the next turn. Provider models have no live words: the turn's recording is sent when it ends.
- **`streamingSpeaker`**: takes text as it arrives, cuts it into sentences, turns each into what read aloud would
  say, and plays them in order with at most two voiced ahead. Code blocks, tables and tool rows are not spoken.
  `abort()` stops within one clip. It takes over the single read-aloud session, so the sidebar's speaking indicator
  and its Stop work. Complete prose sentences can play before the line ends. Pipe-delimited lines and possible
  table dividers wait for enough Markdown to identify the table.
- **`VoiceSession`**: the loop. States: starting, listening, hearing, thinking, speaking, muted, ended. It knows
  nothing about threads; it talks to a **target** with three calls: send a turn's text, hear the reply's text as it
  streams, hear that the turn ended. There are two targets:
  - a thread: `handleSend`, and the thread's live text;
  - a bot chat: `submitBotChat`, and the bot's live reply. The pill's voice chat uses it for the pill's bot.
  Because the target sends through the same call as the Send button, rule 6 holds by construction: queueing,
  open questions and attachments behave as typed. A spoken turn during a run is queued, never steered. A thread's
  Send answers when its turn ends, so its voice target resolves once the message is saved or queued instead.
- **Interrupting**: speech that starts while the voice plays, and lasts 250 ms, stops the voice. It does not stop the
  run. What is said next is sent like any message typed while a turn runs.
- **Ending**: End, Esc, the shortcut, or opening another thread in the main window. A voice chat never listens for a
  thread that is not on screen.
- **The microphone lock** lives in main (`speech:claimMicrophone` / release, by window and kind). The loser gets the
  kind that holds it, for the message of rule 7. Existing composer dictation claims it too.
- **Spoken-length replies**: a turn sent by voice carries `spoken: true`. The daemon adds one line to that turn's
  preamble asking for a short answer that reads well aloud. The message is stored and shown as any other. This is
  its own slice and voice chat works without it.
  The hint applies when a local send starts a turn, including after it waits in the queue. A message that joins an
  existing turn uses that turn's preamble, and sends to another computer use the existing send protocol.
- **The composer**: in `ComposerFooter`, when there is nothing to send and no run, the send slot shows the Voice chat
  button instead of the disabled Send. During voice chat the footer is the voice bar (wave, Mute, Send now, End) the
  way the recorder bar replaces it today. The dictation microphone button stays as it is. The words heard show in
  the box without becoming the draft, and the box is read-only until voice chat ends. A new chat offers voice chat
  too: its first spoken message makes the thread, and voice chat goes on in it (the chat view holds the session, so the
  composer mounted again on that thread does not end it).
- **`BotFace`** gains listening, thinking and speaking, from the mockup's poses
  (`docs/plans/mockups/pill-ui/source/pet/`). Unlike the bot states, which the face shader moves on its own ticks,
  these hold their pose, drawn once, and move only by CSS in steps while they show (rule 11).
- Voice chat uses this computer's speech models. If PR #2165 has merged and speech is set to run on another
  computer, voice chat says it needs a model on this computer and opens the picker.

### 6.5 Dictation into other apps

- The shortcut is a toggle. Electron's `globalShortcut` reports a press and never a release, so holding to talk needs
  a native key hook; it is out of scope.
- The pill records with the existing dictation engine, model and custom words, without taking focus.
- **Text delivery** (`src/main/pill/textDelivery/`): keep what is on the clipboard, put the text there, press Paste in
  the app in front, then put the old clipboard back. Undo presses Undo there. If keys cannot be pressed (rule 9, rule
  14), the text stays on the clipboard and the toast says so:
  - macOS: needs Accessibility. `systemPreferences.isTrustedAccessibilityClient` tells; the toast offers the setting.
  - Windows: needs nothing; an elevated window refuses.
  - Linux X11: XTest.
  - Linux Wayland session: keys from Xwayland do not reach Wayland apps. Clipboard only in the first version.

  Clipboard restoration is skipped for protected data and formats Electron cannot restore. The result includes a
  copy of the transcript for the toast because sending Paste cannot confirm the other app read the clipboard.

### 6.6 Meeting notes

- **The record** (`src/mms/meetings/`, daemon): `meetings.start`, `.append`, `.pause`, `.resume`, `.transcribe`,
  `.interrupt`, `.finish`, `.get`, `.list`. A
  meeting has an id, times, its sources, its state (recording, paused, transcribing, done, interrupted), a
  transcript file that grows by segments (`{ start, end, source, text }`) and, once made, its notes thread.
  `MmsProfileServices` recovers interrupted meetings when each profile starts. The Bridge table classifies these
  methods as local, and clients on the recording computer use the daemon's owner token to call them.
- **The recorder** (`src/renderer/meeting/`, in the pill's page): each source is cut at pauses into pieces of at most
  20 s, or less if the speech model requires it, and transcribed in order; each piece's text is appended to the daemon as
  soon as it exists. If transcription falls behind, sound waits in a temporary file under the profile, deleted once
  transcribed (rule 13). The microphone is "You", computer audio is "Others".
- **Computer audio** (main): Windows uses audio-only loopback through `session.setDisplayMediaRequestHandler` when
  an output device is available, with macOS and Linux capture in follow-up slices. Where it cannot be captured,
  the start card offers microphone-only recording. If a confirmed source becomes unavailable before Start, the
  card asks again before recording. If computer audio cannot restart on Resume, an already confirmed microphone
  can continue and the pill says computer audio stopped.
- **The notes**: `meetings.finish` makes a No project thread with `answeredAs` the Meeting notes bot and kind
  `meeting_notes`, titled "Meeting notes · <date, time>", attaches the transcript as a file and sends one fixed first
  message asking for the notes. The reply is the notes. The owner can go on asking in that thread.
  While the pill is off, Finish asks the owner to turn it back on and keeps the transcript for a later Finish.
- An interrupted meeting keeps its transcript, and `meetings.finish` works on it.

### 6.7 Settings

- `MousseSettings.pill` (daemon, optional, default off): `enabled`, `botId`, `size`, `restOpacity`, `toastSeconds`,
  `position` (by screen layout), `voice.endOfTurnMs`, `voice.interruptByVoice`, `meeting.sources`.
  Desktop shortcuts use `pill.shortcuts` so builds that predate the pill preserve their overrides when saving other settings.
- Settings › Pill follows the mockup's page: Show the pill; Bot; Size; Opacity at rest; Reply toast; the five
  shortcuts; Voice chat; Dictation; Meeting notes. The rows the mockup dropped stay dropped. No setting is read for
  dictation yet, so the page has no Dictation group: Dictate's shortcut is with the others and its model is in
  Settings › Speech. Settings › Shortcuts lists only in-app commands and links to Settings › Pill for the desktop ones.
- "Show the pill" is **off by default**. A floating window that appears after an update without being asked for is
  not acceptable. Until slice B5 the only switch is the setting itself, so unfinished parts are not reachable.

## 7. Words

New entries for `docs/GLOSSARY.md`, each added by the slice that makes it real:

- **Pill**: the small window that floats above other apps with one bot's face, for Quick chat, voice chat, dictation
  and meeting notes.
- **Quick chat**: a No project thread started from the pill and answered as the pill's bot. Not a side chat, which is
  a fork of a thread.
- **Answered as a bot**: an ordinary thread whose agent takes a bot's name, role, memory and Talk model. It is not one
  of the bot's own threads.
- **Built-in bot**: a bot Mousse makes for a profile when the pill feature needs it. Enabling the pill adds Mousse, and slice E4 adds Meeting notes when there is something for it to do.
- **Voice chat**: talking with a thread's agent or a bot: what is said is sent as messages, and replies are spoken.
- **Waiting for you**: the pill's sign that its thread has an open question or approval.

## 8. Unknowns

Each is a short spike with a rule for its result. A spike's code is thrown away.

| | Question | Decides | If it fails |
|---|---|---|---|
| S1 | Does one window that changes size around a fixed bead stay smooth, stay above full-screen apps, keep transparent corners and not take focus, on Windows, macOS, X11 and Xwayland (KDE, GNOME)? | B1 | Two windows: the bead and a second for the composer and toast. |
| S2 | Do Electron global shortcuts fire in a Wayland session while a Wayland app has focus? Can the GlobalShortcuts portal be used from main? | B4 | `mousse --pill=<action>` bound in system settings; Settings says so. |
| S3 | With the voice playing through the same page, does echo cancellation leave the voice-activity model quiet on laptop speakers? | C3 | Interrupting by voice requires the opt-in setting. Tap to interrupt otherwise. |
| S4 | Cost of the voice-activity model while listening. | C1 | Loudness gate in front of it; if still above 5% of a core, loudness alone and no interrupting by voice. |
| S5 | Time from a sentence to its first sound with Kokoro and with a Worker voice. | C2 | Above 1 s: speak the first clause alone to start sooner. |
| S6 | Pressing Paste in another app per system: a Rust helper or the computer-use driver. | D1 | Clipboard only on that system. |
| S7 | Computer audio per system: Electron loopback on Windows and macOS, a monitor source on Linux. | E3 | Microphone only there, said on the start card. |
| S8 | Does transcription keep up with a meeting on a 4-core laptop with the recommended model? | E2 | The backlog file; Stop then takes longer and shows progress. |

## 9. Slices

Each slice is one PR that merges on its own. **Kind** says who builds it: Core (no UI) or UI. A slice starts from
`origin/master` after the slices it depends on have merged; none is built on another's branch. "After" in the
Depends on column means the two share a file and merge in that order, not that one uses the other. Unfinished
behaviour is unreachable because `pill.enabled` is off and has no switch until B5, the built-in bots are made only
while it is on, and the Voice chat button arrives in one slice (C4).

**The thin slice** is A1, A2, A3, A4, B1, B2 and B3: type a question into the pill, the bot answers in a toast, and
the thread is in the sidebar. It goes through every layer (settings, main, a second window, the daemon's thread and
bot code) and is built first.

| | Slice | Kind | Depends on | Main files | Verified by |
|---|---|---|---|---|---|
| A1 | Main knows window roles; no behaviour change | Core | – | `src/main/index.ts`, `src/main/ipc/registerGuiIpc.ts`, `src/main/windows/windowRoles.ts` | Unit: a handler called from a second window gets that window's connection; main-only handlers still reach the main window; with two windows connected, a notification, a thread toast and focus intent act once and only on the main one. The app starts. |
| A2 | `settings.pill` and the `global` command scope, unused | Core | – | `src/shared/settings.ts`, `src/shared/pill.ts`, `src/shared/commands.ts`, `src/mms/protocol/validators.ts` | Unit: defaults, validation, an old settings file reads unchanged. |
| A3 | Threads answered as a bot | Core | after A1, A2 | `src/shared/types.ts`, `src/mms/protocol/handlers.ts`, `validators.ts`, `ThreadDataStore`, `OrchestratorService.ts`, `src/mms/bots/` (the pack builder, the journal entry, `botReach.ts`), `registerGuiIpc.ts` (`createParams`), `src/preload/index.ts`, `docs/bots.md`, `docs/GLOSSARY.md` | Unit: create refused with a project, a foreign or deleted bot; the turn's preamble holds the bot's name, role and memories and names no bot tool; the thread's model is the Talk pick and the profile's last-used model is unchanged; a deleted bot leaves the thread working; one journal entry; a device outside the bot's reach does not get `answeredAs`. |
| A4 | The built-in bot Mousse, in the daemon and the Chats tab | Core, with a UI part | A2, after A3 | `src/shared/bots/personal/definition.ts`, `src/mms/bots/builtIn.ts`, `BotChatService.ts`, `BotEngine.ts` (delete and move refused), `MmsProfileServices.ts`, the device-access store, `src/renderer/components/bots/*` (no Delete or Move, "Built in" in About), `docs/bots.md`, `docs/GLOSSARY.md` | Unit: not made while the pill is off; made once when it turns on, none after a restart; no greeting, no model call, no grant row; the first chat message approves the starter permissions; this computer only, also when the device snapshot has not run; delete and move refused. Component test and screenshot of About. |
| A5 | The "Quick chat" and "Meeting notes" label | UI | A3 | `ThreadStartedByBar.tsx`, `ThreadsSidebar.tsx`, `lib/threadFilter.ts`, `sidebar/ThreadFilterBar.tsx`, `commands/paletteItems.ts` | Component tests; screenshot. |
| B1 | The pill window: made, placed, sized, kept, closed (spike S1 first) | Core | A1, A2, after A3 | `src/main/pill/*`, `src/main/index.ts`, `registerGuiIpc.ts` (the pill's event filter, `pill:*` calls incl. `pill:openThread`), `src/preload/index.ts`, `src/renderer/pill.html`, `src/renderer/pill/main.tsx`, `electron.vite.config.ts` | Unit: placement and clamping; the event filter; `pill:openThread` makes the main window when there is none. Trial: turning the setting on shows a second window that stays on top and comes back in place after a restart; closing the main window keeps the GUI and Open Mousse brings it back; selecting threads in the main window is unaffected. |
| B2 | The bead at rest: face, signs, hover, More, the bot list | UI | B1, A4 | `src/renderer/pill/*`, `src/renderer/styles/pill.css` | Component tests; screenshots dark and light; no animation frame requested at rest. |
| B3 | Quick chat: composer, reply toast, asks, errors, ending | UI | B2, A3 | `src/renderer/pill/*`, `docs/GLOSSARY.md` | Trial with the fake provider: send, toast streams, second send in the same thread, close, the thread is under No project with the label; an approval is answered from the toast; the main window's selected thread never changes. |
| B4 | Global shortcuts and `--pill=<action>` (spike S2 first) | Core | B1 | `src/main/pill/globalShortcuts.ts`, `src/main/index.ts` | Unit: register, re-register on change, a taken chord is reported, nothing registered when off. A second launch with `--pill=quick-chat` opens Quick chat. |
| B5 | Settings › Pill | UI | B1, B4 | `SettingsPage.tsx`, `lib/settingsSearch.ts`, `components/settings/PillSettings.tsx`, `ShortcutsSettings.tsx` | Component tests; screenshot. "Show the pill" cannot be turned off while a meeting records (checked again in E5). |
| B6 | `BotFace`: listening, thinking, speaking | UI | – | `src/renderer/components/bots/face/*` | Component tests; screenshot of the three. |
| C1 | Turn detector and live words (spike S4 first) | Core | – | `src/renderer/voice/turnDetector.ts`, `vad.ts`, `src/renderer/dictation/liveTranscription.ts` | Unit, on recorded sound: speech, a 0.5 s and a 1 s pause, keyboard noise, silence. Dictation's own tests still pass. |
| C2 | Streaming speaker (spike S5 first) | Core | – | `src/renderer/voice/streamingSpeaker.ts`, `src/renderer/readAloud/readAloudStore.ts`, `localEngine.ts`, `providerEngine.ts` | Unit, with a fake voice: order kept, code not spoken, abort within one clip, the sidebar's Stop ends it. Read aloud's own tests still pass. |
| C3 | `VoiceSession`, its targets and the microphone lock (spike S3 first) | Core | C1, C2, after B1 | `src/renderer/voice/*`, `registerGuiIpc.ts`, `src/preload/index.ts`, `src/renderer/dictation/useDictation.ts` (claims the lock) | Unit, with fakes: a whole turn, interrupting, mute, end, nothing heard, a failed send, a second claim refused with the holder's kind. |
| C4 | Voice chat in the composer of threads and bot chats | UI | C3 | `ComposerFooter.tsx`, `ChatComposer.tsx`, `OrchestratorChat.tsx`, `bots/BotChatView.tsx`, `docs/GLOSSARY.md` | Component: the button shows only when empty with no run. Trial with a fake microphone file: the words arrive as a normal message and the reply is spoken. |
| C5 | Voice chat in the pill | UI | C3, B3, B6 | `src/renderer/pill/*` | Trial as C4, from the pill; the conversation is the pill's bot's chat. |
| C6 | Spoken turns ask for short replies | Core | C3, after A3 | send payload types, `OrchestratorService.ts`, the bot chat's send | Unit: the line is in a spoken turn's preamble and in no other; the stored message is the same as a typed one. |
| D1 | Text delivery into other apps (spike S6 first) | Core | – | `src/main/pill/textDelivery/*`, `native/input-helper/` or the driver, packaging | Unit: which path is chosen, the clipboard is restored, the fallback. By hand per system, listed in the PR. |
| D2 | Dictation in the pill | UI | D1, B4, C3, after C5 | `src/renderer/pill/*` | Trial with a fake microphone file into a text field of another window: typed, Undo, the clipboard fallback, nothing heard, cancel. Focus never leaves the other window. |
| E1 | The meeting record in the daemon | Core | after A3 | `src/mms/meetings/*`, `src/mms/protocol/types.ts`, `handlers.ts`, `validators.ts` | Unit: start, append in order, pause, finish, interrupted after a restart, list. |
| E2 | The long recorder, microphone only (spike S8 first) | Core | E1, C3 | `src/renderer/meeting/*`, `registerGuiIpc.ts` and `src/preload/index.ts` (the `meetings.*` calls) | Unit: a 10-minute recorded stream fed faster than real time: memory stays bounded, every piece is appended once and in order, the backlog file is deleted, and one left by a crash is deleted at start. |
| E3 | Computer audio, one PR per system (spike S7 first) | Core | E2, after B4 | `src/main/pill/systemAudio.ts`, `src/main/index.ts`, `src/renderer/meeting/*` | By hand per system: a played sound appears under "Others". Where it cannot, the card says so. |
| E4 | The built-in bot Meeting notes and the notes thread | Core | E1, A3, A4 | `src/mms/meetings/*`, `src/mms/bots/builtIn.ts`, `docs/bots.md` | Unit: the bot is made as A4's is; finish makes one thread answered as it, with the transcript file and the first message; finishing twice makes one. |
| E5 | Meeting notes in the pill | UI | E2, E4, B5, after D2 | `src/renderer/pill/*`, `PillSettings.tsx` | Trial: start card, recording sign, pause, stop, progress, "Notes ready"; hiding the pill or turning it off while recording is refused. |
| F1 | `docs/pill.md`, the glossary checked, #565's list ticked | Core | all | docs | Read against the app. |

**What runs side by side.** A1, A2, B6, C1, C2 and D1 share no files and can start at once (C1 and C2 subject to
PR #2165, section 11). After A3: A4, A5, B1 and E1 run together. Files that several slices change, and the order they
merge in:

- `registerGuiIpc.ts` and `src/preload/index.ts`: A1, A3, B1, C3, E2.
- `src/main/index.ts`: A1, B1, B4, E3.
- `src/mms/protocol/validators.ts`: A2, A3, E1.
- `OrchestratorService.ts`: A3, C6.
- The bot code and `docs/bots.md`: A3, A4, E4.
- `src/renderer/pill/*`: B2, B3, C5, D2, E5. `PillSettings.tsx`: B5, E5.
- `docs/GLOSSARY.md` is the one exception: A3 adds "Quick chat" and "Answered as a bot", A4 "Built-in bot", B3 "Pill"
  and "Waiting for you", C4 "Voice chat". Each is one new line, and a slice that merges second rebases over the
  other's line.

**Counters.** No contract version is bumped: `src/mms/contractVersions.ts` asks for a bump only on an incompatible
change, and every change here adds an optional field or a new method. No database migration is planned: the new
fields are optional JSON, `BOT_DEFINITION_FORMAT` stays 2 and `botsDb` stays as it is; meetings are files of their
own. If a `bots.db` migration turns out to be needed, only A4 or E4 may add it, they never run together, and each
takes the next free number on `origin/master` when it starts.

## 10. Proof

- **Per slice**: its own unit and component tests, named in the PR, run with `npx vitest run <files>` (never the
  `process` test group on a work machine), then `node scripts/verify.mjs` before the PR, as
  `moostack/skills/work/SKILL.md` says.
- **Per phase**, one run in the real app, driven the way earlier trials were (an isolated home, `npm run dev`, the
  fake provider, Chromium's fake microphone file where speech is needed):
  - A + B: the thin slice run above.
  - C: a spoken question in a thread, a bot chat and the pill; each shows as a normal message; the reply is heard;
    talking over it stops it.
  - D: dictation lands in another window's text field; with typing refused it lands on the clipboard.
  - E: a ten-minute recording becomes a transcript and a notes thread; killing the GUI mid-recording keeps the
    transcript.
- **Rule 11**: with the pill at rest for a minute, the pill's renderer requests no animation frames and uses no
  measurable processor or GPU time.
- **Not checked unless a machine is at hand**, and said so in each PR rather than assumed: macOS (Accessibility,
  computer audio, window level above full-screen apps), Windows (the tray, loopback audio, elevated windows), GNOME,
  real microphones and speakers for S3.

## 11. Related work

Checked with `node scripts/related-work.mjs` at `dbdc8d603`, 23 PRs open.

- **Already done**: nothing of this exists. PR #1803 (merged) made dictation work while a reply runs, which voice
  chat relies on.
- **Will collide**:
  - **PR #2165** (open): speech models run on another computer. It changes `dictationStore.ts`, `useDictation.ts`,
    `readAloudStore.ts`, `speechPreferences.ts`, `src/preload/index.ts` and `registerGuiIpc.ts`. C1 to C4 touch the
    same files. Phase C starts after #2165 merges, or, if it is still open then, C1 and C2 keep to new files plus the
    two engine files they must change and rebase when it lands.
  - **PR #2169** (open): moving a bot to another computer. It changes `src/renderer/components/bots/*` and
    `docs/bots.md`. A4 comes after it or rebases over it; either way a built-in bot is refused the move.
- **Related, no collision expected**: #2153 (bot chat UX), #589 (composer microphone errors are unstyled; C4 uses
  that message), #566 (speech for Indian languages), #822 (`protocolEventBridge.ts`, which nothing here changes).
- **Order**: phases A and B first, in parallel with D1 and E1; phase C when #2165 has settled; then D2 and the rest of
  E.

**The independent read.** One reader who did not write this plan checked it against the code at `dbdc8d603` and
found seven things to fix before building; all are fixed above. In short: what a window does with an event is
decided in `registerGuiIpc`, not the event bridge, and a second window could have taken notifications and focus
(6.1, A1); selecting a thread switches every window, so the pill never selects (6.1, 6.3); the GUI dropped
`answeredAs` before the daemon saw it and devices outside a bot's reach would have got its name (6.2, A3); built-in
bots made outside Create would have reached every linked device (6.2, A4); making them for everyone before the pill
exists put idle bots in every Chats tab (now made only while the pill is on, Meeting notes in E4); the main window
could not come back from the macOS dock with only the pill open (6.1, B1); and three slices marked parallel changed
the same files (section 9). Not checked by the reader: whether thread snapshots sent to phones carry the whole thread
record, window behaviour per system (the spikes), and PRs #2165 and #2169 themselves.

## 12. Still open

These are decided for now as written above and can be changed without redoing the design:

- Whether a Quick chat should also get the bot's memory tool, so the bot can remember something said there.
- Whether the bot list in the pill should leave out the Meeting notes bot. It is listed, since asking it about a past
  meeting is useful.
- Whether "Show the pill" should be turned on for new installs once all phases are in.
- Hold-to-talk, starting at login, and voice chat on speech models of another computer.
