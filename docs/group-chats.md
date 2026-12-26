# Group channels in desktop Chats

## Groups are hidden for now

Groups stay out of sight until their first release is complete
([the plan](plans/groups-where-teams-work.md), section 2). Nightly and stable builds don't have them. To see them,
build with the switch on:

```sh
VITE_MOUSSE_GROUPS_PREVIEW=1 npm run dev                   # development, in this checkout's own home
VITE_MOUSSE_GROUPS_PREVIEW=1 npm run dist:linux            # an app for the team; dist:win and dist:mac take it too
```

- Only `1` turns it on. It is an environment variable of the build, not of the running app, and not read from a `.env`
  file. The phone app takes the same name.
- One value is built into the app and the service (`scripts/groups-preview.mjs`, read as `GROUPS_PREVIEW` in
  `src/shared/groupsPreview.ts`). Restart the service after changing it: a window and a service from different builds
  don't agree.
- Off, the Chats sidebar has no Groups, and Settings, its search and the bots' settings tools don't name the Group
  notification setting. The changelog and "What's new" leave out what is about Groups. No window lists, reads or watches a Group, so there are no notifications either. The service
  answers for no Group bot and doesn't ask Plus for Groups. If a bot was answering a Group mention or had one waiting,
  it keeps the request on hold (`BotEngine.groupTurnHeld`). Its private chats and reminders still work. When Groups
  are back on, the usual restart rules apply, so the bot may answer an old mention.
  In any build, a bot's **Resume** after a usage limit answers only its own chat again, never a Group mention.
- Off, nothing saved is removed: Groups, bot bindings, notes, replies that wait and half-made Groups are there again
  in a build with the switch on. Two things go on as before, on this computer only: kept messages are deleted when
  their time is over, and signing out of Mousse ID takes that account's Groups off this computer.
- A test sees what people get, so Groups are off in it. One that is about Groups in the window, or runs a bot's Group turn, mocks
  `src/shared/groupsPreview`, as `tests/renderer/groupsWorkspace.test.ts` does.

`CHANGELOG.md` itself keeps every line, and a build with the switch on shows them all. Write the feature with a capital
there ("a Group", "Groups"): that is how a line is known to be about it (`changeWithoutGroups` in
`scripts/groups-preview.mjs`). A line that is also about something else needs its wording without Groups in that file, or
it is left out whole.

The rest of this page describes a build with the switch on.

## Opening a channel

Open **Chats** in a profile already enrolled in a Group. Expand its name under
**Groups** and select a channel. The name and info buttons open the Group and
channel details. **Refresh Groups** reloads membership, channels and unread counts.

The desktop checks for Group support when Chats first appears. The client must
support all five operations (`groups.list`, `groups.info`, `groups.channels.info`,
`groups.open` and `groups.send`). Bots stay available without enrollment.
Enrollment, invitations, Group settings changes and bot commands are outside
this adapter.

## Groups on several private servers

One desktop profile can hold Groups on several private servers. Keep the first server in the existing fields of
`groups/profile.json`. Put additional servers in `servers`, each with its own `address`, `serverKey`, `spki`, `ca`
(the name of its DER certificate file in that folder) and `groups`. Each provisioned Group needs its own key file.
The client remembers the server for each Group across restarts. Changing the list of servers does not move a Group.

When the app lists your devices in a private Group, it asks for the server key fingerprint too. An add request
on another device can name that server in `server`. It must do so if the new device knows more than one private
server. Hosted Groups use Mousse ID instead. Invitations stay available in a mixed profile, but a Group on a
loopback address still cannot issue a link.

## Groups from your other devices

- Plus says which Groups an account has, and lets another device of the account in only while
  `PLUS_SPACES_AUTO_BIND_DEVICES` is on there. Without that, nothing here shows them.
- Plus tells each signed-in computer when the account's Groups changed: the networking helper keeps one stream open and
  passes on a number (`plus.groups`). MMS lists the Groups once for each new number (`ManagedHosted.heardFromPlus`), and
  has the windows read theirs when one was added or removed. The number also moves while a computer is away, so it lists
  once when it is back, and not at all when nothing changed.
- Plus does not know a Group's name: only the Group's server tells it, to a device it let in. So once Plus listed a Group
  for this sign-in, MMS joins it with this device in the background (`ManagedHosted.joinListed`), with the same
  `groups.info` that opening it does. It marks nothing as read. The device then shows under **Your devices** in that Group.
