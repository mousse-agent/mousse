# The pill

The pill is a small desktop window that floats above other apps. Use it to ask a bot a quick question, talk back and forth, dictate into another app or record a meeting for notes. It stays available while Mousse is running, even with its main window minimized or closed.

## Turn on the pill

Open **Settings › Pill** and turn on **Show the pill**. It starts off by default. Drag the bot's face, or the ring around it, to move it. A press on the face that does not move opens Quick chat. Mousse remembers the position for each display layout and keeps the bead on a visible screen. Settings also controls the size, opacity at rest and how long a finished reply toast stays on screen. The default is eight seconds.

The **bead** shows one bot's face. Rest the pointer on it to see the controls. They wait a moment before they open and before they close, so passing across the bead or slipping off its edge changes nothing, and they stay open while the keyboard is on them. You can also use the arrow beside the face to pick a bot, or set **Bot for the pill** in Settings. Both list this profile's bots on this computer and the bots of your other computers that let this one use them, each with its computer's name. The built-in **Voice bot** of this computer is the default and takes over if the chosen bot is deleted or this computer loses access to it. While the other computers can't be listed, the pill keeps a chosen bot of theirs and waits for it; no other bot answers in its place.

| Sign | Meaning |
| --- | --- |
| Working pose and activity mark | A reply is on its way. |
| Amber dot | **Waiting for you**. The thread has an open question or approval. |
| Unread dot | A reply is ready. |
| Red dot | Dictation or meeting capture is recording. |

**More** offers **Meeting notes…**, **Open Mousse**, **Hide the pill** and **Quit Mousse**. Use the show or hide shortcut or the Windows tray to show the pill again. Hiding keeps the feature enabled. Turning off **Show the pill** closes the pill and removes its desktop shortcuts.

## Quick chat

Click the bead or use **Quick chat**. Type and press Enter to send. The first send creates a thread under **No project** with a **Quick chat** label. Later messages in the same Quick chat go to that thread. Its initial model comes from the bot's Talk setting when a model can be resolved. You can change the thread's model in the main window.

The toast shows the latest reply as it streams, with **Copy** and **Open in Mousse** when ready. A finished reply times out while the pointer and focus are away. An open question or approval stays until answered. Answer from the toast, or open it in Mousse if it needs more room. Errors and usage-limit pauses also offer a way to open the thread.

Press Esc while typing or click the face to close the composer. The thread stays in the sidebar and any run carries on. A reply can still arrive beside the bead. Reopening Quick chat with the same bot returns to the earlier conversation while its first send, run, question, approval or usage-limit pause is pending. Otherwise, the next send starts a fresh thread. Changing bots ends the open Quick chat. Its earlier toast can stay available until the first send to the newly chosen bot.

A bot on another computer can't answer a thread here, so Quick chat with it goes to that bot's own chat on its computer, as voice chat does. The reply shows beside the bead, and **Open in Mousse** opens the bot's chat. While its computer is offline, what you typed stays in the composer. A question the bot asks is answered in Mousse.

Quick chat and Meeting notes are ordinary threads **answered as a bot**. The thread keeps its own tools and permissions. When a turn can use the bot, it gets the bot's current name, role and kept memories as read-only context. A device outside the bot's Reach sees an ordinary thread without the bot label or that context. The bot's own chat is separate.

## Voice chat

- **In the pill**, use the **Voice chat** hover button or shortcut while the pill is visible. The bar opens without requesting typing focus. What you say goes to the pill's bot's own chat, the one Mousse shows when you open that bot, and its replies land there too. It never makes a Quick chat thread. The toast beside the bar shows what was heard and the reply as it is written. **Open in Mousse** opens the bot's chat and ends voice chat. Starting voice chat lets go of an open Quick chat; its thread keeps any run going.
- **In the main window**, use **Voice chat** in the Send slot of an existing thread or bot chat with an empty composer and no run in progress. If a speech model is missing, choose one in the window that opens and start Voice chat again. The pill instead shows a notice with **Open Mousse**.

