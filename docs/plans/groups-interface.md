# Groups: one design for the whole interface

Decided on 31 December 2026. It carries out "The first release" of [Groups, where teams work](groups-where-teams-work.md) for messages, finding things, people and work. The first half says what a person gets, the second half what the server and the apps do for it. Change this document first, then the code.

## The idea

**Leave the answer where the question was asked.** Open a question and see what was decided, who has the work, and what changed. Everything else is chat that is fast and fun.

## Four things a person learns

1. **Who reads this.** The header and the message box always say the same. Private things have their own page, never a corner of a channel.
2. **Replies.** Every message can have them. Public ones are one list, private ones another, each with its own line and count. A public reply can also stand in the channel ("Also in #launch"). The word "thread" is only for work with an agent.
3. **What stands under a message.** The chosen answer, a poll, or work with a name on it. At most those.
4. **Mine.** Activity (what needs me, what changed since I left), Saved (with or without a reminder), Search.

## What each thing does

| Thing | Decision |
|---|---|
| **Use this answer** | Whoever asked, or whoever has the work, chooses a reply, or a bot's answer in the channel. Its own words and file show under the question. An edit of that reply turns the line into "Answer changed" until somebody chooses again. No bot, vote or emoji chooses. Over the replies, where it stands itself, its first words in one line are enough. |
| **Replies on the desktop** | Beside the channel. Without room for both they lie over it, with "‹ #launch" first in the header. The box says whom it answers: "Reply to Sam", under my own message "Add a reply". |
| **Work** | One block: what, how far, who has it, and a link to the message where they said so. Moves only by "Hand over" and "Take it" / "Not me". Saying "it's mine" in chat moves nothing; a bot may offer the button. One or two people. |
| **A bot and its sources** | A job names the messages and files it relies on. When one changes before the next act outside, the bot stops and says so. Nothing is claimed to be undone that isn't. |
| **Waits for you** | One line under the header, only while something in this channel waits for me and is off screen. Tap jumps there. No button to approve on the line itself: the file under it may have changed. |
| **Coming back** | The New line counts and names what changed, from facts. With 20 or more plain messages it offers "Brief me", private, by the person's own model, each point with its source. |
| **Own bot** | Never inside a channel. "Ask" with its name opens the bot's own page with that one message. Its proposal goes into the box as a draft. It never posts. |
| **Forward** | A copy with writer, words and files. Who can read the original sees "changed since" and "Open"; who can't gets no hint where it came from. Leaving a private channel: one line says who will read it. |
| **Delete** | At once, for everybody, no question. The writer's row says "You removed a message" with "Write it again", which puts the words back in the box. Replies stay under "Message removed". Deleted wins over edited. |
| **Edit** | In place, with "(edited)". Changed on two devices at once: the first to arrive stands, and the other text stays in the box of the device it was written on. |
| **Reactions** | Several per person. Holding a message on the phone: three and "more". Holding a chip names the people, me first. On the desktop that is pointing at it or going there by keyboard, and a button after the last chip adds another one. Polls have votes of their own. |
| **Faces and pictures** | A bot always has its face, never a letter. A person has the picture of their Mousse ID, or another one they chose for this Group, and a letter only when they have neither. Everybody in the Group sees the same one. |
| **Names in the words** | A person or bot named in a message is a chip in the sentence itself, with its face and colour, and not a second time under it. |
| **Naming somebody** | One list for people and bots, the best match first, then who wrote last. A person's whole name typed counts too, a bot's never does. `@channel` only in the channel's own box, `@here` once the app shows who is online. What names me stands out, with "@You" in it. Named in a muted channel: silent until each channel has its own settings. |
| **Profile card** | Press a picture, a name or a chip. A person: picture, name, role, their bots here, and "Message". A bot: face, name, whose it is, who can use it. On my own card I change my picture for this Group, or go back to the main one. |
| **Direct messages** | A channel with only its two people (or few). Header and box say "Only you and Priya". Listed under the Group's channels. Not the private conversation of today, which the Group's owner reads too; that one keeps naming its readers. |
| **Saved and reminders** | One thing. A reminder is a saved message with a time, or "when the answer changes". |
| **Search** | On the device, answers at once, says how far back it has looked, keeps going. Never asked of the server. |
| **Status** | A word and an emoji with an end. No dots. Quiet hours are private and per Group. |
| **Send** | Quietly (no alert) first. At a fixed time later, held by the server. |
| **Phone** | The dock stays: Threads, Bots, Groups. Activity and Search sit at the top of Groups. In a channel no dock. Replies take the whole screen. |
| **Not built** | A 2 GB limit, invitations for ten, guests, switches per role and bot, a debate screen, calls. |

**Small things that make it feel good.** Emoji pop and the number rolls, with a light tap in the hand. A bot's face nods when its work is done. Two people with the same emoji: the second peeks out from behind the first. The timestamp says "Copied" for a beat. Found words are underlined for a moment. The last thing in Activity: the tick finishes, then "Nobody's waiting on you." Paste a link over words and they become the link. All of it still with reduced motion.

## Underneath: messages, and what is true about them now

There are two things.