- They are joined one after another, each once for each word from Plus. After a server that does not answer,
  the others wait until Plus says something or a window comes back a minute later. A Group made here, asked for by an
  invitation, or just left is never joined this way: another key could take the place of its own.
- Until its name is read, or when this device is refused, a Group is called "Group from another device". The name the
  client makes up from the Space's id never leaves MMS.
- While the list is right, nothing asks on a timer. A list that failed is tried again after growing pauses of 1 second up
  to a minute (`groupRetry`), until it works or the account signs out. A word from Plus, or a window that opens or comes
  back to the front, ends the pause. After a refusal that asking again can't change (`LIST_REFUSED`), only those ask.
- Without the stream (an older Plus or helper, or no connection) Groups are listed when a window opens or comes back, and
  tried again in the same way when that fails. A device that made, joined, left or deleted a Group also tells the
  connected devices of its Mousse ID (`ListsState.groups`, `GroupsMark`), and they ask Plus. That word is random, names
  no Group and gives no access.

## Reading and sending

- A channel opened for the first time shows the latest page of up to 12 messages.
  Opened again, also after a restart, it shows the messages this computer kept at
  once and reads only what came after them. The composer opens once the server
  answered. A channel keeps up to 240 messages. Older history cannot be requested
  through this interface.
- A channel keeps itself up to date; there is nothing to press. Live updates (`groups.watch`) bring new messages in
  every channel of the Group, however many there are, and nothing is read on a timer. When they stop, only the
  connection is tried again, with growing pauses of up to 30 seconds. Once it is back, what came meanwhile is read
  once: new messages, how far the Group was read elsewhere, its details if its revision changed, and its unread counts
  if another of its channels has new messages. After access was refused twice within a minute, Mousse waits until the
  list of Groups changes or the window comes back.
- MMS keeps what it saw last of each watched Group. With a client that offers `groups.watch.resume` it goes on from
  there when it renews a pass or adds a new channel, so nothing in between is missed. An older client watches the first
  8 channels; the others are read when they are opened and when the window comes back.
- A server without `watch-resume` takes 8 channels in a watch, and 8 watches from everyone together, so a Group with more
  can't be live as a whole there. The channel on screen always is: opening another one moves the watch to it. The others
  are marked in the list as not live until the server is updated (`notLive`). Its restart ends the watch, and the next
  one covers them all.
- A window also watches the listed Groups it does not show (`src/renderer/stores/otherGroups.ts`), one after another and
  after the one on screen. Each word about one has its unread counts read once.
- A Group bot reads its mentions when a message arrives, and once whenever its watch starts. An open ownership offer is
  looked at when a message arrives, and once when its time is over.
- A read of messages, details or unread counts that failed is owed. When the failure passes with time (a busy server, a
  lost connection), it is done again after growing pauses of up to a minute (`src/renderer/stores/groupReads.ts`),
  and never before the wait the server asked for. A refusal is not repeated by time. Both are done again at the next
  word: the service says that it may work now (`GroupService.mayWorkNow`), the live connection is back, the list of
  Groups changed, the person comes back to the window, or presses **Retry**. The service says so once when its client
  runs again, a request slot is free, a live connection to that Group was made, or Plus answered. When a read fails
  although the live connection seems to work, that connection is made again once.
- A broken connection is tried again with growing pauses too: the client process, and the live connection to a Group.
- Reading a channel marks it as read. While nobody can see the window it reads none, and says so (`groups.away`), so that
  a read of it that still waits in the service is not sent either. It reads once when it shows again. A page says it as
  it starts too: one that was loaded again keeps the connection on which the page before said that it was hidden.
- A new message shows a system notification with its Group, channel, writer and first words (`GroupAlerts` in
  `src/main/notifications/groupAlerts.ts`). It follows the live updates of the windows, so there is none while no window
  is open, and none for what came before. Its text is read with `groups.history`, which marks nothing as read. There is
  none for your own messages, a muted channel (also when muted here while the message is being read), one you already read on any device, or the channel on screen in a focused
  window. **Settings → General → Group messages** switches them all off. A window whose profile had Groups connects to
  them at start, without waiting for Chats to be opened.
- More new messages than one page holds are read as up to four older pages. If that
  does not close the gap, the channel starts over at the latest page.
- The message being read stays in place when others arrive or are removed. New
  messages scroll into view only at the end of the channel, or after sending one
  from this window.
- Send plain text with Enter or the send button. Shift+Enter adds a line break.
  Messages must fit in 16 KiB of UTF-8 and contain at least one character
  outside Unicode White_Space. Valid text is sent without trimming or normalization.
  Admin-only channels hide the composer for members. Groups carry no files yet.