Voice chat uses the listening and speaking models chosen in **Settings › Speech**, on this computer, another of yours or online. Local transcription can show words as you speak. With an online listening model, the recording is sent for transcription at the end of the spoken turn. A pause of 0.8 seconds sends the message by default. Set the pause from 0.5 to 1.5 seconds in **Settings › Speech**, or use **Send now**.

A spoken message runs at the lowest reasoning level its model offers, so the reply starts sooner. The level chosen for the thread or bot stays as it is, and typed messages keep using it.

The reply is spoken as it streams. With a local voice, the voice model loads when voice chat starts and stays loaded until five minutes after it ends, so neither replies nor the next voice chat wait for it. A long first sentence starts at its first clause, or after seven words. How soon you hear a reply depends mostly on the voice model: in trials on one Linux machine, the native Kokoro voice started about 0.5 seconds after the first reply text, and Kitten TTS Mini about 2 seconds. While you wait for a reply, voice chat sounds three soft notes stepping down: first after half a second, then every 3 seconds. It stops once you hear the reply, when you speak and while a question waits on your screen. The phone makes the same sound. Turn it off with **Play a sound while you wait** in **Settings › Speech**, under Advanced. With ElevenLabs v4 Turbo or Groq's Orpheus English, the voice laughs, sighs, or sounds excited or sad where the reply has 😂, 😮‍💨, 🎉 or 😢; every other voice skips emoji. Tap the wave to stop playback while the run carries on. Speak over a reply to interrupt it: it pauses as you start and stops once your words show you meant it, while a cough, noise or one stray word lets it play on. The agent or bot is then told how much of the reply you heard, so its next answer covers what you missed and doesn't repeat the rest. **Mute** pauses listening and **End** leaves the conversation in the thread or bot chat. Esc ends the session when the surface has keyboard focus. Switching conversations ends composer voice chat. In the pill, the shortcut also ends voice chat, as does hiding the pill.

While voice chat runs, the replies it speaks don't notify: its conversation gets no banner, toast or completion sound, and no Done marker. The first question, approval or pause in that conversation still notifies once. Later ones in the same session don't. Other threads notify as usual, and so does a reply that finishes after the session ends.

## Dictate into another app

Put the cursor in the app where you want the text. With the pill visible, use the **Dictate** shortcut or hover button. The pill shows a red dot, timer and wave without requesting typing focus. Use the shortcut again or press **Done** to transcribe and deliver the text. **Cancel** discards the recording. Dictation uses the same speech model and custom words as the composer.

Mousse puts the text on the clipboard and asks the desktop to send Paste. **Typed** means the helper sent the shortcut. The receiving app controls when or whether it reads the clipboard. The toast offers **Copy** and **Undo**, which requires the same identified window in front. Mousse tries to restore supported clipboard contents after Paste while the clipboard still contains only the dictated text.

| System | Paste and fallback |
| --- | --- |
| Windows | The input helper sends Paste. If an elevated window refuses input, the text stays on the clipboard for Ctrl+V. |
| macOS | Paste requires Accessibility access. Without it, use Cmd+V from the clipboard or choose **Open System Settings** from the toast. |
| Linux X11 | The input helper uses XTest. When keys are unavailable, use Ctrl+V from the clipboard. |
| Linux Wayland | Use Ctrl+V from the clipboard. Mousse uses clipboard delivery for Wayland sessions. |

If delivery and copying both fail, the pill shows the transcript with **Copy**. If the pill is hidden or another mode takes over after **Done**, it can keep the transcript in the pill for manual copying. **Nothing heard** leaves the target app alone.

## Meeting notes

Choose **More › Meeting notes…** or the desktop shortcut. The start card shows the sources, where speech is turned into text and a reminder to tell the others you're recording. Audio capture begins only when you press **Start recording**. Choose a listening model in **Settings › Speech** if the card asks for one.

