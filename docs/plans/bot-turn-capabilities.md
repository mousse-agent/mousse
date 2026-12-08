# Bot turn capabilities: what a turn is told is what it may do

Status: decided, not started. Level 2 design (crosses bot messaging, the thread tools and the unified tool API).

## The problem

Personal bots, and the agents in the owner's threads, can't reliably talk to each other or act on their own:

- A bot that gets another bot's message often doesn't answer until the owner writes to it.
- A bot's work subagent is offered bot messaging, but every send is refused.
- Bots are told to use tool names they can't call.

There is no single bug behind this. Two things are decided in separate places:

- **What a turn is told it may do** is hand-written in many files: tool descriptions, instructions, notices, refusal texts and the changelog.
- **What it may do** is decided by per-turn rights keyed on old tool names, by address resolution, and by variant dispatch. Since the tool API was unified ([tool-api.md](tool-api.md)), old names such as `bot_send`, `work_*`, `subagent_*` and `question_answer` are unlisted variants of `thread_send`, `thread_read`, `thread_stop`, `thread_create` and `request_answer`.

Nothing ties the two together, so they drift.

An audit of master (b6e99eefe) found these contradictions:

| | Contradiction |
|---|---|
| F1 | `BOT_THREADS_READ_ONLY_TURN_NOTE` tells a turn started by another bot's message that `thread_send` and `thread_stop` are refused. But a reply to that bot, a note to its own work and a stop of its own work all run there. Bots obey the note and never reply. PR #2620 fixes the text. |
| F2 | A bot's work subagent holds `bot_send` and is shown the `bot:` form, but `botReachOf` returns `none` for subagents, so every send is refused. |
| F3 | The handoff choice says "sends it with bot_send", which is unlisted. |
| F4 | A refusal names `question_answer`, which is unlisted; the listed name is `request_answer`. |
| F5 | `contextPack.ts` names `work_start`'s slot, which is unlisted. |
| F6 | The pre-call check (`resolveCall`, used by Claude Code and Pi) and `registry.call` refuse the same bot send with different texts. |
| F7 | `work_note` is matched before `bot_send`. `thread_send {thread: "bot:X", intent: "note", runId}` becomes a work note, and the bot gets nothing. |
| F8–F10 | More refusals name `bot_send`, `subagent_start`, or say "thread_send does not reach bots yet". |
| F11 | A `turnKinds` refusal keyed on `question_answer` never applies. |
| F12 | Tests lock in F2. |

**What is wrong at the root:** rights are keyed on old tool names, while calls arrive under the unified names. The text each turn sees is written by hand in many places. Neither comes from one description of what the turn may do.

## Flows

1. The owner tells bot A "ask Beta about X". A messages Beta. Beta's turn answers A, A answers back, and so on until done. The owner reads both chats. A runaway exchange pauses for Continue or Stop.
2. In a thread, the person writes "ask alpha to check the relay". The thread's agent messages alpha, and alpha answers into that thread.
3. A bot's work, or a subagent of that work, tells another bot what it found.
4. The owner tells a bot "merge PR #123 once the review is in". The bot sets a wake on the review. When it fires, the bot reads the review, runs the commands (directly, through work, or through a thread) and reports, with no further word from the owner.
5. Bots on two of the owner's computers message each other. Each computer checks who wrote the turn and its device limits.
6. A tap on a question choice hands a saved ask to another bot.

## Rules

1. **What a turn is told it may do is exactly what it may do.** Every tool name or call form in model-facing text is one that turn can call. Every refusal points only to something that turn can use, or says the outcome in plain words.
2. **A bot can always answer a bot.** A turn that a bot message started can answer that bot, unless the target is paused or offline, or the exchange guard holds the message.
3. **Turns the owner set in motion act like the owner's own turns.** That includes a wake, a schedule, a question's default, a thread's message, another of the owner's bots, and work or subagents started from any of them. They act on the owner's threads, start work and run commands, within the bot's grant. Only work rooted in outside input (a webhook delivery) stays restricted (`WEBHOOK_ROOTED_REFUSED`). The owner's saved asks follow the same line: any such turn may start or continue any of them (`BotEngine.ownerRooted`); only a webhook-rooted turn keeps to the asks its event was given.
4. **A message to a bot grants nothing beyond the receiving bot's own grant.** Cross-computer checks (who wrote the turn, device limits, bot level) stay as they are.
5. **Exchanges and counts:** a runaway exchange between bots pauses for the owner's Continue, and no count becomes a lifetime limit. PR #2620 does this.
6. **Retries:** a retry of the same call (same clientRequestId) is one effect, under any name or form.
7. **Old names keep working when called, and only listed names are shown.**

Fixed:
- The cross-computer wire format: `bots.botMessage.send` and `bots.threadMessage.send`, with `from: {botId, name, chain}`, exactly three keys.
- Retry keys already stored.
- Windows, macOS and Linux.
- Runtimes that only call listed tools.

Free: which names are listed to which turn, how rights are computed, and where text is generated.

## Decision

The base is Neon's proposal, with three grafts from Astra's.

### The shape

1. **One table of operations** (`src/shared/toolOperations.ts`). An operation is one thing a call does:
   - `bot.message`
   - `bot.work.note`, `bot.work.stop`, `bot.work.start`
   - `threads.create`, `threads.send_work`, `threads.send_note`, `threads.stop`, `threads.read`
   - `thread.reply_origin`
   - `request.answer`
   - `queue.enqueue`

   Each names its listed tool and call form (for example `bot.message` is `thread_send` with `thread: "bot:<name>"`), the old names and argument translators that map to it, and its handler. This replaces the variant matching in `toolAliases.ts`.
