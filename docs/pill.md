# The pill

The pill is a small desktop window that floats above other apps. Use it to ask a bot a quick question, talk back and forth, dictate into another app or record a meeting for notes. It stays available while Mousse is running, even with its main window minimized or closed.

## Turn on the pill

Open **Settings › Pill** and turn on **Show the pill**. It starts off by default. Drag the outer ring around the bead to move it. Mousse remembers the position for each display layout and keeps the bead on a visible screen. Settings also controls the size, opacity at rest and how long a finished reply toast stays on screen. The default is eight seconds.

The **bead** shows one bot's face. Hover to see the controls, or use the arrow beside the face to pick a bot from this profile on this computer. You can also set **Bot for the pill** in Settings. The built-in Mousse bot is the default and takes over if the chosen bot is deleted.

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

Quick chat and Meeting notes are ordinary threads **answered as a bot**. The thread keeps its own tools and permissions. When a turn can use the bot, it gets the bot's current name, role and kept memories as read-only context. A device outside the bot's Reach sees an ordinary thread without the bot label or that context. The bot's own chat is separate.

## Voice chat

- **In the pill**, use the **Voice chat** hover button or shortcut while the pill is visible. The bar opens without requesting typing focus. The first spoken message starts or resumes a Quick chat with the pill's bot.
- **In the main window**, use **Voice chat** in the Send slot of an existing thread or bot chat with an empty composer and no run in progress. If a speech model is missing, choose one in the picker and start Voice chat again. The pill instead shows a notice with **Open Mousse**.

Voice chat uses the dictation model and read-aloud voice selected on this computer in **Settings › Speech**. Local transcription can show words as you speak. With a provider dictation model, the recording is sent for transcription at the end of the spoken turn. A pause of 0.8 seconds sends the message by default. Set the pause from 0.5 to 1.5 seconds in **Settings › Pill**, or use **Send now**.

The reply is spoken as it streams. Tap the wave to stop playback while the run carries on. **Interrupt by voice** is off by default. Turn it on in **Settings › Pill** to stop playback by speaking over it. **Mute** pauses listening and **End** leaves the conversation in the thread or bot chat. Esc ends the session when the surface has keyboard focus. Switching conversations ends composer voice chat. In the pill, the shortcut also ends voice chat, as does hiding the pill.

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

Choose **More › Meeting notes…** or the desktop shortcut. The start card shows the sources, where speech is turned into text and a reminder to tell the others you're recording. Audio capture begins only when you press **Start recording**. Choose a dictation model in **Settings › Speech** if the card asks for one.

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

Enabling the pill adds **Mousse**, the helper for quick questions, to Chats. Finishing the first meeting adds **Meeting notes**. This bot writes the notes regardless of which face the pill shows.

Both start with Reach limited to this computer, an empty bot chat and unpicked models. Creating one makes no model call and approves no grant. The owner's first message in the bot's own chat approves the starter grant. The bots keep their built-in identity if renamed. You can change their look, prompt and models or pause them. About shows **Built in**, and the daemon refuses deletion. See [Bots](bots.md#built-in-bot).
