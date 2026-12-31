# A bot is one person

Tracking issue: #3620. Related: #2153 (the chat always hears you), #2705 (one assistant), #2287 (one online status).

## The problem

A bot's chat is built from several speakers that each post and each show their own live state: the chat turn, every background job, a separate turn that rewrites a job's report, wake-ups, and Mousse's own status notices. Nothing decides what the owner sees next, or whether they are even looking. "What the bot is doing" is spread over about ten overlapping fields in the bot summary, and the window works it out again in eight places. "Offline" is guessed by each turn from a 4-second test connection, which a busy computer fails.

What people see: several thinking bubbles at once, "waiting on you" twice, a reply followed by a question that repeats it, bursts of questions whose buttons stay on screen after they moved on, updates piling up while they were away, and "Waiting for internet" (twice) when the internet is fine.

Measured on one owner's bots over two weeks:

- 392 times two bot messages landed within 20 seconds of each other. 88 were a reply and a question from the same turn, 33 a question after a question, and 28 a job's report followed by a second reply from the report-rewrite turn.
- All 6 "Waiting for internet" notices came while other bots were replying within the same 3 minutes. In 5 of them, 7 to 20 turns were running at once; 2 is normal.

## The design

A bot is one considerate person: one presence, one voice, one thing that needs you at a time, and it notices whether you are reading.

Underneath, the chat turn and background jobs still run side by side, so the chat stays free while work runs ([bot-always-free](bot-always-free.md)). That split never reaches the screen. The service decides in one place what the bot is doing, what needs the owner, and whether to speak now or wait. The window and the phone app only draw it.

```
Before                                   After
chat turn  → bubble, reply, question     all turns ─► presence: one live bubble
job A      → bubble, report, question               ─► voice: one message per turn,
job B      → bubble, notice, question                  held while you type, grouped while you're away
report turn → second reply                          ─► needs-you slot: one item at a time,
questions keep live buttons                             closes itself
```

### Presence

The bot summary (`summary()` in `src/mms/bots/chat/projection.ts`) gains one `presence` field: a named state (free, typing, working, needs you, offline, paused, stuck), the one line to show now, and which job it is about. The window, the sidebar and the bot's hover card draw it and nothing else. The renderer's own guesses (`presenceOf`, `botRowLine`, `botCardStatus`, `workBubbleLine`, `workState`, `resumedWork` in `botChatShape.ts`) go.

The lists of jobs, threads and background commands (`work`, `threads`, `watchers`) stay as data for the jobs list, voice mode and thread approvals. Only the status fields (`state`, `stateText`, `needsOwner`, `waiting`, `chat.offline`) are replaced. The phone app reads those fields, so they stay until it moves to `presence`; removing them is a follow-up slice.

### One live bubble

The chat shows at most one live bubble: the newest job's line, with "+N more" when several run. There is no "waiting on you" bubble, because the needs-you slot says that. Offline is this bubble's line, never a posted message. The header is where you see what the bot is working on: under its name, a line drawn from the same presence names the job, thread or background command it runs, with "+N" for the rest, says it is typing, or says what it waits on you for. It says "free" when nothing runs, and never repeats offline or paused, which the chat says once. Clicking the line opens the full list. The sidebar shows a live line only for bots whose chat is not open.

### One voice

- A turn posts one message. The exception: when the owner writes again after a reply that hands over a file, that reply is posted at once and the next one follows it. A turn that asks keeps its text, files and cards in that message and attaches the question to it; there is no second question bubble.
- A reply interrupted by the owner's next message is not posted. The continuation is told its draft was not sent and answers both messages in one reply. The prompts that now say "your reply so far was already sent" change with it.
- The report-rewrite turn (`prepareWorkReplies`, `workReply`, `managesReport` in `BotEngine.ts`) goes. A job's own report is the reply. A managed owner-ask item closes when that report lands, which the rewrite turn used to do.
- Wake-ups, thread messages and other bots' news keep their own lane, so the owner never waits behind them. Their messages wait until the owner's running turn has posted, so replies never interleave.

### The needs-you slot

Questions, permission asks, held actions, thread approvals, secret requests, computer-use setup and held bot messages all show in one slot above the message box, one item at a time. Each item is drawn by the card it has today: the action card keeps its full masked details, hidden-path and repeat-send warnings, and folder and server asks keep their own controls. Questions asked together in one turn are one item. The slot never changes while it is on screen; what arrives meanwhile shows next.

Bubbles in the history never carry live buttons. A question shows its words there, and a closed one leaves one quiet line.