- **A message** takes the next number in its channel, as today. A reply is a message that names its parent.
- **A change** is the newest signed state of one thing about one message: its words, that it is removed, its chosen answer, and later its pin, its work, a vote. It takes no number in the chat. The server keeps the newest one and stamps it from a clock that only grows, one per channel.

Reactions already work this way: a version per message, a change clock, live delivery from it. A first version made every change another row in the chat. Two reviews broke it, nearly always for one reason: each reader had to put the present together from rows it might not have.

### What is signed

**The message stays as it is.** Its text, mentions, files and long text keep their records, so nothing that waits to be sent, no file and no bot has to be converted. One record is added beside it, `context-v1`: the parent, whether the reply also stands in the main list, the people named in the message, and `@channel` or `@here`. It enters the message's identity only when it is there, so the identity of every older message is unchanged.

**A change is one new record, `change-v1`:**

- Signed header: Group, channel, id, target message, class, person, device, time, the fingerprint and the time of the target message, `seen` (the version of that state the author had), `ref` (another message with the version of its words, such as the chosen reply), the bots the new words still name, and the fingerprint of the body.
- Body beside it: the words. An edited message goes out with these instead of its first words, which no device gets any more. Files and names stay bound to it by its fingerprint. Long words are uploaded in parts, as in a long message. Clear today. When channels are encrypted, the fingerprint is of the sealed bytes and the header names the key, with no other format.

**What the server learns, on purpose:** which message a reply or a change belongs to, and its class. Never the words, once channels are encrypted. The plan of 25 December kept that inside too. Without it the server can't erase every version of a removed message, count what is unread, or keep a bot from answering an old question.

### Rules

1. **The server decides once.** In the transaction that accepts a change it checks the author's rights now, that the target still exists, and `seen`. No device decides again from today's roles. A device checks the signature, and that words are signed by their writer.

   | Class | Who |
   |---|---|
   | words | the message's writer |
   | removed, final | the writer, the owner of the bot that wrote it, an admin |
   | answer | who asked; with the work block also who has the work |

2. **A page is complete by itself.** It is read in one transaction: the messages of the main list, or of one message's replies, each with its changes, its reactions, the number and last people of its replies, and the clock at that moment. What doesn't fit in one answer of the server (a chosen reply, many reactions) is named in it, and the device asks for it by its ID. The page says which numbers it covers, because the main list skips replies that stand only under their parent. An old message opened from a link is right in one trip.
3. **Catching up and live are one stream.** The device subscribes from its own clock and gets every changed thing once, in its newest state, in the order of the clock. New ones follow in the same order, so a live change never overtakes a missed one. Only this stream moves the device's clock, never a page. A page older than the device's clock is read again. The stream also says when older messages expired. An older state never replaces a newer one.
4. **A server restored from a copy is noticed.** Each start of the server that changes a channel notes a random name with the channel's first number and clock in it. The device names the last one it saw, with its number and clock. If the server doesn't know it, or never got that far in it, the device throws away its copy of the channel and reads again. A device keeps the removals it signed as long as the Group keeps messages, and sends them again to a restored server, so a backup doesn't bring back what somebody deleted.
5. **Nothing is overwritten unseen.** If `seen` is not the newest, the server refuses and returns the newest. The text stays with its writer. A choice of an answer is refused too when the reply it names was edited since. Removing needs no `seen`. The receipt of every change stays as long as its message, so the same change sent twice is answered and never applied over a later one.
6. **Removing** takes the words, every version of them, files, mentions, reactions and other changes in one transaction. The receipt stays, with the fingerprint of every record the message had, so a retry never brings it back and is still answered. The signed "removed" stays at its number. Replies stay. If the message was a chosen answer, that choice ends in the same transaction, and the question says so. A device that hears it erases its own copy, files included. *Limit, said plainly in the help:* forwarded and saved copies, devices that never come back, and backups keep what they have, and the bytes on the server's disk go at its next clean-up.
7. **Gone means gone.** A change to an expired or removed message is refused and the text stays in the writer's box. A reply whose parent expired stands under "an older message that is no longer kept".
8. **Unread** counts messages in the main list that others wrote and that are not removed. Replies have their own place per person and parent, and count for the writer of the parent and for people who wrote there or were named. Reading the main list never marks a reply as read that stands only under its parent. One that stands in both is counted once, in the main list. A change is never unread. It alerts nobody, except that the writer of a chosen answer is told.
9. **A bot answers a question once, and only the question as it stands.**
   - It is started only by a message. An edit that adds a bot starts nothing, and the edit box says so.
   - Its feed and history are the same complete pages. Its reply and its check before an act outside name the question and the version of the words it read. The server refuses both in the same transaction when they changed or are removed. It keeps which question a reply answers.
   - Edited while it works: it stops, throws its draft away and starts again with the new words, if they still name it. A refusal for changed words doesn't count as done, also after a restart. A reply that was already on its way is settled first. If it arrived, that was the answer.
   - An answer in several messages is checked at its first. The others follow it, unless the question is removed.
   - The check before an act outside is the last moment. What passed it is finished and counts as done, and the bot says that the question changed since.
   - Edited after its answer: nothing starts again. The answer says "Answered before the question was edited". Answers from before the update say nothing, because it isn't known.
   - Bots that were asked by a bot are bound to the first question's words and to the reply that asked them. If either changes, they stop. That a bot was already asked under a question stays known when the reply that asked it is removed, so none runs twice.
   - It answers where it was asked: in the main list as today, or in the replies.
