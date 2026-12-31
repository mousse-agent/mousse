# Floating pill: UI mockups (issue #565)

Design only. Nothing here is product code. The plan built from it is [../../pill.md](../../pill.md).

**What is in the repository.** Only page 10, its styles and scripts, the fonts, the still faces and the build scripts.
Pages 00–06, the animated frame strips (about 6 MB) and the screenshots are not; links to them below go nowhere.
Screenshots of every state of page 10 are on issue #565. Without the strips page 10 shows still faces; the Rebuild
section bakes them.

**Decided after page 10 was drawn.** Where the page differs, these win:

| Page 10 | Decided |
|---|---|
| The bot is picked only in Settings › Pill. | A small arrow beside the face in the pill opens a list of bots. There is still one pill. |
| "Mousse" is built in, is not in the bots list and has no memory. | Mousse is a real bot in the bots list, made automatically. |
| The pill's bot writes meeting notes. | A built-in Meeting notes bot writes them. |
| A Quick chat is listed under No project with no mark. | The thread carries a "Quick chat" label. |
| Dictation: hold or tap the shortcut. | Tap only in the first version. |

The pages show how Mousse could work outside its main window, through a small floating pill with four modes:

- Quick chat
- Voice conversation
- Dictation into any app
- Meeting notes

Settings › Pill controls its look and its shortcuts.

Open any page in a browser straight from this folder. Everything works offline:

- Fonts: Geist and Geist Mono.
- Icons: Hugeicons, as the app draws them.
- Pets: frames baked from the shipped clay-mouse shader.

Each page has Dark/Light and Full motion/Reduced switches. The same choices work as URL parameters: `?theme=light&motion=reduced`.

**[10-pill.html](10-pill.html) is the current design.** Direction A, the clay bead, is settled. Page 10 changes three things:

- Quick chat is no longer a window.
- The pill belongs to a bot.
- Every part is drawn with the app's own components.