2. **One classifier.** `classifyCall(calledAs, args, turn)` picks the operation before anything happens, in a fixed order:
   1. An old name called by name. `bot_send` is always `bot.message`.
   2. A `bot:` address. This is always bot messaging, and extra `intent: "note"` or `runId` is refused as invalid arguments (fixes F7).
   3. The caller's own work and subagent forms.
   4. Queue forms.
   5. The thread operations.
3. **One capability object per turn.** `compileTurnCapabilities(facts)` takes the turn's facts from the bot engine (or the run engine, for threads): what started it, its lane and role, its grant, its devices, a handed ask, and whether it is rooted in a webhook. It returns a decision per operation (allowed with a scope, ask first, or denied with a reason) and the bot reach. It replaces `turnRefusals`, `threadsReadOnly`, `threadsAsk`, `botReachOf` and the `threadsAct` column of `turnKinds.ts`. The bot engine and `RemoteBots` stay the only owners of storage, delivery and cross-computer checks.
4. **Three consumers that decide nothing themselves.**
   - **Listing.** A tool is listed for a lane whenever any of its operations is allowed under that lane's owner-rooted grant, so lists stay stable across a chat's turns (prompt caches and runtimes that can't refresh tools mid-session keep working). A narrower turn (webhook-rooted) never shrinks the lane's list; its generated turn note states what is disallowed for that turn, and `evaluateCall` refuses any disallowed call.
   - **One evaluation path.** `evaluateCall` is side-effect-free and serves both the pre-call check and execution, so the two can't disagree (fixes F6). It normalises the name, classifies, checks capabilities, resolves the address with the turn's bot reach, and checks scope; only the execution path invokes the handler after evaluation passes.
   - **Generated text.** Turn notes, notices, refusals and suggestions come from the capabilities through `surfaceCall(op, caps)`. A note covers a tool that is partly allowed by saying both sides. A suggestion of something the turn can't use is left out.

### Grafts from Astra's proposal

- **Exact reply identity.** A turn started by a bot message replies to the sender's recorded, computer-qualified id, so two bots with the same name are never confused.
- **Passive thread replies.** `thread.reply_origin` is bound to the verified thread that messaged the bot. It delivers information that waits while the thread is idle, and never interrupts a running turn.
- **Retry identity across spellings.** The resolved recipient is pinned. Both stored key prefixes are checked before a new effect is made (`thread_send:` and `message_parent`'s), and an uncertain remote retry reuses the original wire message id.

### Rejected

- **Astra's base, with per-turn tool listing.** It depends on every runtime refreshing its tool list mid-session, which is unproven on Codex, Claude Code and Antigravity. Neon's stable per-lane listing avoids that.
- **The smallest patch alone,** fixing F1–F12 by hand. It is cheap, but the next tool change or turn kind brings the drift back. It is still worth shipping first as a stopgap; see the slices.
- **Making wakes, schedules and bot-message turns read-only on the owner's threads.** Both proposers suggested this, and the owner declined. A bot the owner set in motion must be able to finish the job (flow 4).

### Marks

Both proposals were marked against the rubric before reading them side by side.

| Criterion | Neon (base) | Astra |
|---|---|---|
| Every piece of state has one owner | met: the capability object belongs to the compiler, the facts to the engine | met |
| Rules kept by structure | met: one evaluate path and generated text | met |
| The next two features fit: bots replying in shared chats, more addressed targets | met: a new operation is a row in the table | met |
| Each part can be replaced on its own | met | met |
| No compatibility layer without a slice that removes it | partly: old names stay by rule 7; reading both receipt keys has no end date | partly: the same |
| A new turn kind or call form touches one table | met | met |
| One test can check told = allowed for every turn kind and form | met: the capabilities can be enumerated, and an alias-lint test is included | partly |
| An older computer keeps working | met: no wire change | met |

## Slices

0. **Stopgap.** Ships before the new structure:
   - Fix F2: subagents can reach bots.
   - Fix F3–F5 and F8–F10: name only listed forms.
   - Fix F7: refuse a `bot:` address mixed with work-note arguments.
   - Turns started by another bot's message act on the owner's threads, like wakes and schedules (rule 3).
   - Add a test that fails when model-facing text names an unlisted tool.
1. **The thin slice.** Operations and the classifier for the `thread_send` family. The capability object for `bot.message` and the `threads.*` operations. `evaluateCall` for both entry paths. The read-only note generated from capabilities.
   - Check: ask alpha to ask Beta, then confirm that Beta answers and alpha answers back with no owner message, and that a subagent of alpha's work messages Beta, on Claude Code and Pi.
2. **The remaining families.** `thread_create`, `thread_stop`, `thread_wait`, `thread_list` and `request_answer` move into the table. `turnRefusals`, `threadsReadOnly`, `threadsAsk` and `botReachOf` are deleted (fixes F11).
3. **Text.** `botMessageInput`, `threadMessageInput`, the custom slots line and every refusal are generated through `surfaceCall`. Add `thread.reply_origin` for flow 2.
4. **Flow 4 end to end.** A bot told to merge a PR after review merges it with no owner message. Add cross-computer tests for flow 5.

Not checked without hardware: flow 5 across two real computers, and Antigravity's tool listing (coordinate with PR #2576).

## Worth revisiting when

- A runtime can refresh tools mid-session. Per-turn listing then becomes possible.
- A new kind of outside input, besides webhooks, starts bot work. It needs the same treatment as webhooks.