- **Refresh Groups** and switching channels keep unsent drafts in memory for
  the same window, profile, Group, member and channel. Losing access or posting
  rights clears the affected draft. Restoring access does not bring it back.
- A sent message shows in the channel at once and leaves the composer free for the
  next one. The outbox (`src/renderer/stores/groupOutbox.ts`) delivers each
  channel's messages in order, one at a time, also after switching channels.
- A small clock in the bubble's corner shows that a message is on its way, as in bot
  chats. It goes when the server confirms the message. When an attempt gets no clear
  answer it is repeated quietly for about 30 seconds. Every attempt uses the same
  message ID, which the Group's client answers with the first receipt, so a message
  is never sent twice.
- A refused message, or one those attempts could not deliver, says **Not sent**, or
  **May not have been sent** when an attempt could have arrived. **Retry** sends the
  same message again. **Remove** takes it off the screen and cannot retract one that
  arrived.
- After a disconnect, a restart of the Group's client or an account change, nothing is
  sent until the Groups were listed again. Messages for a channel that list leaves out
  wait, and go out only if it is listed again in time. Each window has to list them itself.
  A message given up in a channel that is not open shows a notice.
- The server's copy replaces the message by its ID from the receipt. Read back before
  the receipt, it is matched by its text, sender and a later sequence than when it was
  written, for display only: the message still counts as unconfirmed, and one that failed
  is always shown.
- The outbox is held in memory for this window and profile and is never written to
  disk. Closing the window with a message still on its way asks once to close again;
  closing then loses it. After a switch to another profile its messages wait in memory
  until this window is back in the profile. After 30 seconds they need **Retry**.
- The Group's client (mousse-spaces) keeps what it needs to answer a repeated ID with the
  first receipt, and none of the text ("What sending leaves on disk" below).

## What a bot can use in a Group

Each of your bots starts with no tools in a Group, except asking the channel a question (below). **Group info > Your bots here > Tools** lets you switch on, for that Group only:

- **Web**: search and open pages.
- **Folders**: read the folders you allowed the bot one by one. Never its own files folder, which holds files from your private chat with it, and not offered to a bot that may use the whole computer.
- **A connected app**: read it. Only tools the app itself marks as read-only work there. Any other, and any that asks you first, is refused, and an app that marks none is not listed.

Only what the bot may already use is listed, and only on the computer it lives on. The choice is kept in `groups/bot-bindings.json` and read again at every call (`BotEngine.groupHolds`), so switching a tool off, taking a person off, or removing the bot stops the next call of an answer already being written. Threads, secrets, jobs, commands, the browser and asking you for permission are never available in a Group.

What people ask the bot in a Group, and what it answers, stays in that Group: it is not in your private chat with the bot, its search, its history or its summaries.

## A bot's memory in a Group

**Group info > Your bots here > Memory** lets a bot use its memory when it answers in that Group. It is off until you switch it on, for each bot in each Group. Everyone in the channel reads its answers, so what it saved from your private chats can appear in them. While it is on, the bot:

- **reads its saved memory**, facts about you and its own notes, with `group_memory_read`. It can't change it. Your private chats, their history, what its jobs noted and saved passwords are left out.
- **keeps notes of that Group**, with `group_memory_save` and `group_memory_forget`: at most 60, of 400 characters each. They are used in every channel of that Group the bot answers in, and nowhere else. No private chat, job or other Group has a tool that reads them.

The notes are on the bot's computer, in `bots/group-notes/<bot>/<account>/<Group>/notes.sealed` of the profile, encrypted by the OS vault (Windows data protection, the Mac keychain or the Linux keyring) together with whose they are, so a file copied elsewhere does not open. Without a vault, as in a Mac build without a stable signature or on Linux without a keyring, the bot keeps no notes and still reads its saved memory. While the vault does not answer, the notes stay as they are and are back once it does. A readable `notes.json` of an earlier build is encrypted when Mousse starts and then removed. The account is a hash of the Mousse ID whose Groups these are, so notes and the switch are kept apart when someone else signs in.

A bot that runs commands with its sandbox off can read any file you can on that computer, so its private work could open the notes through the same vault, as it could the rest of Mousse's data (see "sandbox" in `docs/bots.md`).