- **Microphone** is recorded as **You**.
- **Computer audio** is optional and is recorded as **Others**. It is available on Windows when there is an active audio output. On macOS and Linux the start card explains that it can record only the microphone. If a confirmed computer audio source becomes unavailable before Start, the card asks again. If it cannot reopen on **Resume**, the microphone can continue with a notice.

The recording bar shows a red dot and elapsed time. **Pause** closes capture, and **Resume** opens it again. **Stop** closes capture and shows progress while any remaining audio is transcribed. The pill stays visible and blocks switching to another pill mode while the meeting is recording, paused or finishing transcription. Quitting Mousse interrupts the meeting.

Mousse saves transcript segments as they are transcribed. Audio waiting on transcription can go to temporary local storage. It is removed after transcription or cleanup, including when the profile next starts after a crash. Local transcription keeps speech on this computer. If you choose a provider model, the card names the provider that receives the audio for transcription.

**Notes ready** offers **Open in Mousse**. It opens a **Meeting notes** thread under **No project**, with the transcript attached and a request for a summary, decisions and action items. The toast means the thread is ready to open. The bot's reply can still be on its way. Continue in that thread to ask about the meeting. A model provider that writes the notes can receive the transcript.

If a recording stops early or Mousse quits or crashes, the saved transcript is kept. When the pill starts, it can offer **Make notes from what was recorded** for the newest interrupted meeting with transcript text. Finishing needs the pill enabled and reuses the meeting's notes thread on retry.

## Desktop shortcuts

Set the five desktop shortcuts in **Settings › Pill**. A binding can be changed, cleared or reset. Settings reports a binding that another app holds.

| Action | Windows and Linux default | macOS default | Launch argument |
| --- | --- | --- | --- |
| Quick chat | Ctrl+Alt+Space | Cmd+Option+Space | `--pill=quick-chat` |
| Voice chat | Ctrl+Alt+V | Cmd+Option+V | `--pill=voice-chat` |
| Dictate | Ctrl+Shift+Space | Cmd+Shift+Space | `--pill=dictate` |
| Show or hide the pill | Ctrl+Alt+P | Cmd+Option+P | `--pill=toggle-pill` |
| Meeting notes | Unbound | Unbound | `--pill=meeting-notes` |

On Wayland, bind the commands in your desktop's shortcut settings. The form is `mousse --pill=<action>` if the launcher is on your PATH. Copy the actual command from **Settings › Pill**, which supplies the executable path for an installed build, including an AppImage, or the command to run from a development checkout. The argument works on first or second launch while the pill is enabled and can run an action without opening the main window.

## Built-in bots

Enabling the pill adds **Voice bot**, the helper for quick questions, to Chats. It is a bot like any other: its chat holds what you say to it in the pill's voice chat, and you can open it from Chats and type there too. A profile made before it was named Voice bot had it as **Mousse**; it is renamed Voice bot when the profile opens, unless you gave it a name of your own. Finishing the first meeting adds **Meeting notes**. This bot writes the notes regardless of which face the pill shows.

