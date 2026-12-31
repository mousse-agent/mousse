# A bot asks one thing at a time

Issue: #3620. This is how it works now, on the computer and the phone. The methods are in `docs/bots.md`.

## Why

A bot that worked while its owner was away posted a wall: one long report for each job, wake-up or thread message, with its questions buried inside. In one real chat, 25 of 38 reports that asked something had no buttons. Shorter reports are still a wall, and so are cards. A coworker asks one simple question when you have a moment and keeps the rest for later.

## What the owner sees

- **One question a message.** Several questions of one report become a message each.
- **What the bot asks of its own accord waits above the message box**, in its own words with its likeliest answer. More than one opens as a list, the newest first. Nothing in it lands in the chat by itself.
- **One of them comes into the chat when the owner opens it** or comes back to the app. Opening it again soon, or while that one still waits, brings up nothing more.
- **Tap a question in the list** and the list closes. The question shows in the chat, with what it is about above it and all its answers under it.
- **Their own words go where the question is.** "Other…" is a field in the question's row. With words in it, it takes the whole row, and Enter answers that question alone.
- **One reply to a message that asked several answers them all.** The bot reads which words answer which, and asks again only what they leave open.
- **Not answering is not a no.** A question never expires and never holds up other work. The bot comes back to one once, when what they talk about is settled. Only "later" means leave it.
- **What the bot says of its own accord with nothing to ask** is one quiet line in the chat. One that says more opens on a tap. It notifies as before, but the bot never brings it up.
- **In a voice chat** a new question is said aloud, one at a time, since nobody reads a list while talking.

## How it works

- `ownAccord` (`src/mms/bots/activation/unattended.ts`) says whether a turn is the bot's own: a job, a wake-up, a thread's message or other bots' news started it, or work that such a turn started. A reply to the owner never is.
- `BotChatProjection.post` marks a message of such a turn that asks as `waiting` (`bot_messages.waiting`). A waiting message is left out of the chat while its question is open. It comes in the chat page's `open` list and counts as unread. A question that needs the owner's permission is never kept back.
- `bots.chat.bringUp` puts one at the end of the chat, as if posted now. With a message id it is the one the owner picked. Without one the computer picks the newest, or none: not while the bot answers or the owner types, not within 5 minutes of the last message (`BOT_VISIT_GAP_MS`), and not while the last message still waits on the owner. All devices share that one answer.
- An answer to a waiting question brings it up first, so the chat reads question, then answer.
- `aside` on a message says that the bot said it of its own accord. The apps draw it as the quiet line (`quietLine` in each `botChatShape.ts`), unless it asks, shows a picture or a file, or is what a schedule or reminder brought.
- `bots.questions.answer` answers one question, by a tap (`choice`) or in words (`text`). `bots.chat.send` with `replyTo` answers every question still open on that message, and the bot's input names each one before the reply (`answeredTogetherLines`).
- How the bot words it is up to the bot: `BOT_IF_NEEDED_RULE` and the open questions block in `instructions.ts`. No code reads its words to find questions.

## Left out

Going quiet about results the owner never opens. It needs real use first.
