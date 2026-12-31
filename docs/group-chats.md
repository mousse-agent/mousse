# Group channels in desktop Chats

Groups are part of every desktop build: nothing turns them on or off.

## Opening a channel

Open **Chats** in a profile already enrolled in a Group. Expand its name under
**Groups** and select a channel. The name and info buttons open the Group and
channel details. **Refresh Groups** reloads membership, channels and unread counts.

The desktop checks for Group support when Chats first appears. The client must
support all five operations (`groups.list`, `groups.info`, `groups.channels.info`,
`groups.open` and `groups.send`). Bots stay available without enrollment.
Enrollment, invitations and Group settings changes are outside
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
  no Group and gives no access. It is also said when a Group bot that the computer runs changed, so Agent settings open
  on another computer read the bot again. Only one with Full there is told anything of it.

## Reading and sending

- A channel opened for the first time shows the latest page of up to 12 messages.
  Opened again, also after a restart, it shows the messages this computer kept at
  once and reads only what came after them. The composer opens once the server
  answered.
- Scrolling up near the first message shown reads the page of up to 12 messages before it
  (`groups.history`, `groupEarlier.ts`), and so on up to the first message, or to what
  retention removed. There is no limit to how many a window shows. Only the reader asks:
  one page at a time, and a page that failed waits for Retry. A channel that is not on
  screen keeps its newest 240 messages in the window.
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
- An open ownership offer is looked at when a message arrives, and once when its time is over.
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
- A message shows as formatted text (Markdown): bold, italic, struck out, code, lists,
  quotes, links and tables. Marks nobody means as such stay as typed, such as
  `my_file_v2.pdf`, `5*3*2`, `24. December` and `>5`. Copy gives the words as they were
  written. Notifications and quotes show the words on one line, without marks.
- The words come from other people and their bots, so showing them loads nothing from the
  internet: a picture is a link, and links have no site icon. HTML shows as typed.
  Diagrams, formulas and boxes such as `[!WARNING]` are not drawn. Only links to websites
  can be pressed, and one whose words are not its address shows the site after them.
- Send with Enter or the send button. Shift+Enter adds a line break.
  Messages must fit in 16 KiB of UTF-8 and contain at least one character
  outside Unicode White_Space. Valid text is sent without trimming or normalization.
  Admin-only channels hide the composer for members.
- **Refresh Groups** and switching channels keep unsent drafts in memory for
  the same window, profile, Group, member and channel. Losing access or posting
  rights clears the affected draft. Restoring access does not bring it back.