10. **One update for everybody.** Server, desktop and phone ship together, and the Group's file says the version it needs. An older app shows "Update Mousse" and keeps what was being written. Sessions already open are checked again at that moment.

**Reactions** keep their table, now one row per person and emoji, written as "this emoji, on or off", and share the channel's clock. **Private replies** keep their own numbers, readers and encryption. Editing and removing there comes with direct messages. **Topic, names and roles** are settings of the channel, not changes.

**Pictures** are put in the Group by the person's own app, small and signed by them. So they work on Mousse Plus and on somebody's own server alike, and showing a message asks nothing of another server. The picture follows the one of the Mousse ID until the person chooses one for this Group. The server keeps only the newest, the list of members names its fingerprint, and a device asks for each picture once and keeps it. Only members can read it, and it goes when it is replaced or when its person leaves. A bot's face is given by its owner's app, as today, also for a personal bot. A bot without one gets a face worked out from its ID, the same on every device.

**Mine** (read places, saved, reminders, drafts, sections, quiet hours) is one private row per person and thing, the same on all their devices, never seen by others. **Passing** (typing, online) goes over the live connection and is never stored. **The device's copy** holds all messages of the channels I read, encrypted at rest, with a word index. It is wiped for a channel the moment the server refuses it.

### Tests that must exist

Each is a sequence that broke an earlier version.

- An edited message with a file and a mention is removed: no version of its words or bytes can be read from the Group again, and sending it again answers the first receipt.
- The question is edited after the bot's last check and before its reply arrives: the reply is refused, and the bot starts again. The same for a bot asked by that bot, and for an act outside, up to its last check.
- The bot's reply arrives, its receipt is lost, then the question is edited: one answer, no error, no second run.
- A removed bot reply that had asked another bot: that bot doesn't run twice.
- The question is edited between the two messages of one answer: both are there.
- The chosen reply is removed: its words leave the question too, on every device.
- The connection drops with a removal waiting, and a newer edit happens on return: both arrive, also when the app is closed between them.
- An old page arrives after a newer change: the old words never show.
- The server is restored from a copy, then goes on past the same numbers: the device reads again, and a message removed after the copy is removed again.
- Main 8, reply 9, main 10: reading to 10 leaves 9 unread for the writer of its parent, and no page is refused.
- A message is edited: a device that reads it for the first time never receives the first words.
- Two devices edit from the same version; one is offline: neither text is lost.
- An answer is chosen while its reply is edited: refused, and the new words are shown.
- A change waits longer than the Group keeps messages: refused, and the text is kept.
- Twelve edits on one unread message: the channel shows that message and one unread.
- A Group from before the update opens with every message, file, reaction and bot it had.
- The picture of a Mousse ID changes while the app is closed: every Group has the new one after the next start, except where the person chose another.
- A picture is replaced, or its person leaves: its bytes can't be read from the Group any more.
- A message names two bots, where one name begins with the other, and one of them again in code: each chip is the right one, and code stays code.

## Order

Tracked in [#4499](https://github.com/mousse-agent/mousse/issues/4499). Each step ships to both apps and both kinds of server, with pictures and a run of the bots people already have.

1. **Fast and safe.** [#4483](https://github.com/mousse-agent/mousse/issues/4483). Messages waiting to be sent survive closing the phone app. Every message shows its time. Reactions and files on the phone. Bots' faces, names as chips in the words, and the profile card.
2. **Replies, edit, delete, Use this answer.** `context-v1` and `change-v1`. Several reactions. People can be mentioned, not only bots. Pictures of people, because the servers are updated once.
3. **Find and catch up.** The device's copy, search, Activity, Saved with reminders, pins, mark as unread, the New line with facts, notifications that follow all this.
4. **Work with a name on it.** Work block, hand over, sources of a job, "waits for you", Ask your own bot for a draft, links to agents' work.
5. **People.** Direct messages, status and local time on the profile card, typing, all channels in the sidebar, the empty Group. Edit and delete in private replies.
6. **Fun and finish.** Polls, voice notes, forward, link cards, send quietly and at a time, Brief me, own emoji, compare two pictures.

## What was turned down

- **Every change as a row in the chat**, with the server blind to what it changes. See above.
- **A new signed form for messages too, now.** It would save signatures, but every waiting message, file and bot reply would have to be converted. It comes with encryption, which replaces the message's form anyway.
- **The later edit wins.** The earlier text could be lost when a device restarts in between.
- **A bot that answers again after every edit.** It would post twice, or repeat an act outside.
- **Forward as a link only.** A team must be able to pass words on, and copying by hand loses the files.
- **Some seconds to undo before a removal goes out.** A message sent by mistake must be gone now. "Write it again" covers the slip of a finger.