The switch is read again at every call (`BotEngine.groupMemoryTurn`). Once it is off, the person is taken off, or the bot is removed, the next call is refused, and an answer that used memory and is not posted yet is dropped. An answer already posted stays in the Group. Switching memory off, or taking the bot out of the Group, keeps the notes; **Delete** in the same window deletes them. Deleting the bot for good, or moving it to another computer, deletes its notes of every Group.

## A bot's question in a Group

A bot that can't answer well without knowing something asks the channel, with `question_ask`: one question, with choices, own words, or both. It shows in the bot's own message, never above the message box. Anyone who may mention that bot can answer it, not only the person it was helping.

- **One answer counts, for everyone.** The computer the bot runs on takes answers in the order the server gave them. The first valid one counts, the question then says who answered what, and the bot carries on in the same channel with what it was first asked. Later answers do nothing.
- **Who may answer is checked when the answer is read**, not when it was asked or sent: on the owner's list for that bot, still in the Group and the channel. A person who is not gets no word back, as with a mention; their window says so after 20 seconds and gives the buttons back.
- **It never gives a permission.** The choices are words. One that would act for the owner, a permission request and the question of one of the owner's threads are refused in a Group. The turn an answer starts holds what the owner chose for that Group and that person, and nothing more.
- **It survives a restart.** Open questions, and answers that counted but were not yet carried on with, are kept with the bot's state in `groups/bot-bridge`, their words encrypted as those of waiting replies are. When the words can't be read there, as without an OS vault after a restart, they are read from the channel, where the question stands. A question or reply that was not posted yet is taken from the bot's own record, which has it before the bot is told that it was saved. A mention whose turn had not ended is taken up again; its turn never runs twice.
- **None is lost for want of room.** A bot keeps 16 questions open. To ask another, it closes the oldest for all to see. One that still waits to be posted is never closed. Should 64 be open or wait to be told, the bot is told that it can't ask for now.

On the wire these are plain messages in ordinary words (`src/shared/groupQuestions.ts`), so an app that doesn't know them, the phone app included, shows them as they are:

- **The question** is the last paragraph of what the bot says: one line each for the question, its numbered choices (a detail on a line of its own), and how to answer.
- **An answer** mentions the bot and quotes the question (`> Which colour?`), with the answer under it.
- **What became of it** quotes the question too: "Answered by Ben: Blue", or "Closed without an answer."

The quote says which question is meant, so a bot never asks the same words twice in a channel: asked again, the question reads "Which colour? (asked again)". Its computer remembers the last 256 of each channel, and once a channel has had that many, every new one carries its number instead: "Which colour? (question 257)". So a late answer to an earlier question never counts for a later one. Nor do words that stand in the channel before the question they quote. A quote of anything else is an ordinary mention. A message is read as a question or its outcome only when a bot wrote it and it is exactly what Mousse writes; a bot's own words that would read as one are changed before they are posted.

## Messages kept on this computer

`GroupMessageCache` (`src/mms/groups/messageCache.ts`) keeps what `groups.open` and
`groups.history` answered in the profile's `groups/message-cache` folder, and
`groups.cached` reads it for a local window without asking the Group's client.

- It answers only for a Group and channel the server listed for this member since
  Mousse started. So a channel shows nothing until the list was read once. A list that
  fails later changes nothing.
- A refused list, Group, channel or read, a Group or channel missing from a complete
  list, leaving, and losing access while live all delete the files. Signing in, out of, or into another Mousse Plus
  account destroys the key and every file. Every window of the profile then drops the
  messages too, and an open channel asks the server again. So it is when the server says
  that its retention removed some. An answer to an earlier call brings nothing back.
- It keeps 40 channels, and of each the newest messages: 240, or as many as fit in
  256 KiB. The names and the encryption come on top, and the newest message is always kept.
- The first read of a channel asks for the last kept message once more. When it is not
  the same one, the server was restored from a backup and the kept messages are
  replaced.