- A sent message shows in the channel, and leaves the composer, once this computer has
  saved it ([Unsent messages](#unsent-messages)). The outbox (`src/renderer/stores/groupOutbox.ts`) delivers each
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
  sent until the Groups were listed again. Messages for a channel that the newest list leaves
  out wait from that moment on, and go out only if it is listed again in time. Each window has to
  list them itself.
  Until then, and after they left or lost the Group, their writer finds them under **Unsent
  messages** below the Groups, to copy or remove. They never move to another Group, nor to
  a new membership in the same one.
  A message given up in a channel that is not open shows a notice.
- The server's copy replaces a pending message by its message ID. If the receipt is lost,
  the Groups client checks the messages it reads against the IDs it saved before sending.
  A match confirms delivery even if the original send later times out. The same words
  from the same person on another device stay separate.
- A saved message outlives the window, the app and its service. A new window takes it over once the
  Groups were listed, and sends it again with its first ID and time. It tries for about 30
  seconds, counted from then: waiting for the list does not count. After that it needs **Retry**. One
  that was refused or given up before is not sent again without it.
- A message that was not saved (**Send anyway**, or an older Groups client) is held in memory for
  this window, profile and account. After signing out or in as someone else it waits, unseen,
  until that account is back. Closing the window with one still on its way asks once to close
  again; closing then loses it. After a switch to another profile it waits in memory until this
  window is back in the profile. 30 seconds after it was sent it needs **Retry**, and at once when
  it was never known whose Groups these are.
- The Group's client (mousse-spaces) keeps what it needs to answer a repeated ID with the
  first receipt, and none of the text ("What sending leaves on disk" below).

### Unsent messages

MMS keeps every message from before its first attempt until it is confirmed
(`src/mms/groups/unsentMessages.ts`), when the Groups client can send a late message
safely (`groups.send.recoverable`). With an older client messages stay in memory only.

- Each is a file of its own in the profile's `groups/unsent` folder: the whole request (ID,
  time, words, Group and channel), the membership, the account and the order. The OS vault encrypts it,
  and it is written before the composer lets go of the words. That keeps it when a window, the app or
  its service ends, however that happens. A power cut or a crash of the system can still take the
  last changes: not every system lets Mousse see that a folder reached the disk.
- A file is deleted only when the message was confirmed (a receipt, or the client found its
  ID in the history it read) or its writer pressed **Remove**. Nothing expires. One account
  can have 100 waiting; the next stays in the composer.
- `id_conflict`, `access_denied` and other refusals confirm nothing. MMS keeps the message as
  given up before the window hears of the refusal, so no restart sends it again: only **Retry**
  does. After `access_denied` the rest of its channel waits until the channel can be read
  again. When the disk does not take that a message was given up, the app says that it may be
  sent after a restart, and closing the window asks first. The window tries again every 30 seconds
  and with each list. When it closes, the next window is told (`unwritten`) and does the same. If the
  service ends before the disk took it, the message counts as waiting and is sent again.
- Only a window on this computer, in the same profile and with the same account's Groups,
  is told of a message. After signing out or in as someone else it stays on the disk,
  unmentioned, until that account is back. What was written before signing in belongs to
  the signed-out state in the same way.
- One window at a time has a message. When it closes, another open window goes on with it.
  The messages of a channel go out in their order, whichever window has them. A later one
  waits until every earlier one was confirmed, given up or removed; after about 30 seconds it
  needs **Retry** itself. Other channels do not wait. A file that does not open can't hold
  others back, as nothing says which channel it is for.
- A file that does not open, because the keyring is locked or the file is damaged, stays
  where it is. The app says so once and tries again whenever it lists the messages.
- **Without an OS vault nothing is written.** That is so on Linux without a keyring, in an
  unsigned Mac build and when the service runs outside Electron. The words stay in the
  composer with a notice, and **Send anyway** sends them from memory. The app asks once per
  window and account. When a write fails, or it is not known whose Groups these are, it asks
  each time.
- What was sent while it was not known whose Groups these are belongs to the account from
  before if that one is back, also after a switch of profile, and to nobody otherwise: the app then
  says that a message may not have been sent. After a lost connection such a message needs **Retry**.

## Group settings

In Chats, use **…** next to a Group for invitations, channels, people, bots and settings. Select the Group name
to collapse or expand its channels. The gear in any channel opens **Group settings**. Close settings with Escape
to return to the channel and its draft. Messages that arrive while settings cover the conversation stay unread.

**People & requests** shows who belongs to the Group and any requests you can approve. Compare the code with
the person asking to join before approving. **Permissions** covers invitations and channel creation. **Advanced**
includes devices, ownership, leaving and deletion where available. Your role and the server determine which
actions you can use. For settings specific to one channel, open **Channel info**.

## Bots in a Group

1. Open the channel on the desktop that will run the bot. Choose **Channel info**, then **+** beside
   **Bots** and **Create group bot**.
   In a private channel you need permission to manage it. Bots cannot post where only admins can post.
2. Pick how it looks, then **Next**. Give it a name, optionally say what it should do and choose a model. Leave out
   anything private. **Lives on** shows when another of your computers can run it: it then uses that computer's models.
   Everyone in the Group sees its look. **Create bot**, then wait for **Ready**.

   Nobody can ask it at first. The Group owner or an admin opens **Group settings > Bots**, then **Agent
   settings** beside the bot, then **Can use**, and chooses who can use **Answer questions**: everyone, or roles and people. Their
   questions use your model and account. This is the same for every bot and every Group, also for bots that
   were added before. A Group on your own server needs that server updated first: until then the choice is not
   there, and its bots answer nobody. A computer that runs a bot needs the update too.
3. Type `@` and pick the bot from the list. Type the question and send it. A typed or pasted name alone
   is ordinary text. If two bots have the same name, check the owner before choosing.
4. To change its model, instructions or look, or to pause replies, open **Channel info** on the same computer,
   profile and account, then **Agent settings** beside the bot. A change to a paused bot turns it on again, and the
   button says so. This also works from another of your computers with Full access to the one that runs the bot, while
   that one is online. The page says which computer it is and offers that computer's models. **Group settings > Bots**
   also lists bots for other channels. Open the bot’s own channel to edit it.

Everyone in the channel can read the answer, which can be several messages. The selected model runs on the bot owner’s
account. It receives the bot’s instructions, the message that addressed it with its files, and the channel's latest
messages before that one (`earlierMessages.ts`: up to 40, or 32 KiB), without tools, personal memory, other files or
private conversations. These go to that model's provider too. They are read as the bot's owner, who must be in the
channel, never from another channel, and mark nothing as read. The bot is told when older ones were left out or when they
could not be read. Only a personal bot that its own owner asks has tools
([below](#tools-of-a-personal-bot)). The picker lists channel bots. Who can ask it is part of the Group, and the
Group's server checks it before an answer is posted. A bot can appear in #general even when set up for a
different channel. It answers only in its own channel and only for the people it was given to. **Everyone** never
reaches into another channel.

A bot's owner never changes under the same bot ID. The Group's server writes the owner once, when the bot is added, under a
new random ID. Approving, pausing or removing a bot, or handing the Group to somebody else, leaves it. A person who leaves
and joins again is a new member, and their earlier bots stay off. Moving a personal bot to another computer moves nothing of
a Group. So whoever checks whose a bot is needs no second check when a message is posted. Whether a bot is active and in
the channel can change, and the server checks that in the same step that takes the message.

A bot can ask another bot in its channel. It is told which bots are there, each with a tag (`<@bot ID>`), and writing
that tag in its answer asks that bot (`botAsks.ts`); people see `@` and the name. A name alone asks nobody. The other
bot gets only that answer, no earlier messages, and answers only if both the person whose message began it and the owner of the bot that
asks may ask it, checked again before it posts. The Group's server starts each bot at most once for one person's
message, so bots can pass a question on (A to B to C) but never in a circle. This needs a Groups client that offers
`groups.bots.asks` and a server that has it too; without them a bot's mention asks nobody, as before. One message can
ask any number of bots where the Group takes that, and 32 elsewhere. The bot is told so beforehand, and a message that
tags more ends with how many were not asked. Which bots it asks is kept with the answer, so a retry never sends another list;
only when the server refuses that many (`update_required`) and the client keeps nothing of it does the message go again with the first 32.

#### Work between channels

This is off (`HANDOFFS_ON` in `src/mms/groups/handoffs/ChannelHandoffs.ts`) until its hosted security tests pass. While it
is off no setup offers it and nothing is posted, also of what was kept. Two things have to be right before it is turned on:

- A try after a passing failure runs on a timer (`ChannelHandoffs.wake`). It should follow word that the Group works again.
- `ChannelReads.mayCarry` knows which channels' messages a bot was let read, and not whose targets and tasks it was shown.

A bot can give work to a bot in another channel, on the routes its owner agreed to in a Group setup. Its answer
only names the bot. Mousse posts the work in the other channel and brings the answer back. Both messages go
out under the owner's name, and say first which bot wrote them and that the owner did not. Only a question of the owner,
or a schedule of theirs, can begin it. Work never returns to a bot it went through and passes three bots at most.

- **The work is written apart** (`ChannelHandoffs.write`). The bot's answer was made with all that the bot reads, so not a
  word of it is kept or passed on: it only picks bots, one time each. A separate request to its model, without tools, memory,
  instructions or an earlier session, writes the work from the question and the other channel's own messages.
- **The bot that made the Group** for its owner (`GroupCreators`) has the owner's say over this. In answer to the owner's own
  question it gives work to any of their bots there, without a route, a line or a yes, and writes the words itself, also
  for people who can't read what it read. Exactly the words it puts there cross. Its say is checked again right before the
  post; words that were kept are dropped once it ended. No bot it gives work to has it, and nobody else who asks it does.
  A result comes back to it only under the rules below. The rest of this list is for every other bot.
- **The question counts** only when everyone in the other channel may read where it was asked. An owner's question can be
  private too, and agreeing to a route is no yes to what is asked later. Otherwise the work is refused, and the owner is told
  to give the words in that channel. The question's words are never kept on disk: work that was not written before Mousse
  restarted is refused. A result goes back only when everyone in the first channel may read the channel it was written in.
- **A bot that reads more channels** (`ChannelReads.mayCarry`) gives work and results only to people who may read all of
  them. So a bot that reads a private channel can't give work to people outside it, although nothing of it would be sent.
- **Going on:** when a result comes back for work that the bot that made the Group gave with its owner's say, it may give the
  next work by itself (`continues`). What began it is noted at the start: the owner's own message, or a schedule of theirs,
  which must still run unchanged. It goes on five times and for a day at most, and then says what is open and waits. Its
  owner hears of that once in their private chat with it, by the Group's name alone. When
  somebody else signs in, all of it is over for good. A
  result is material and never the owner's instruction. No other bot can go on this way.
- **Kept words** are checked again before each try, also after a restart. Those that may not go any more are deleted.
- **Where it comes from** is kept, sealed, before the message is sent: the bots, the route, the owner's message it began
  with, the reporting lines and the exact words. `originOf` reads it. A message that fits its record is a bot's, one that
  only looks like it is unknown, and neither has the owner's authority: not their tools, not other bots, not what the bot
  reads in other channels.
- **Checked again** before each post: the route, the reporting lines, both bots' places and channels, and in the Group
  itself that nobody joined since (`groups.send.guarded`). A Group or client that can't promise that gets nothing.
- **Where the lines want a yes,** the manager they name is asked in private, without tools or a message in a channel. If it
  gives no plain answer, or the lines name the owner, it waits in **Group settings > Bots > Work between channels** for a day,
  and a notification says only that a bot needs an OK.
  One yes sends that work once, under those lines only.
- **One shared task** stands for each piece of work, where the owner approved tasks. It is made only once the Group has the
  message, so work that is dropped leaves no title behind. It is done when the answer went back and blocked when none came.
  Its title is from the work, and it never holds the answer.
  When it can't be made or kept up, the work stands and is not sent again. Mousse remembers the task as missing and tries
  again when rights, reporting lines or people of the Group change, when it starts, and when the Groups can be reached
  again. Only the bot that gave the work can make it. `missingIn` tells a summary which channels that concerns, and no more.
- **Routes** are removed one at a time in the same settings, also offline. Work under way on it ends and no result is shown.
- **Not answered:** a bot that says nothing for an hour, or was asked before Mousse restarted. The first channel is told.
- **Both bots must run on this computer.** Another computer has no record of where the message comes from, and an older
  Mousse there would take it for the owner's own.

The desktop checks access before asking the model and before posting. A bot needs secure storage on its
computer. The OS vault protects its settings and any reply waiting to be posted in `groups/responders`.
The bot can catch up on mentions made while Mousse was closed. A personal bot can't: each start of Mousse is a new
login of its owner, so it goes on from the latest message and drops an answer that was not finished. Saving new settings or resuming starts
from the latest message and skips older unanswered mentions. If a pause cannot be saved, retry it before
quitting or the bot may run again at startup.

While a Group changes, it can be impossible to tell for a moment whether somebody may ask a personal bot. Such a question
is asked about again for up to 30 seconds. It is answered only with a clear yes now, and only when the bot's permissions are
still the version that an earlier answer rested on, so an edit made after the question never lets it in. A no ends it at once.

### Tools of a personal bot

When the owner of a personal bot asks it in a channel, the bot answers with a turn of its own runtime
(`BotEngine.answerInGroup`) and can use tools. Nobody else's question gets there: other people get the same answer
without tools as from any Group bot. A question from another bot of the same owner gets there only with tools given for it,
as below.

| Who is in the Group | What the bot can use |
|---|---|
| Other people too | Web search and web pages |
| Only its owner | Also the owner's MCP servers, connected extensions and skills, as far as they are on for the bot |

- **Never there:** its memory and own instructions, the owner's files, private chats, threads, secrets, other bots, commands, the browser and the computer.
  It can't ask for more there either: no permission card appears for it.
- **A tool that asks first** works only while the owner is alone in the Group. Its card, with the exact call and where it
  was asked, is in the owner's chat with the bot, and the Group is told only that it waits there. **Send** checks the
  Group again, and once more right before the call leaves: if someone joined, or the bot or the owner's right to ask it
  is gone, nothing is sent and the card says so. If the Group can't be checked, the card stays. What the tool answers is
  told in the owner's chat, never in the Group. An answer that is cut off takes its card back.
- **Earlier messages:** while the owner is alone in the Group, the turn gets only the owner's and its own, as it may hold
  private tools that nobody else's words may steer.
- **Files of the question:** the turn gets them as any Group bot does: pictures its model takes, text files as quoted
  text, and the names of the rest. They are read from the Group a piece at a time, each only while the bot may still
  answer, and are never kept with the turn. Its tools can't open them, or any other file of the Group. If the question
  has other files by the time a message is to be posted, that message and the rest are dropped.
- **When someone joins,** or anything else in the Group changes, an answer under way stops and nothing of it is posted.
  People who join later can read what was posted before.
- **The turn** runs on a thread that keeps no words, in a session its runtime does not save (Antigravity keeps its own
  copy). Nothing of it is in the private chat.
- **When an answer is cut off** within the same login, the question is asked once more with the web alone, as the first try
  may have acted already. After a restart of Mousse it is dropped.

#### Tools for a channel

The owner can give a bot single MCP tools for its channel (`ChannelTools`), in the bot's **Agent settings > Tools** or by
approving a Group setup. It then has them when another of the owner's bots asks it for the owner, and while other people read
the channel. Nothing is given by default, no bot can give one, and none is more than the bot has in the owner's own chat.

- **What ends one:** the owner removes it, the tool is not the one the owner saw (its server's settings, its inputs or whether
  it says that it only reads), or other people read the channel. This is read again before each call, and right before it leaves.
- **When a bot asks**, the turn has only these tools: no web, skill or extension, and nothing else of the owner's. Who reports
  to whom must allow it too (`permit` with `tools`). While that is missing or can't be read, it has none.
- **Whose words it was asked in** decides, not whose account carried them. The Group says it of a bot's mention, and the ledger
  of handoffs of a message under the owner's name (`originOf`). Only a message known as the owner's own gets the owner's turn.
  One whose origin is not proven gets no tool at all. This is kept with the question, so it holds after a restart.
- **A tool that asks first** names the asking bot on its card. **Send** checks that bot and the grant again.
- Other people's earlier messages are left out of a turn that has such a tool. A second try after a cut-off has none.

They are sealed by the OS vault in `groups/tools`. Leaving the Group deletes them.

### Several messages in one answer

A bot separates messages with a line `[NEXT MESSAGE]` (`replyMessages.ts`), at most 10. Each is a reply to the same
question under an operation of its own, and the permission is checked before each. After a lost connection or, for a
bot that is not personal, a restart only the missing ones are posted. When the permission ends in between, the rest is dropped.

### Channel rollups

**Channel info > Rollup** summarizes the channel's newest messages, up to 240 or 96 KiB of text, with a model you
choose on this computer. The messages go to that model's provider on your account. Only you see the summary. It is not
posted or kept, and it is gone when you close Channel info. Making one marks nothing as read.

The **+** beside **Rollup** posts one at set times instead, as a [channel schedule](#channel-schedules): in the channel,
as your message, for everyone who can read it. It starts with "Scheduled summary", the time it was due, how many messages it
covers and which model wrote it, and mentions nobody: a quoted "@name" loses its "@". Each one goes on after the messages the last one
covered. Nothing is posted when nobody wrote since.
Summaries leave out every scheduled summary, whichever schedule or member posted it, so they never summarize each other.
They know one by its whole format (`summaryFormat.ts`): the heading with its time, the text, and a last line that ends the
summary for the same time. A message with only that heading, or one that quotes a summary, is read like any other. One that
copies the complete format is left out. This only prevents loops: it proves nothing about who wrote a message, and gives
or takes no right.

**Channels to sum up** in the same dialog names up to 16 other channels, and the summary of them is posted in this one. So
projects can report to their department, and departments to the CEO's channel:

- Mousse posts it only while everyone who reads this channel may read each of the others: its members, and the owners of
  bots in it. It reads that from the Group before the model gets a message and again right before the summary goes out.
  Otherwise nothing is posted and the schedule pauses until you resume it.
- The Group's server takes the summary only while the Group is as it was at that last check (`expectedRevision`). When it
  changed, nothing was posted, and Mousse checks again and sends the same words, a few times at once. After that the
  summary waits like one whose Group can't be reached: until the list of Groups or the account changes, Mousse starts
  again, or its next time comes. A change inside a Group alone does not wake it. Where the client or the server can't
  promise this, no other channel is read and that time is skipped.
- It also tells the targets and tasks of those channels: what changed since the last summary, and what is still blocked.
  Mousse writes that part, not the model. It is read with the rights of your bots that answer in this channel, so it holds
  only what a setup's card let them tell there. Without such a bot or view the summary has messages alone. It is read
  right before each try to send. Words of an earlier try that tell of something the bot may not read any more are never
  sent again. When the tasks can't be read, the summary says so (`rollupTasks.ts`).
- Work that was handed over and has no up-to-date task yet would be missing without a word. So Mousse adds one line, such
  as "Some work handed to #growth may be missing here." It names only channels the summary covers, which all its readers
  can read, and nothing about the work. When this can't be read, the line names no channel. It is said once, and again when
  the channels change. It never makes a summary post by itself.
- Each channel has the same share of the limit, and its own place where the next summary goes on.
- A channel's summary of itself is left out, as its messages are read anyway. One that came up from another channel is
  read, so what a project reports reaches those above its department. Schedules of yours that would sum each other up in
  a circle are refused. Those of another member are not seen, so a circle through theirs is not noticed.

A Group setup can make check-ins and these summaries with the rest of the plan (`src/mms/groups/checkins/section.ts`). They
are ordinary schedules of yours then.

Your right to read and post is checked when it
starts and again when the summary is written. The words are saved, closed by the OS vault, before they are sent
(`src/mms/groups/rollups/ScheduledRollups.ts`), so another try sends the same ones and never posts twice.
Only the words of the latest one are kept, until the next one or until the schedule is deleted. If they are lost and the
Group already has a summary for that time, the new one is dropped and its messages wait for the next.

A rollup reads that one channel. Private conversations and private replies are not in a channel's history, so they are
never part of it. Your place in the channel is checked before the messages are read, again before they go to the model
and again before you get the summary (`src/mms/groups/rollups/ChannelRollups.ts`).

### Channel schedules

**Channel info > Schedules** has one of your own bots asked in that channel at set times: days, a time and a time zone.
At each time Mousse posts your message there, marked "Scheduled message", and the bot answers it like any other question
of yours. So a schedule gives nobody a new right. Only you see the list, and only a window on this computer can change it;
agents' schedule tools, Automations and your other devices do not reach it. The words are kept closed by the OS vault.

- It runs on the scheduler that runs automations, while Mousse is open on this computer. One missed while it was closed
  still runs when that time is nearer than the next one; older ones are skipped.
- Before each post Mousse reads again who is signed in, your place and the bot's in the channel, and whether the Group
  lets the bot answer. When you or the bot lost the channel, the schedule pauses until you resume it. When only admins can
  post, nobody may ask the bot yet, or someone else is signed in, that one time is skipped.
- The message's ID comes from the schedule and the time it was due, so a restart or a lost answer never posts it twice.
- After Mousse starts, a bot answers only what is asked once it listens in its channel. A question that is due before that is
  held until the bot listens, for at most 2 minutes. Then it is posted all the same, and the list says that the bot may not
  have answered. A bot that another computer runs is not waited for, as this one can't tell.
- When Mousse stops after it posted a question and before the bot answered, that question stays without an answer, as a bot
  answers nothing from before a new sign-in. The list says so only if Mousse stopped before it had noted the post; otherwise
  nothing tells.
- When the bot's rights can't be read because the Group changes just then, they are read again at once, a few times. After
  that, and when a Group cannot be reached, it is tried again when the rights, the connection or the Groups change, or at the
  next time. The log has a code for why it waits.
- Leaving or deleting the Group deletes its schedules on this computer (`src/mms/groups/schedules/ChannelSchedules.ts`).

### A whole Group from one card

A personal bot can plan a whole Group in its private chat: a new Group on Mousse Plus or one that exists, its channels, the
bots that join, and the parts below. It only proposes (`group_setup_propose`). Its owner reads everything on one card there
and answers once, with the system's own check (`src/mms/groups/setup/GroupSetups.ts`).

- The yes covers exactly what the card showed: the plan, each line, the account. When a bot, a Group or a tool changed since,
  the card has to be read again.
- Mousse makes the changes as the owner, through the calls their own window uses. A bot that changes a Group that was there
  gets no right over it.
- **The bot that makes a new Group** has its owner's say inside it, when the card says so (`src/mms/groups/creator`): it reads
  every channel its owner can, gives work to their other bots, and decides what to tell where. It has that only in a turn its
  owner's own words began, on the computer that runs it, while that person owns the Group. It gives no other bot any of it,
  reaches nothing outside the Group, and shares no channel's history by itself. **Group settings > Bots** ends it, also offline.
- A new channel is read by its owner alone, and a bot is asked by its owner alone, unless the card says otherwise.
- A bot in it is one its owner has on this computer, or a new one of that Group alone, with a name, instructions and model that
  the card shows. **Group settings** in a plan say whether members can make channels and invite, and where only admins write.
- Every such change needs its own **Allow once** in the owner's private chat with the bot, also from the bot that made the
  Group. There is no lasting yes, and nobody can answer it in the Group. A plan deletes nothing and takes nobody out.
- Each write is kept before it is sent, closed by the OS vault. After a lost answer or a restart the same one is sent again,
  so nothing is made twice. A step that nobody refused goes on by itself when the Groups can be reached again, five times at
  most. After that, and after a refusal, the card says where it stopped, and **Try again** does only what is left.
- **Stop here** takes nothing back: what was made stays, and is changed or removed in the Group as usual.
- Work that a bot hands to another channel is not part of a plan yet (`SECTIONS_OFF` in `src/mms/groups/setup/sections.ts`).

### Reporting lines

The owner of several bots in a Group can say who reports to whom: one CEO, departments that report to it, and projects
that report to a department (`src/mms/groups/reporting/ReportingLines.ts`). They are set by an approved Group setup.
No bot, tool or other device can change them. **Group settings > Bots > Who reports to whom** shows them, and its owner can
remove them there, also offline.

- **Powers:** give tasks, set targets, hand work on, plan check-ins and start tools. The CEO's list is the most the owner
  allows. Every other bot has what its own list and the list of each bot above it both hold, or all of its manager's.
- **Down:** a bot gives work only to those that report to it directly. Work for a project goes through its department.
- **Beside:** it hands work on only to bots with the same manager.
- **Up:** what a bot may not do goes to the nearest working bot above it that may, else to the owner. A bot that is
  stuck can always go to the one above it.
- In its channel, a bot with a place in the lines can ask only along them. An answer under way when they change is dropped.
- **The bot that made the Group** for its owner has their say while it lasts: in a turn that the owner's own words began,
  or that goes on with the result of work it gave for them, it may ask any of their bots in its channel, whatever its place.
  In any other turn, and for every other bot, only the lines count. Tasks, work for other channels and reads ask for that say
  by themselves; `permit` knows only the lines. When its owner ends it, its place counts again, or nothing
  if it has none. The Group's server is told nothing of it: it has no limit for that bot meanwhile, and gets the one of its
  place once the say ended.
- **Taken away:** a bot that loses its place asks no other bot by itself, also not those it could ask before it had one.
  Only a place that its owner approves again changes that. It still answers people.
- **Changed:** a setup card can change lines that are there. It lists what stays, changes and ends, and does nothing when
  they are not exactly those any more.
- **At both ends:** the computer that has the lines also refuses a question from a bot that has no line to the one it asks.
  So a bot on a computer that is older, or knows nothing of them, is held as well.
- They give no right in the Group. Who can use a bot, its place in a channel and the owner's approvals are checked as before.
- They are kept on this computer, for this account, closed by the OS vault. A file that does not open allows nothing, and
  this owner's bots in that Group answer nobody until it opens or is removed.
- **Other computers** of the same Mousse ID read them over the calls that set up bots there, which need Full
  (`groups.computer.responders.reporting`), when something changed and when they can be reached again. They keep a copy that
  only holds back: a bot with a place there can go to its manager and to nobody else, and has no power. A power counts only on
  the computer where the owner approved it. So an old copy, or a computer that is off, gives nothing. It needs a
  Mousse ID, so it does not reach Groups on your own server.
- **On the Group's server**, also your own: for each bot that got or lost a place it keeps which other bots that bot may
  start (`groups.bots.limits.*`, `ReportingOnServer.ts`). It holds every version of Mousse to that, posts the answer all
  the same, and starts no other bot. It knows no lines, names or powers, gives none, and tells only the owner's devices.
  A change is sent until the server confirmed it. One that comes from an old state can only narrow. The page says while
  the server doesn't have it yet, or is too old for it: then bots on computers that never read the lines are not held.
- A check (`permit`) covers the lines and the sign-in up to the moment of the effect, not a Group that changes after it.

### Bots that read other channels

A bot answers in one channel, and the Group's server lets it read only that one. Its owner can let it read other channels
too, by approving a Group setup's card that names each of them (`src/mms/groups/access`). A bot can only propose that.

- It is no right in the Group. The computer that runs the bot reads those channels as its owner, so the bot never gets
  what its owner can't read at that moment. Only that computer knows of it.
- Words of another channel are also its name, a count, or that something is there. A tool that gives a turn any of these asks the
  turn first (`GroupQuestion.carries`), and gives nothing where the answer can't be held to who was checked.
- With each question a person asks, the bot gets the newest messages of those channels (24 of each, 48 KiB in all). What another
  bot asks gets none.
- Everyone in the bot's own channel reads its answers. So each of them, and the owner of each bot there, must read the
  other channel too, or be named on the card. When someone else joins, the bot can't read that channel any more until the owner
  approves it again. Answers it gave before stay readable to people who join later.
- The Group is read again at one revision before the messages are read, and once more after. An answer with words of other
  channels goes out only with the same approval, and names that revision (`expectedRevision`): the Group's server takes it only
  while it is still there, so nobody who joins as it is posted gets it. Otherwise it is dropped, also after a restart. While the
  Groups client can't do that (`groups.bots.reply.guarded`), the bot is given nothing of other channels. When only the server
  can't, the answer is not posted, and the bot is asked once more without them.
- The bot that made the Group for its owner needs no card for each channel. When its owner asks it something in their own
  words (also by a schedule of theirs), it gets the newest messages of every channel the owner can read then, within the same limits,
  and decides itself what to tell in its channel. A question of anyone else, of another bot, or whose origin is not known gives it
  only what was approved, as for any bot. Ending its say in Group settings drops what it was writing, also after a restart.
- An answer that was given other people's or bots' messages runs without the owner's connected tools and skills, also when the
  owner is alone in the Group.
- Private conversations and private replies are in no channel's history, so they are never part of it.
- **Channel info > Reads across channels** lists them, and **Stop** ends one, also offline. A setup that runs again after
  that does not bring it back, also after a restart. Leaving the Group deletes them. They are kept closed by the OS vault, for one account
  and Group each. When they can't be opened, the bots that have some don't answer.
### Targets and tasks

Your bots in a Group can share targets and tasks: a company target, the department targets under it and their project
tasks (`src/mms/groups/targets/GroupTargets.ts`). They begin with a Group setup that you approve on its card. Each has one
bot, a state (open, working, blocked, done or dropped), and may have a note, a day, a count to reach and the item it serves.

**They are kept only on this computer**, closed by the OS vault. The Group's server, its other members and your other
computers don't have them. People in a channel read only what a bot says there. A bot that another computer runs has none.

| A bot | May |
|---|---|
| In its own channel | Read the targets and tasks of every bot of yours there |
| For another channel | Read them only when your card said so. It can then tell them to everyone in its own channel |
| Its own | Change the state, note and count, and add tasks for itself. Not its targets, nor the title or day it was given |
| Those of a bot with the same manager | Add a task, when it may pass work on. It can't change it afterwards |
| Those of a bot that reports to it | Add tasks and targets, as far as the reporting lines you approved let it. To change one it must be able to read it |

- What a bot reads of another channel, also that nothing is there, holds its answer to the readers who were checked, and to the
  views it had then: once someone joins or its view is gone, the answer is dropped, also after a restart. Where the Groups client
  or the server can't do that, every bot gets the targets of its own channel only, also the bot that made the Group.
- No bot can let itself or another one read more: only your approved card does.
- **The bot that made the Group for you** reads, adds and changes the targets and tasks of all your bots there, without a line
  on the card, when you ask it something yourself, and when the result of work it gave for you comes back, within the limits
  of such a chain. When somebody else asks, or another bot does, it has what any other bot has. A result is another bot's
  words: the bot is told to take it as information. Only the latest state of a target is kept, so an earlier one can't be
  brought back. The bot's say is checked at each call and once more right before a change is
  kept, so **End** in Group settings also stops one under way. The list shows that bot as the one who changed it, never you.
- The bot's place, yours in each channel and the account are read again at each call, and the reporting line once more right
  before a change is kept. A target the bot may not read sounds the same as one that is not there.
- A change names the revision it was made for. An older one is refused, so two bots never overwrite each other, and the same
  change sent again after a lost answer is made once.
- A setup saves all of its targets in one write. One that was stopped left none of them, and can be tried again.
- Nothing is asked on a timer: `GroupTargets.onChange` tells of each change, and `list` with `after` gives what changed
  while Mousse was closed. Leaving or deleting the Group deletes them.

### Earlier personal bots

No permission, pending reply or session from when personal bots first answered in Groups carries over.

What a bot said in a Group before stays readable: its messages with its name, picture and owner, whom a message named,
and its questions with their choices and what became of them (`src/shared/groupQuestions.ts`). A question can't be
answered any more.

A bot that is still in a Group can be taken out:

- **Group settings > Bots** (owners and admins for any, a member for their own bots) removes one from
  the Group and all its channels. Owners and admins can also **Withdraw** a bot that waits for approval. Both need a
  client that offers `groups.bots.remove`, and that reads a lost answer back (`groups.commands.status`).
- **Channel info > Manage access** can take a bot out of a private channel. Adding a bot requires the separate
  setup step. A new channel starts with no bots.

### What was saved for earlier personal bots

Nothing here is started again, posted or deleted by Mousse, whichever build runs.

- **Mentions that a bot had not answered** stay on hold in `bots.db` (`BotEngine.groupTurnHeld`), and with them the copies
  an earlier version made for **Resume**. A restart, a new connection and **Resume** leave them. They take no place in the
  bot's queue and none of its running turns, so its private chat, reminders and messages from other bots go on. One that
  was running when Mousse stopped is paused at the next start.
- **Its words there**, what it was asked, answered and asked itself, are in `bots.db` only as the OS vault encrypted them
  (the `group-words:` rows, `GroupWords`). While the vault does not answer they stay as they are. Records from before
  they were encrypted stay readable where they were. None of it is in your private chat with the bot, its search or its
  summaries. The thread such a turn ran on says that a message was there, whose and when, never what it said
  (`Thread.unwritten`).
- **Replies that were never posted** are in `groups/bot-bridge`, encrypted by the OS vault (`savedReplies.ts`). A readable
  file of an earlier version is encrypted when Mousse starts. When its owner has the bot forget a password,
  the bot's words and these replies lose it too, or neither does. Words that can't be read at that moment may hold it, so
  they are given up. Forgetting removes nothing from the Group: a message leaves it only by the Group's retention.
- **Notes a bot kept of a Group** are in `bots/group-notes/<bot>/<account>/<Group>/notes.sealed` of the profile, encrypted
  by the OS vault together with whose they are, so a file copied elsewhere does not open. A readable `notes.json` of an
  earlier version is encrypted when Mousse starts and then removed. **Group settings > Bots > Notes your bots kept** says how many
  there are, for the account that is signed in, and deletes them, also while the vault can't open them. Deleting the bot
  for good, or moving it to another computer, deletes its notes of every Group. For a Group you left, that is the only way.
- **Which people might use a bot, and its tools there** (`groups/bot-bindings.json`) is not read any more.
- A bot that ran on Antigravity left a readable copy of each Group conversation in `agy`'s own app data
  (`conversations/<session>.db` and `brain/`). Mousse can't take anything out of that copy.

A bot that runs commands with its sandbox off can read any file you can on that computer, and so what is kept here, as the
rest of Mousse's data (see "sandbox" in `docs/bots.md`).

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
| Mousse runs, the Group has a retention | On disk: that retention, counted from when this computer first read the message, and up to 10 minutes more. On screen: also up to an hour more, see below |
| Mousse runs, the Group keeps messages forever | 30 days after the channel was last read, and up to 10 minutes more. A channel read more often keeps its newest messages |
| The message was already old when first read | Longer than the server keeps it, by at most its age at that time and 10 minutes. A later read removes it sooner when the server says it is gone |
| Mousse is closed | An expired message stays on disk until 10 minutes after Mousse next starts. It is not shown |
| Another program holds the file open | Emptied at once, or else made unreadable at once by replacing the key. Only when the key file cannot be replaced either does it stay readable to this OS account, until the next try: every 10 minutes, or the next start |
| There is no OS vault, or a file cannot be written | Never on disk. In memory and on screen under the limits above, and gone when the service stops |

The server sends no message times, so only the next read says exactly what its
retention removed. Messages read within an hour of each other share one time. In a
channel read in more than 256 separate hours, neighbouring times are joined, so one can
stand for longer: about a 128th of the retention (6 hours of 30 days). The copy on this
computer goes with the first message of such a time, a window shows them until the last
one is over. A read that says what retention removed takes them off the screen sooner.

A message whose time is over, or that the server removed, does not show again in a window
that knew it, and is not kept again. That holds also when the server still has it, or has
it back from a backup. A server restored to before such a message can give its number to a
new one, and nothing tells the two apart: that new message does not show either until the
window is loaded again. A channel's 30 days are written once a day, so they can end up to a day early.
When something in the cache itself fails, all of it is deleted and nothing more is kept
until Mousse restarts.

## What sending leaves on disk

- The Group's client keeps no text of a sent message, only what it needs to
  send the same one again when Mousse repeats it with its text. Text an earlier version
  stored is wiped from its database when the client starts. If that fails the client does
  not start, and tries again the next time. No OS vault is needed for this.
- Until a message is confirmed, its words are in a file that the OS vault encrypted
  ([Unsent messages](#unsent-messages)). What the vault does and does not protect from is the
  same as for received messages, above.
- Copies elsewhere, such as backups, are not reached.

## Checking the integration

Use a disposable enrolled profile with a compatible native client and a second
unenrolled profile. In the first, open a restricted channel and send a unique
line. Confirm it appears once on a second client after refresh. Interrupt a
send after acceptance and before its receipt, and reconnect.
Check the same message appears only once. Switch profiles during a read and
check that the other profile shows only its own Groups. Repeat after removing
channel access and confirm the restricted history stays hidden.