Both start with Reach limited to this computer, an empty bot chat and unpicked models. Creating one makes no model call and approves no grant. The owner's first message in the bot's own chat approves the starter grant. The bots keep their built-in identity if renamed. You can change their look, prompt and models or pause them. About shows **Built in**, and the daemon refuses deletion. See [Bots](bots.md#built-in-bot).

## How it fits together

Electron main gives the windows two roles, `main` and `pill`. Each window connects to the daemon. Main routes app notifications, thread toasts and focus intent to the main window. The pill receives profile settings, bot and meeting activity, and messages, turn state and requests for the one thread it is following. It creates that thread without selecting it. **Open in Mousse** explicitly opens the thread in the main window.

The pill's window is a fixed, transparent frame around the bead, big enough for its largest part: Quick chat's composer with a full reply toast, a long bot list or the meeting card. Main sizes it only for the bead's size and the page's zoom, and moves it only with the bead. Hover, menus, toasts and modes never move or resize it, so the bead never jumps a frame while the desktop catches up with a window that moves and resizes at once. The page lays each state out inside the frame on the side with room, with the bead at its spot. The window takes clicks only on what the page draws: on Windows and Linux the page sends main its parts and main sets the window's shape to them. On macOS the page lets clicks through the window while the pointer is off its parts. Near a screen's edge the frame stops at the edge and the bead sits off its centre. Dragging the face or the ring moves the bead through main, and the frame follows it. The saved position is the bead's.

The pill and composer share `VoiceSession`. A detector listens for the end of speech. Transcription supplies the text, and the session sends it through the same path as the conversation's Send button. Spoken turns can queue behind a reply. A new local turn from a spoken message asks for a short answer that reads well aloud. The speaker reads the streamed prose through Read aloud, skipping code blocks, tables and tool rows. It counts how much of each sentence really played, on the audio's own clock. When a reply stops early, the window sends what was not heard to the thread's or bot's computer (`threads.noteHeard`, `bots.chat.heard`) before the next words, and the agent gets it as a note with its next turn, or with the message that joins the running one. The note is kept in memory until then and never shows in the chat (`src/mms/run/heardReply.ts`). The agent's voice tools (`voice_settings_read`, `voice_settings_set`, `voice_chat_end`) go the other way: they ask the device whose words the turn answers (`voice.ask`), through its windows on this computer and through its live view of the thread or bot on another one. The window with the voice chat makes the change, saves it on its own computer and answers with its values (`threads.voiceAnswer`, `bots.chat.voiceAnswer`). When no answer comes in five seconds, the tool says the device did not confirm (`src/mms/run/voiceAsk.ts`). A local voice cuts each streamed sentence into segments as it arrives and voices them on every worker at once, a few segments ahead of playback, so synthesis never waits for the clip before it to start playing. The same loop targets an ordinary thread or a bot chat. In the pill it targets the pill's bot's chat: the pill loads that bot's chat when voice chat starts, and main forwards the bot's new chat rows and its home thread's streamed reply to the pill while voice chat follows it (`pill:followBot`).

One microphone claim in Electron main covers every window and profile in that app instance. Voice chat, both dictation surfaces and the meeting recorder use it. Closing, reloading or crashing the window releases its claim. A meeting keeps its claim across Pause and releases it when capture closes on Stop, so another window can use the microphone while transcription drains.

## The rules in practice

1. **The GUI stays a client.** The daemon owns threads, bots, profile settings and meeting records. Each window keeps its own presentation state.
2. **One pill, one bot.** The desktop app keeps at most one pill. It shows one bot from the profile on this computer and falls back to Voice bot.
3. **Quick chat is an ordinary thread.** Opening the composer alone creates nothing. The first send creates the No project thread, which appears in the list once it has a message. Closing Quick chat keeps it.
4. **Bot chat history stays separate.** The bot's own threads stay out of ordinary thread lists and reject ordinary sends. Answered-as threads belong to the person.
5. **Provisioning approves nothing.** The built-in bots start with an empty chat, no approved grant and Reach limited to this computer.
6. **Speech sends normal messages.** The conversation records the spoken text and replies like any other exchange. Ending the session keeps the conversation.
7. **One microphone use at a time.** A second claimant is told which use holds it.
8. **Capture has a visible sign.** The recording surface shows a dot or wave. A meeting needs **Start recording** and blocks hiding or turning off the pill while recording, paused or draining.
9. **Dictated text has a fallback.** A refused Paste leaves the text on the clipboard when possible. If clipboard delivery fails, the pill gives you the transcript to copy.
10. **Typing is where the pill requests focus.** Showing the pill, toasts, hover and starting dictation request no focus. On Linux the pill must remain focusable, so clicking or dragging it can give it focus.
11. **Rest is still.** The bead needs no continuous animation or fast timer once its face is ready. Speech starts on demand and model cleanup follows the engine's idle policy.
12. **Off removes the pill.** Mousse closes the window, unregisters its shortcuts and ends any voice chat or dictation in it. A meeting must stop first.
13. **Speech processing follows the chosen models.** Local models process audio on this computer. Provider models get the audio for transcription or the text to read aloud. Meetings retain their transcripts and clear the temporary audio.
14. **An unavailable path has a visible fallback.** The pill can offer clipboard paste, microphone-only recording or a way to open Mousse for details or speech setup.

## Limits and not yet checked

- **Desktop window and controls.** The Windows trials drove the app through a debugging connection. Native hover and drag, shortcut presses with another app focused, focus return between real apps, resizing and fullscreen behavior, and the tray's appearance still need hands-on checks. On Linux, hover, drag by the face and by the ring, and the window's size at a zoomed page were checked under Xwayland in a private KDE Plasma 6.7 session at 150%, at 100% and 131% page zoom, driven through KWin's fake input. macOS window behavior, Linux on GNOME, a hands-on check on a physical KDE desktop, live Wayland shortcut setup and the installed AppImage command still need checks. [Window](https://github.com/mousse-agent/mousse/pull/2305), [focus return](https://github.com/mousse-agent/mousse/pull/2365), [bead](https://github.com/mousse-agent/mousse/pull/2336), [shortcuts](https://github.com/mousse-agent/mousse/pull/2328), [Settings](https://github.com/mousse-agent/mousse/pull/2344).
- **Chat and voice.** The slice checks left live paired-device behavior, Quick chat approvals and Copy from an unfocused toast, and the sidebar tag in high contrast and on archived rows unverified. The voice trials used fixture audio and scripted replies. Physical microphones and speakers, echo cancellation, live partial words, a real bot chat voice session and provider speech playback still need checks. [Answered-as threads](https://github.com/mousse-agent/mousse/pull/2304), [labels](https://github.com/mousse-agent/mousse/pull/2324), [Quick chat](https://github.com/mousse-agent/mousse/pull/2359), [speech playback](https://github.com/mousse-agent/mousse/pull/2298), [microphone claim](https://github.com/mousse-agent/mousse/pull/2306), [composer voice](https://github.com/mousse-agent/mousse/pull/2339), [pill voice](https://github.com/mousse-agent/mousse/pull/2374).
- **Dictation.** Live Paste and Undo, including macOS Accessibility and its Settings link, Linux X11 key delivery and clipboard fallback in a live Wayland session, remain unverified. Full installer packaging for the input helper was also outside the checks. [Input delivery](https://github.com/mousse-agent/mousse/pull/2297), [pill dictation](https://github.com/mousse-agent/mousse/pull/2377).
- **Meeting notes.** Windows loopback returned an audio track, but the test machine had no active audio output. Played sound under **Others** still needs a hardware check. Live provider transcription and notes, transcription throughput on a four-core laptop, and an abrupt daemon kill during Finish were also outside the slice checks. macOS and Linux computer audio are tracked in [#2354](https://github.com/mousse-agent/mousse/issues/2354). [Recorder](https://github.com/mousse-agent/mousse/pull/2333), [Windows loopback](https://github.com/mousse-agent/mousse/pull/2348), [notes thread](https://github.com/mousse-agent/mousse/pull/2321), [meeting UI](https://github.com/mousse-agent/mousse/pull/2389).
- **Known gaps.** For a few seconds on first render, the bead can request frames while its face shader starts. A refused first send can leave an empty Quick chat record outside the sidebar. Meeting Finish can recover an accepted send that never reached scheduling. That gap remains for ordinary sends in [#2329](https://github.com/mousse-agent/mousse/issues/2329). Moving bots is still in [#2169](https://github.com/mousse-agent/mousse/pull/2169), where the built-in bot restriction belongs. [Bead](https://github.com/mousse-agent/mousse/pull/2336), [Quick chat](https://github.com/mousse-agent/mousse/pull/2359), [notes thread](https://github.com/mousse-agent/mousse/pull/2321).