- On disk everything is encrypted (`MessageVault`): AES-256-GCM with a random key, each
  file bound to its account and name. The OS vault seals that key (DPAPI on Windows,
  Keychain on macOS, the keyring on Linux, through Electron's `safeStorage`). File names
  are keyed hashes. The folder is also private to this OS account. A copy or
  backup of the profile folder and other OS accounts cannot read the messages. A program
  running as the same OS account can, because the vault answers it too.
- Without an OS vault nothing is written, what is there is deleted, and messages are kept
  in memory only until Mousse's service stops. It is asked before every write, so this
  also holds when the vault goes while Mousse runs, from the next write on. That is so on Linux without a keyring, in
  an unsigned Mac build, and when the service runs outside Electron.
- Files of an earlier build that were not encrypted are deleted when the service starts,
  never read. A damaged, changed or swapped file does not open and is deleted.
- A device that is offline when it loses access deletes its messages once it is told.

The longest a message stays, on disk and on screen:

| When | Limit |
|---|---|
| Mousse runs, the Group has a retention | That retention, counted from when this computer first read the message, and up to 10 minutes more |
| Mousse runs, the Group keeps messages forever | 30 days after the channel was last read, and up to 10 minutes more. A channel read more often keeps its newest messages |
| The message was already old when first read | Longer than the server keeps it, by at most its age at that time and 10 minutes. A later read removes it sooner when the server says it is gone |
| Mousse is closed | An expired message stays on disk until 10 minutes after Mousse next starts. It is not shown |
| Another program holds the file open | Emptied at once, or else made unreadable at once by replacing the key. Only when the key file cannot be replaced either does it stay readable to this OS account, until the next try: every 10 minutes, or the next start |
| There is no OS vault, or a file cannot be written | Never on disk. In memory and on screen under the limits above, and gone when the service stops |

The server sends no message times, so only the next read says exactly what its
retention removed. Messages read within an hour of each other count from the first of
them. A channel's 30 days are written once a day, so they can end up to a day early.
When something in the cache itself fails, all of it is deleted and nothing more is kept
until Mousse restarts.

## What sending leaves on disk

- The Group's client keeps no text of a sent message or bot reply, only what it needs to
  send the same one again when Mousse repeats it with its text. Text an earlier version
  stored is wiped from its database when the client starts. If that fails the client does
  not start, and tries again the next time. No OS vault is needed for this.
- A bot's reply that is not posted yet waits in `groups/bot-bridge`, encrypted by the OS
  vault. Without one it is kept in memory only, and after a restart it is taken from the bot's
  own record. It is never posted twice.
- Copies elsewhere, such as backups, are not reached.

### What a bot keeps of a Group

- What a bot is asked in a Group, what it answers and the question it asks are in its records
  (`bots/bots.db`, the `group-words:` rows) only as the OS vault encrypted them
  (`GroupWords`). Without a vault they are in memory only.
- After a restart a reply that can't be read yet waits, and is posted once it can. A turn that a
  restart left without what it was asked, or without its answer, is asked again once, with the
  message from the channel.
- When its owner has the bot forget a password, it is cut from these words too. Words that can't
  be read at that moment may hold it, so they are given up; what still waited for them is asked
  again.
  Forgetting removes nothing from the Group. A bot sees the password again while it stands in the
  channel's recent messages, or in the message that a turn asked again starts from.
  A message leaves a Group only by the Group's retention.
- A Group turn runs on a thread of its own (`Thread.unwritten`). That thread's file says that a
  message was there, whose and when, never what it said, so search has nothing to find.
- The program the bot runs on saves no session of a Group turn (`TurnInput.unwritten`):

  | Runs on | How |
  |---|---|
  | Claude Code | `persistSession: false` |
  | Codex | an `ephemeral` thread |
  | Pi | `--no-session`, as every bot turn |
  | OpenCode | a server of its own for the turn, with its database in memory. It is handed the user's sign-in for the model so that it has no need to renew it; one about to end is renewed there and saved as theirs |
  | Antigravity | **the one exception, accepted on purpose**: `agy` saves its own copy of each conversation (`conversations/<session>.db` and `brain/` in its app data), readable, and has no switch for it |

  A bot on Antigravity answers in Groups all the same: it is not stopped, nor moved to another
  program. Everything Mousse itself keeps of its turns is protected as above, and each turn starts
  a new conversation, so none is given what another was told. Mousse can't take a forgotten
  password out of Antigravity's copy.

  Cursor and other ACP agents run no bots. What the model's provider keeps on its servers is not
  in Mousse's hands.
- This holds for new turns, also in a bot's existing chats. Records an earlier version wrote stay
  as they are, readable where they were: nothing goes over them, moves them or deletes them.
- An earlier version of Mousse can't open the new records and does not post them. A Group turn
  that had not ended when you go back to one tells the bot to stay silent.

## Checking the integration

Use a disposable enrolled profile with a compatible native client and a second
unenrolled profile. In the first, open a restricted channel and send a unique
line. Confirm it appears once on a second client after refresh. Interrupt a
send after acceptance and before its receipt, and reconnect.
Check the same message appears only once. Switch profiles during a read and
check that the other profile shows only its own Groups. Repeat after removing
channel access and confirm the restricted history stays hidden.