A question closes when it is answered, withdrawn, its job ends, the owner taps Skip, or, for a chat question, the owner writes something else. Reminder messages ("Still need your answer") go, for questions and held actions alike. Defaults for small choices that are easy to undo stay.

The message box stays free. Typed text goes straight to a job only when exactly one plain question is waiting: no action choices, no thread question card, no grouped item. Otherwise the chat turn reads it and passes an answer on with `question_answer`, which voice mode also relies on. Reply on a question still answers it directly, as it does today.

### The bot notices you

The window and the phone report whether the owner is here and reading, typing, or away. Reading is already tracked (`bots.chat.markRead`); typing is new.

- While the owner types, and until their message has its answer, no update they haven't seen posts: job reports, notices and wake-ups wait. The reply to their own message, which they watched stream, posts at once, and so does anything that needs them. The hold ends 10 seconds after the last typing signal when no message comes, and after two minutes at most, so a closed laptop or a long answer never holds a bot forever. Held messages post right after the answer.
- What the owner read stays. Every finished text of the bot's turn is a message, in the place it was read, also when the owner writes meanwhile; the next answer follows it and never replaces it.
- What the bot says or asks of its own accord follows [`bot-asks-one-thing.md`](bot-asks-one-thing.md): updates are quiet lines, and questions wait above the message box and come up one at a time. Output of schedules is never folded: the owner asked for it.

### One honest internet monitor

One monitor for the whole service replaces each turn's own check.

- Online when any turn got data from a remote provider in the last minute, or a check succeeds. Data from a model running on this computer never counts.
- Offline only when nothing remote got through for a minute and two check rounds fail. A timeout counts as a failure only when nothing else got through, so a dead Wi-Fi is still caught while a busy computer is not.
- Offline is a state on the turn, for chat turns and jobs alike, driven by the monitor. Everything waiting for the internet carries on when the monitor says it is back.
- Provider timeouts and "provider unavailable" errors are provider failures with retries, never "offline" (`isConnectionFailure` in `connectivity.ts` no longer decides it).
- The per-turn checks in `BotEngine.ts` go: the double check before sending, the early check, per-turn retry timers and the posted offline notice.

### Asking less

The asking rules in `src/mms/bots/instructions.ts` change: act on clear instructions; ask only when the answer changes something costly or hard to undo; ask the most important question first and the next only after it is answered; put questions asked together in one card; close questions no longer needed; never ask to confirm what the owner just said.

## Slices

Each slice merges on its own and leaves the app working. Slices 1 and 2 share no part of the design and run in parallel; 3, 4 and 5 run in order.

| Slice | What a person notices | Depends on |
|---|---|---|
| 1. One honest internet monitor | No "Waiting for internet" while the internet works; when it is really down, one line, and work carries on by itself | — |
| 2. One message per turn, fewer questions | No reply-then-question doubles, no second reply after a job's report, fewer questions | — |
| 3. One presence, one live bubble | One live bubble at most; status said once | 1 |
| 4. One needs-you slot | One thing to answer at a time; no stale buttons | 3 |
| 5. The bot notices you | Nothing posts while you type; one grouped view when you come back | 4 |
| Follow-up (phone app) | The phone reads `presence`; the old status fields are removed | 3 |

## How we'll know it works

- Two jobs that both need the owner: one live bubble, and one item in the slot at a time. Answering leaves no buttons in the history.
- Writing about something else while a chat question is open closes it, with no options left on screen.
- Typing while a job is about to post holds it until the message is answered. A typed answer to the one waiting question moves the job on within a second, with no "Got it".
- Away while three jobs finish, then back: one grouped view and one notification. A scheduled digest still arrives as its own message.
- 15 or more turns at once with the internet up: no "Waiting for internet". With the network off: one line, and work carries on when it is back.

## Risks

- Grouping could hide something important. Anything that needs the owner goes to the slot and is never grouped.
- A wrong typing signal could make the bot feel slow. The hold always ends 10 seconds after the last signal.
- The same files change in open PR #3347 and in the unmerged `remove-bot-compat-and-shims` branch. Whichever lands second resolves the overlap.

## Decided against

- One queue for the owner's turns and wake-ups: the owner would wait behind a running wake-up.
- One generic card for everything that needs the owner: it would lose the action card's safety checks.
- Sending all typed text to the waiting job: it breaks thread question cards, action choices, grouped items and voice mode.
- Rewriting stored messages to group them: it breaks paging, the bot's journal and Forget.
- Merging the three stores of owner asks into one table: it touches the permission boundary, so it needs its own design.
- Merging the chat turn and jobs into one runtime (#2705): not needed for these problems.

## Size

About 1,800 lines removed and 1,600 added in app code, with a similar net cut in tests.