Pages 00–06 stay as they were, for comparison. Where they disagree with page 10, page 10 wins. Its section, [Page 10: the pill, one bot](#page-10-the-pill-one-bot), comes right after the Pages table. The sections after that describe pages 00–06.

## Pages

| Page | What it shows |
|---|---|
| **[10-pill.html](10-pill.html)** | **The current design.** The bead at rest, its signs, hover and More. Quick chat end to end, playing on a loop, with a reduced-motion version. Every Quick chat state: asking, replies, questions, approvals, errors, closing, reopening, Open in Mousse and the right edge. The pill with three bots. Voice, Dictation and Meeting notes, corrected. The revised Settings › Pill, including the no-bots case. |
| [00-directions.html](00-directions.html) | Three looks compared at rest, listening and speaking, in dark, in light, and at 2×: **A · Clay bead** (recommended), **B · Companion** and **C · Slim**. Includes the reduced-motion version of A. |
| [01-pill-basics.html](01-pill-basics.html) | Rest, hover and the More menu. Statuses while you are away: dozing, working, waiting for you, reply ready, recording. Keyboard use. Dragging, edges and tucking. Hiding, the tray and the macOS menu bar. The first run, and how the pill grows in both motion settings. |
| [02-quick-chat.html](02-quick-chat.html) | The panel: empty, picking agent and model, working, streaming, tool call and approval, opened in the main window. The collapsed pill while a chat is still working. Provider error, usage limit, agent signed out. |
| [03-voice.html](03-voice.html) | A full turn: starting, listening, hearing you, thinking, speaking, interrupted. Muted, ended, transcript. Reduced motion. No microphone, speech model missing, downloading. |
| [04-dictation.html](04-dictation.html) | Hold or tap the shortcut, live words, transcribing, typed, nothing heard. Typing blocked: macOS Accessibility, the Wayland Remote Desktop portal, and Wayland with no portal (falls back to the clipboard). Speech model missing. Reduced motion. |
| [05-meeting-notes.html](05-meeting-notes.html) | Start card, local and cloud. Recording, small, paused, its menu, a source dropping out, stopping. Transcribing, writing notes, notes ready, the notes chat. Errors: macOS audio permission, Linux monitor source, disk full, cancel, notes failed. Reduced motion. |
| [06-appearance.html](06-appearance.html) | **Settings › Pill**, built with the real Settings layout and controls. Every control works and changes a live, true-size pill on the right, drawn by the real shader in WebGL. Below it, a gallery of the choices at rest and in use. |

Every state has a short name and one line on when it appears and what comes next. Desktops are true size. The 2× copies are labelled.

Screenshots of every page in both themes are in [shots/](shots/), taken at 1.5×. Page 10 is shot one section at a time: `shots/10-<nn>-<section>-dark.png` and `-light.png`, plus [shots/10-overview.png](shots/10-overview.png). [shots/overview.png](shots/overview.png) is the older contact sheet for pages 00–06: the pill in its 20 main states, dark above and light below.

## Page 10: the pill, one bot

Dark on page 10 is Mousse Dark, the app's default dark theme. Pages 00–06 used the older Dark.

### What page 10 replaces

| Was | Now |
|---|---|
| Page 02's Quick chat panel: header, message list, scrolling transcript, composer. | No panel. The bead grows into a short composer, and each reply comes as a toast above it. |
| Page 06's pet customiser (character, colour, eyes, wearing, movement, Show a pet). | The face is the pill's bot's face, in that bot's Look. A bot's Look is changed in Chats, where bots are changed. |
| The agent and model picker (in the panel and in Settings › Pill › Quick chat). | Gone. Quick chat and Voice talk to the pill's bot. Models live only on the bot's Runs on. |
| Settings › Pill › Quick chat › Keep chats. | Gone. A Quick chat is a thread like any other. |
| Settings › Pill › Meeting notes › Notes written by. | Gone. The pill's bot writes the notes. |
| The "Pet only" shape. | Renamed "Face only". |

### How Quick chat works

There is no message list, no scrolling transcript and no header in the pill. The loop in section 02 plays it end to end:

1. **At rest.** The bot's face sits in a 40 px bead.
2. **Open.** Click the face or press Ctrl+Alt+Space. The bead grows into the bot composer, 360 px wide and 44 px high, and its edge light runs once. The placeholder is "Ask anything" for the default bot and "Message Inbox helper" for a bot of yours.
3. **Ask.** The composer grows taller, never wider: one line per line of text, up to seven lines (176 px). After that the field scrolls inside itself and the top line fades. Send fills with the accent once there is something to send.
4. **Working.** Enter sends and the field empties. A toast rises above the composer, showing your question and then the bot's typing row: three dots and "Working…" with its shimmer. The face takes its working pose and the Activity sticker, and Send becomes Stop.
5. **Reply.** The reply fills the toast a sentence at a time. Each sentence fades in over 320 ms, and there is no caret. Your question stays as the toast's first line. Copy and **Open in Mousse** sit under the reply.
6. **Reply in the pill.** You type the next question in the same composer, and the toast stays while you do.
7. **Next turn.** On Send, the old toast leaves to the side while the new one rises. Earlier replies are kept in the thread, not on screen.
8. **Close.** Press Esc or click the face. The conversation ends. Its thread stays in the threads sidebar under No project. Opening the pill again always starts a new Quick chat.

**How long a toast stays.** These rules follow the app's toast (`Toast.tsx`):

- A toast stays 8 s after the reply finishes (`TOAST_MS`).
- The timer stops while the pointer is on the toast or the toast has focus. The pill also stops it while the composer has focus.
- Clicking back into the composer brings back the last reply that timed out. A reply closed with × stays closed.
- A 72 px swipe dismisses a toast (`SWIPE_DISMISS_PX`). It leaves in 220 ms (`EXIT_MS`).
- One toast shows at a time. The app's stack of up to five is not used: with a composer under it, older replies would stack into a transcript.

**The other states** (sections 03–05):

- **A long reply.** The reply text stops at the toast's own 168 px (`toast.css`) and fades. The wheel scrolls it. Open in Mousse shows all of it, and Copy copies all of it.
- **A question or an approval.** The toast takes the attention tone and the bot ask buttons (Allow / Not now / Details, or the question's answers). It stays until answered. The app's question toasts leave after 20 s.
- **An error.** The toast takes the error tone, with **Try again**. It names the provider, never the model. The face takes its stuck pose.
- **Dismissing.** Click × in the toast's corner, where the time sits until hover, or swipe.
- **Closing while a reply is still running.** The thread keeps working, and the face wears the Activity sticker. The reply arrives later as a toast above the bead. The unread dot stays until you have seen it.
- **Open in Mousse.** The main window comes forward on the thread, under No project, and Quick chat closes in the pill. A bot's thread opens with its thread header; the default bot opens a plain thread.
- **At the right edge.** The face stays where it is and everything grows to its left: field, mic, Send, then the face. The toast lines up with the composer.

### How bot assignment works

- **Settings › Pill › Bot for the pill** picks one bot.
  - The list is the app's Select. It shows your bots, each with its face at 16 px, then a separator, then **Mousse**: "The default. Your default model, no memory."
  - With no bots yet, there is no select. The row says what the default is, offers **New bot**, and says "Make a bot in Chats to give the pill its own."
  - If the chosen bot is deleted, the pill goes back to the default.
- **The bead wears that bot's face, in its Look.** The bot's own states show in the face as they do in Chats:
  - working pose plus the Activity sticker;
  - "needs you" pose plus the amber dot;
  - paused pose with its "z" when the pill dozes;
  - the bot row's unread dot when a reply is ready.
- **Quick chat and Voice talk to that bot.** Dictation does not talk to it: it only turns speech into text. Meeting notes are written by the pill's bot, so the start card says "Written by Inbox helper".
- **More** starts with the bot's face and name. For a bot of yours it adds "Open Inbox helper's chat", which goes to the bot's one continuing chat in Chats.
- **The default bot, Mousse**, is the pill's original purple mouse with headphones. It is built in and not in your bots list. It answers on your default model as a plain No project thread and keeps no memory between Quick chats.
- Section 06 shows the pill with Mousse, Inbox helper (teal, glasses) and Sous-chef (an orange Mousse goblet with a chef's hat).

### The bot tension

Today a bot talks and works in three places (`docs/bots.md`):

- **Its one continuing bot chat**: `bot_messages` in `bots.db` ("The bot chat").
- **Threads it owns**, for work and subagents. These are hidden: they are in no thread list or search ("Hidden"). Ordinary sends to them are refused (`bot_thread_read_only`).
- **Threads it starts** with `thread_create` ("A thread it starts"). These are the owner's ordinary threads. They can show in the sidebar, with "Started by" naming the bot (`startedByBot`). But they run on a model the bot names or the profile's default, never the bot's own Runs on, and the agent answering in them is not the bot.

The **bot journal** is the complete record of what a bot did and was told. The bot's memory, chat summary and search are built from it (GLOSSARY).

Page 10 asks for each Quick chat to be a **fresh No project thread, shown in the threads sidebar**. With a bot behind the pill, that meets those rules head on:

- **The bot's chat.** A Quick chat is not in the bot chat. The bot chat stays one conversation, and Quick chats sit beside it as separate threads.
- **Memory.** Memory is built from the journal. A Quick chat left out of the journal is forgotten: ask Inbox helper something in the pill, and its chat will not know about it.
- **The journal.** The journal promises every message. A bot talking outside it breaks that promise, and with it the owner's way to see and forget what the bot was told.

**Recommendation: A, a Quick chat is a bot thread that is listed.**

- Each Quick chat is a new thread owned by the bot, on its own lane. It is listed under No project in the threads sidebar, with the bot's face and the "Started by" line that bot-started threads already have.
- It opens with the bot's thread header.
- It is written to the bot's journal, marked as a Quick chat, so memory, the chat summary and search include it.
- The bot chat gets one chip per Quick chat ("Quick chat from the pill · Urgent mail this morning") that opens it.

This keeps every promise: each Quick chat is fresh, it is listed, it really is the bot answering (with its Runs on, instructions, permissions and memory), and the journal stays complete. It changes three bot rules, which need their own design before anyone builds this:

- bot threads are hidden from thread lists;
- `bot_thread_read_only`, since the owner sends to this thread from the pill and from the main window;
- the bot thread view in the main window.

Alternatives, not recommended:

- **B. A thread the bot starts**: an ordinary No project thread, "Started by Inbox helper", as `thread_create` makes today. This needs no rule changes. But after its first message, "talks to that bot" is no longer true: the agent answering is not the bot, so there are no instructions, memory, permissions or Runs on, and the face misleads.
- **C. Quick chat goes into the bot's continuing chat.** This needs no rule changes and keeps memory. But nothing is fresh and nothing is listed in the sidebar: "reopening fresh" would only clear the pill.

The default bot, Mousse, has no tension. Its Quick chats are plain No project threads on your default model, with no journal.

### Design language: each part and where it comes from

Sizes, radii, type, colours, shadows and motion were copied from `origin/master` (`7a3d80e49`, 29 Nov 2026). Files are under `src/renderer/` unless the path says otherwise.

| Pill part | App component | File | Where the pill differs |
|---|---|---|---|
| Bead and Quick chat composer: surface, top glint, sheen | Bot composer | `styles/bots.css:800–819` (`components/bots/BotChatView.tsx`) | The drop shadow is the toast's, because the pill floats over other apps. At rest it is a 40 px circle. |
| Edge ring | Specular ring | `styles/specular.css` | – |
| Composer field: 14.5/22 px, padding 11, 44 px up to 176 px | Bot composer input | `styles/bots.css:815–818` | Left padding 10 px instead of 18, because the face sits there. |
| Send, Stop, mic, Mute, End | `composer-action-btn`, `composer-stop-btn`, `composer-dictate-btn`: 30 px circles; Send lit with the accent | `components/ComposerFooter.tsx`; `styles/polish.css:720–785, 1030` | – |
| Recorder: red dot, time, wave, Cancel, Done, "Transcribing…" | Composer recorder | `components/ComposerFooter.tsx`; `styles/app.css:1548–1597`; `speech/SpeechHistoryWave.tsx` | – |
| Your voice | Soft bars under a drifting light | `pill/PillVoiceWave.tsx`, `pill/voiceLight.ts` | New in the pill. |
| The bot's voice | The same bars, accent | `pill/PillVoiceWave.tsx`, `pill/voiceLight.ts` | Shown in the capsule instead of the thread. |
| Reply toast | Toast: surface, tones, time and × corner, Copy, 168 px text cap, swipe | `components/ui/Toast.tsx`; `styles/toast.css` | 360 px wide (the app's toast is 272). One at a time, no stack. Your question is the first line; the reply is 14 px. Open in Mousse is added to the tools row. |
| Working, Thinking | Bot typing row with its shimmer | `styles/bots.css:232–239`; `BotChatView.tsx:795` | Inside a toast instead of the chat. |
| Question and approval | Bot ask buttons and ask look | `styles/bots.css:191–192, 246` (`BotAskReplies.tsx`, `BotQuestionReplies.tsx`, `BotActionCard.tsx`) | Inside an attention-tone toast. It stays until answered. |
| Error | Error-tone toast with an action | `components/ui/Toast.tsx` | – |
| Unread dot | Bot row unread dot | `styles/bots.css` (`ChatsSidebar.tsx`) | A 2 px ring of the pill surface. |
| Waiting-for-you dot | The bot row's "needs" tone | `styles/bots.css:19` | The colour is the app's. The dot itself (7 px with a 3 px halo) borrows the recorder dot's shape, because the app has no amber dot on a face. |
| Activity sticker | Bot sticker | `styles/bots.css:56–58` (`components/bots/BotPresence.tsx`) | – |
| Face, poses, sleep "z" | Bot face | `components/bots/face/BotFace.tsx`, `BotFaceSleepMark.tsx` | Baked frames here; the live shader in the product. |
| Tooltips | App tooltip | `components/AppTooltip.tsx`; `.app-tooltip` in `styles/polish.css` | – |
| More menu | Threads context menu | `components/ThreadsContextMenu.tsx`; `styles/threads-sidebar.css:1075–1114` | A heading row with the bot's face and name. |
| Key caps | Shortcut key caps | `.shortcut-kbd` in `styles/settings.css:1722`; `kbd` in `styles/global.css:481` | – |
| Settings rows, Switch, Segmented, Select, slider | Settings controls | `components/settings/SettingsRow.tsx:213`; `styles/settings.css:1437`; `components/ui/Select.tsx`; `styles/select.css` | – |
| Start card buttons | Button and primary button | `--btn-primary-*` in `styles/polish.css:94` | – |
| Transcribing progress | Context ring | `ComposerContextRing` in `components/ComposerFooter.tsx` | Used for progress, with a percentage. |
| Bot faces in the Select | The Threads filter's bot face: 16 px, head view | `components/sidebar/ThreadFilterBar.tsx:48` | – |
| Open in Mousse | Bot thread header; threads sidebar | `components/bots/BotThreadHeader.tsx`; `components/ThreadsSidebar.tsx` | – |

**Gaps: what the pill needs that the app does not have**

1. A toast with a question line above the reply, and a second tool (Open in Mousse) beside Copy.
2. A toast that stays until answered. The app's question toasts leave after 20 s (`lib/threadToasts.ts:21`).
3. A toast whose timer also stops while another element, the composer, has focus. The app stops it only on hover or focus of the stack, or with the window in the background.
4. Replacing one toast with the next (old out sideways, new in) instead of stacking.
5. A bot composer with a face in its left slot and no message list.
6. A face in a 40 px bead with its signs at the corner. Today faces appear in rows and chats, not as a stand-alone control.
7. A progress ring with a percentage.
8. A bot thread listed in the threads sidebar. Bot threads are hidden today (see the bot tension above).
9. A built-in default bot face with no bot behind it.

**Fixed against pages 00–06**

- Buttons are the composer's 30 px circles, not 28 px. The recorder's Cancel is a plain composer icon button.
- The Quick chat composer is the bot composer: 44 px, radius 23, 14.5 px text.
- Thinking is the bot typing row with its shimmer, not a separate shimmer line.
- Voice chat has one wave for both: soft bars under a light that drifts over the pill (`pill/voiceLight.ts`). Hearing you, the bars take the text colour and the light is warm. Speaking, they take the accent and the light is cool. Dictation keeps the composer's recording wave.
- Done is the recorder's filled circle with a check.
- More is the threads context menu, with the app's key caps.
- Replies are the app's toast, not a custom preview card.
- Page 06's see-through labels (0%, 35%, 60%) sat on the pills. They now sit under them.

### Settings › Pill on page 10

- A new **Bot** group at the top holds **Bot for the pill** (see How bot assignment works).
- The **Pet** group is gone, and so are the Quick chat group's agent, model and Keep chats rows.
- **Show words while dictating** now sits in its own **Dictation** group.
- **Meeting notes** loses "Notes written by" and says "The pill's bot writes the notes."
- On screen, Look and Shortcuts are unchanged, except that the shape "Pet only" is now "Face only".

### Open questions for page 10

1. **Several pills, one per bot?** Page 10 designs one pill. Several would need their own placement, shortcuts and a way to tell them apart at 40 px.
2. **The bot tension.** Is A right, and who designs the three bot rule changes it needs?
3. **The default bot.** Should Mousse stay a face with no bot behind it, or become a real built-in bot with a journal?
4. **Meeting notes.** Should the pill's bot write them, or should the start card offer a choice of bot?
5. **Questions and approvals in a toast** stay until answered. Is that right for the pill, given that the app's own question toasts leave after 20 s?
6. **People who want no face.** The pet switch is gone. Is "Face only" plus see-through enough, or is a plain-mark option needed?
7. **Mousse Dark versus the old Dark.** Pages 00–06 used the old Dark. Page 10 uses Mousse Dark, which is closer to the app today.

## Recommendation: A · Clay bead (pages 00–06)

At rest the pill is a 40 px round bead in the app's floating-menu material: raised surface, top light, hairline ring and soft drop shadow. The pet's head sits in the bead, with its ears rising over the edge. In use, the bead grows into a 40 px capsule. The capsule grows to the right, or to the left when the pill rests at the right edge. It holds the pet, then the live part (a wave, words or a status), then up to two 28 px buttons.

Why A:

- **Smallest at rest.** It is one 40 px circle above other windows. B, the whole standing mouse, is about 64 px and covers more of the window behind it. C is smaller but anonymous.
- **One layout in every mode.** The pet always comes first, then the live part, then the buttons. Your eye learns one place for the words, the wave and Stop, across chat, voice, dictation and recording.
- **Looks like Mousse on any wallpaper.** It uses the app's own menu material and tokens, so it does not look pasted on.
- **Keeps the character without the cost.** The clay mouse from bots carries the status through its pose (thinking, speaking, waiting for you), so the pill needs no extra text at rest. With pets off, the Mousse mark takes the pet's place and nothing else changes. B has nothing left to show without a pet.
- B stays available as the **Pet only** shape in Settings for people who want the whole mouse. C was dropped: nothing to look at, and nowhere for the pet to live.

## Decisions, and why

**How you reach each mode**

- **Clicking the pet opens Quick chat.** It is the most common action, so it takes one click with no menu.
- **Hover shows Voice and More.** Voice is one more click away. More lists every mode with its shortcut, then Hide pill and Pill settings.
- **Dictate has no button.** It lives on its shortcut, because you are already typing somewhere when you want it.
- **Meeting notes is behind More, written "Meeting notes…".** The ellipsis says it asks first. It never starts from a single click.
- **Default shortcuts:**
  - Quick chat: Ctrl+Alt+Space
  - Voice: Ctrl+Alt+V
  - Dictate: Ctrl+Shift+Space. This is the same chord as in-app dictation (Mod+Shift+Space), so one shortcut works everywhere.
  - Show or hide the pill: Ctrl+Alt+P
  - Meeting notes: no shortcut by default.

  The shortcut recorder needs a modifier and handles Esc. When a new chord conflicts with an existing one, it moves the chord and says so.

**What the pill shows and where**

- **The panel and cards grow out of the pill toward the free side.** Quick chat, the start card and errors open upward, or downward near the top edge. Near the right edge the capsule grows left, so the pet never moves under the pointer. Dragged past an edge, the pill tucks half away and a badge still shows.
- **Status at rest is the pet's pose plus one small dot.** The dot is accent for "reply ready", amber for "waiting for you" and red while recording. The pill stays 40 px. Nothing slides in uninvited, except a 6-second preview when a reply lands.
- **One wave for voice chat.** Your voice and the agent's move the same soft bars, under a small light that drifts over the pill. In reduced motion the light stands still and only the bars follow the voice. Dictation uses the composer's recording wave.

**Quick chat, voice and dictation**

- **Quick chat is a normal thread under No project.** It is listed in the sidebar and opens in the main window from the panel's header. Agent and model start from Settings › Pill and can change per chat. Collapsing the panel never stops the agent.
- **Voice conversation is saved as a chat under No project**, one message per turn, so nothing said is lost.
  - Your turn ends after about 0.8 s of quiet.
  - Talking over the agent stops its voice at once. The part it did not say is struck out in the transcript.
  - End, or Ctrl+Alt+V again, stops both listening and speaking.
- **Dictation inserts once, at the finish**, in one piece. A slow app never receives half a sentence, and Undo removes exactly what was typed. Live words in the pill are optional ("Show words while dictating"). When the system will not let Mousse type, the words go on the clipboard and the pill names the exact permission and opens its setting.

**Meeting notes**

- **Recording never starts by itself.** Not from a calendar, not when a call app opens, not from the shortcut alone. Every recording begins with the start card and Start recording.
- **While recording, it is always visible.** The pill shows a red dot, the time and a red edge. The tray icon gets a red dot too. Hide pill and See-through are turned off while recording. The "small" form while presenting still shows the dot and the time.
- **Stop needs no confirmation**, because nothing is lost. **Cancel asks first**, because it deletes the recording.
- **Audio stays on this computer** unless Settings › Speech uses a cloud speech model. In that case the start card turns amber and names the company, before you start. The notes are written by the chosen agent from the transcript only.
- **The notes are a new chat under No project.** It holds the summary, decisions and action items, with the transcript attached. By default the audio file is deleted after 7 days.

**Settings and appearance**

- **One new Settings page, Pill**, under App between Speech and Shortcuts. It has these groups: On screen, Look, Pet, Shortcuts, Quick chat, Meeting notes.
- **Look options:**
  - Size: S, M or L, which is 32, 40 or 48 px tall.
  - Shape: Round, Soft square, or Pet only.
  - Colour: Theme, Ink, Paper or Tinted.
  - See-through at rest: 0–70%. The capsule fades fully and the pet fades about 0.6 as much, so it stays findable. The pill turns solid on hover, while in use, when it needs you, and always while recording.
- **The pet reuses the bot Look picker:** character, 8 colours, 8 eye shapes, eye colour and 12 accessories, plus Movement (Lively, Calm or Still). It is the same picker and the same shader as bots, with no new mascot art. Reduce motion on the computer selects Still.
- **The pill is off until you turn it on.** You turn it on from a one-time card in the main window, or in Settings. The first time it appears it sits bottom right, the pet waves, and one card explains it.

## Naming

- **"Quick chat", not "Side chat".** The issue calls these "side chats", but [docs/GLOSSARY.md](../../../GLOSSARY.md) already defines **Side chat** as a fork of a thread inside its Side chats panel. That is a different thing: hidden from the thread list, in the thread's checkout. The pill's chat needs its own word. Proposed glossary entry: *Quick chat: a chat started from the pill; a thread under No project, listed and opened like any other.*
- **"Waiting for you", not "Needs you".** The glossary uses **Needs you** for the Inbox's queue of what automations wait on. The pill's state for "the agent asks a question or an approval" is called *Waiting for you* on every page.
- **"Pet" in the pill's settings, "Look" for its face.** The pet is drawn with a bot's **Look** (glossary term). It is not a bot and has no job, so it gets its own name.

## Open questions

1. **Should the pill be on by default?** The mockups keep it off until turned on, with a one-time card in the main window. On by default would find more users, but drops a window on the desktop without asking.
2. **Should dictation feedback appear near the text caret instead of at the pill?** Not designed. It is hard to do well on every platform. Wayland gives no caret position.
3. **Shortcut defaults.**
   - macOS uses ⌃Space for input sources and Spotlight variants nearby.
   - GNOME and KDE reserve some Ctrl+Alt chords.
   - Ctrl+Shift+Space clashes with some IDEs.

   The defaults likely need checking per platform, and need a first-run conflict check.
4. **Consent for meeting recording.** Mousse never tells the others on the call. The mockups say so only in a caption, not on the start card. Some places require every party's consent. Should the start card carry a line about telling the others, or should Mousse show a one-time legal note?
5. **Voice turn-end timing.** Is about 0.8 s of quiet right? Should Settings › Speech expose it?
6. **Is "Show words while dictating" worth a setting**, or should the pill always show the wave?
7. **Default for keeping meeting audio**: 7 days, until the chat is deleted, or never kept?
8. **Should the pill hide during screen sharing?** `setContentProtection` hides a window from capture on macOS and Windows. Whether it holds against ScreenCaptureKit capture is unverified. The red recording edge should probably stay visible to you regardless.
9. **After granting System Audio Recording on macOS mid-meeting**, can computer audio join the running recording, or only the next one? This depends on whether a process tap can be recreated without restarting. Unverified.

## Platform limits

**Verified** means checked for this design:

- against the Electron typings in this repo (Electron 43.2.0, `node_modules/electron/electron.d.ts`);
- against the app's code on `origin/master` at `1d7c05f0c` (29 Nov 2026);
- or against the sources named.

**Assumed** means from general platform knowledge, not re-checked.

**What the app has today**

- *Verified:* `origin/master` has no global shortcuts (`globalShortcut`), no portal use, no typing into other apps, and no system-audio capture. All four are new work.

**Always on top and window position**

- *Verified:* `setAlwaysOnTop(flag, level)` exists with levels such as `floating`, `pop-up-menu` and `screen-saver`.
- *Verified:* on Wayland, Electron's `setPosition` and `center` are not supported, `getPosition` returns 0,0, and resizing "may not work". So on Wayland the pill **cannot be placed or remembered by Mousse**. The compositor decides where it opens. Edge tucking and "comes back where it was" are X11, macOS and Windows behaviour only.
- *Assumed:* staying on top on Wayland is also up to the compositor. Some honour it; GNOME mostly does not without an extension.

**Global shortcuts**

- *Verified* ([electron/electron#45171](https://github.com/electron/electron/pull/45171), [#52228](https://github.com/electron/electron/pull/52228), [#51875](https://github.com/electron/electron/issues/51875)):
  - On Wayland, shortcuts work only through the XDG GlobalShortcuts portal, with `--enable-features=GlobalShortcutsPortal` and native Wayland (Ozone).
  - The desktop asks the user once, which is the note on Settings › Pill's Shortcuts group.
  - Electron 43.2.0 enables the GNOME trigger fix by default.
  - GNOME 50 / xdg-desktop-portal ≥ 1.20 registration was reported broken until Electron 44.
- *Verified:* `register()` fails silently when another app owns the chord. That is why the recorder warns about conflicts.
- *Assumed:* the portal reports a key press but not a key release. If so, **hold-to-talk may not be possible on Wayland**, and only tap-to-toggle would work there.

**Typing into other apps**

- *Verified:* `systemPreferences.isTrustedAccessibilityClient(prompt)` exists (macOS). That is the Accessibility card on page 04.
- *Assumed:*
  - macOS needs Accessibility permission to post key events.
  - Windows uses SendInput and cannot type into apps running as administrator.
  - X11 uses XTest.
  - Wayland needs the Remote Desktop portal (the desktop's "Allow remote interaction?" dialog on page 04) or a virtual-keyboard protocol the compositor may not offer. Without either, the clipboard is the honest fallback.
- None of this is in Electron itself, so it needs native code or a helper.

**Recording computer audio**

- *Verified:* Electron's `audio: 'loopback'` for screen capture is "currently only supported on Windows" (43.2.0 typings).
- *Verified* (third-party sources, not Apple's docs: [SystemAudioTap](https://github.com/heykadirhan/SystemAudioTap), [bartune#213](https://github.com/TrigrD3/bartune/issues/213), [Notey guide](https://noteymeet.com/guides/record-system-audio-mac)):
  - macOS 14.2+ Core Audio process taps need only **System Audio Recording**, in Privacy & Security › Screen & System Audio Recording.
  - macOS asks by itself the first time.
  - There is no public API to check whether access was granted, and a refusal gives silence rather than an error.

  That is why page 05 shows the permission card after 10 seconds of exact silence, not up front.
- *Assumed:*
  - macOS 13–14.1 would need ScreenCaptureKit and the broader Screen Recording permission.
  - Linux records the PipeWire or PulseAudio monitor of the output device.
  - Windows can use WASAPI loopback.
  - Any of these needs native code beyond Electron, except Windows.

**Other**

- *Assumed:* Wayland gives no caret position (open question 2), and no global pointer position for hover effects outside the pill window.
- *Not checked:* mixed-DPI multi-monitor behaviour while dragging between screens.

## Gaps (not designed here)

- Dictation feedback at the caret (open question 2).
- Windows-specific permission and error dialogs. Only macOS and Linux system dialogs are drawn.
- Multi-monitor rules beyond "remembers its screen, else same corner of the main screen", including mixed DPI.
- Attachments, files and images in Quick chat. Its composer has the microphone and the model picker only.
- A pill on a second computer, or controlled from the phone app.
- Picking the agent for a voice conversation from the pill. It uses the Quick chat default.
- The "Working" pose's laptop is cropped by the bead in head view. The orbit arc around the bead carries the "working" meaning instead. Baking a head-view working pose that keeps the laptop visible would be better.

## How it was checked

- Every page was rendered in dark and light (`shots/`), and every slice was looked at.
- Problems found that way were fixed and re-shot. Examples: labels behind the pill, wrapped window titles, a clipped composer, captions unreadable on white windows, a see-through demo that barely changed, an inconsistent menu.
- Reduced motion was checked through the reduced rows on each page, plus full-page reduced renders of 01 and 06 (not kept in `shots/`).
- Page 06 was driven through its controls over CDP: modes, colour, size, shape, pet look, see-through and words off. Nothing threw a script error.
- No screenshot run reported a script error.
- What was not checked: real platform behaviour. Nothing here ran as an app window.

**Page 10**

- Each of its eleven sections, plus the overview, was shot in dark and light at 1.5×. Every shot was looked at, and the problems found were fixed and re-shot. Examples:
  - 2× copies overlapping the desks;
  - a long question cut at the bottom;
  - a ghost toast muddling the next one;
  - a More menu and a start card clipped by their frames;
  - the select list covering its own trigger;
  - an Esc key cap cut by the frame edge;
  - sections taller than 1400 px.
- The loop was run with `?motion=reduced` over CDP for about 35 s. It went through every step (open, ask, working, reply, next turn, close, rest) and back to the start, with no script errors. Under reduced motion, toasts enter and leave in 0.01 s, as the app's toasts do (`toast.css:513`). There is no shot of it in `shots/`, because shots freeze the loop at step 6.
- Every size, radius, colour and timing named in the component table was read from `origin/master` at `7a3d80e49`. This local checkout is 20 commits behind it.
- What was not checked: hover and focus states in motion (they are drawn as stills), the swipe, a pill on a real desktop, and the bot rule changes, which are only described.

## Rebuild

Run these from `docs/plans/mockups/pill-ui` unless noted. They need the repo's `node_modules`, plus Chrome or Chromium with a GPU for the pet bake and the 06 live preview. They do not use SwiftShader.

```sh
# 1. Pet renderer: the shipped shader (src/renderer/components/bots/face) plus the pill's poses
#    (source/pet/pillPoses.ts). Run from the repo root:
node_modules/.bin/esbuild docs/plans/mockups/pill-ui/source/pet/entry.ts --bundle --format=iife --minify \
  --target=es2020 --outfile=docs/plans/mockups/pill-ui/assets/pet-live.js --log-level=warning

# 2. Bake the pet frame strips and assets/pets.css (GPU headless Chrome)
node source/bake-pets.mjs

# 3. Icons: the app's Hugeicons set plus a few extras → assets/icons.js
node source/icons.mjs

# 4. Screenshots → shots/<page>-<theme>.png
node source/shoot.mjs --theme dark,light --dpr 1.5            # all pages
node source/shoot.mjs 03-voice --theme light --motion reduced  # one page, reduced motion

# 5. Contact sheet → shots/overview.png
node source/shoot.mjs source/overview --theme dark --dpr 2 && mv shots/overview-dark.png shots/overview.png

# Page 10
# 6. Bake the faces of the example bots (Inbox helper, Sous-chef) → assets/bots/, assets/bots.css
node source/bake-bots.mjs

# 7. Shoot page 10 one section at a time → shots/10-<nn>-<section>-<theme>.png and shots/10-overview.png
node source/shoot-sections.mjs                      # every section, dark and light
node source/shoot-sections.mjs --only 05-ending     # one section
```

| File | Role |
|---|---|
| `assets/pill.css`, `assets/pill.js` | Tokens copied from the app, the pill, panels, fake desktops, waves, theme and motion switches |
| `assets/pets/`, `assets/pets.css` | Baked pet strips, one class per state, plus still frames for reduced motion |
| `assets/pet-live.js` | The live shader bundle used by page 06 |
| `assets/fonts/` | Geist and Geist Mono (OFL) |
| `source/cdp.mjs` | Minimal headless-Chrome driver used by the bake and shoot scripts |
| `source/overview.html` | Contact sheet page |
| `assets/pill10.css` | Page 10 only: the pill rebuilt from the app's components (see the component table) |
| `assets/bots/`, `assets/bots.css` | Baked faces of the example bots, `pet-inbox-<state>` and `pet-chef-<state>`. The default bot uses `assets/pets/`. |
| `source/bake-bots.mjs` | Bakes the example bots' faces with the same shader and timing as `bake-pets.mjs` |
| `source/shoot-sections.mjs` | Shoots each `[data-shot]` section of page 10 |
