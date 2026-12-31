# Owner answers relayed by a bot

When a thread a bot started asks a question, the owner can answer it in the bot's chat, and the thread gets the owner's
own words marked as the owner's. Today the bot can only pass the answer on in its own words. `approval_respond` and
`request_answer` mark free text "From <bot> (not the user)". The thread then never learns that the owner decided, and
the bot may paraphrase.

Level 3 design. The council voted 2–1 for proposal B (Sol and Astra; Fable chose C). C's exact-row delivery and target
receipt are grafted in, and so are A's whole-message rule and redaction checks.

## Rules

1. The bot stays the actor. A relay uses the bot's grant, reach and device limit, and the thread's own rules, exactly as
   its `approval_respond` does. Owner provenance never becomes a user answerer: it does not mark a run as started by a
   person, and it never settles an approval.
2. Only words the owner saved, bound to the question the owner saw, are relayed. Mousse binds them when the owner submits:
   a tap on an option, or a reply to the question's bubble. A loose "yes" binds to nothing.
3. The relayed text is the saved message, byte for byte. No excerpt, no rewording, no whitespace changes.
4. Only plain questions whose origin is on an allowlist can take a relay. The allowlist is checked against the
   in-memory request when the question is settled, never against the public view. Slice 1 allows only Mousse's own
   `question_ask` with `wait: true`.
5. A typed answer stays typed even when its text equals an option id. A tap names the option it chose.
6. A stale, forgotten, edited-away or misbound source fails closed: nothing is sent, and the bot is told why.
7. A binding is consumed at most once, under any call key. A retry of the same call replays its recorded outcome. A
   crash between settling and recording reports "uncertain" and never sends again.
8. Forwarded words stay out of automatic handoffs, forks and the search index. Mousse keeps them in one place, the
   answered row; the `question_ask` tool row keeps a fixed line instead. That copy follows Forget, a wipe of the bot's
   history, a reset and a purge. A fork of a thread holding one never branches its provider session. The words a model
   already received stay in its provider session. Mousse says so and does not claim otherwise.
9. The owner's words are forwarded as they wrote them, even when they hold a value saved as a secret (the thread's, the
   bot's or the profile's store): when the owner types a key into an answer, they mean the thread to use it, as with a
   key they paste in chat and say to use (#3133). A value saved as a secret is masked in the row wherever it is kept or
   shown, as every transcript string is, including one saved after the relay. The words the thread's model already
   received stay in its provider session.
10. A thread question shown in the bot's chat closes once the thread no longer waits on it: answered there, withdrawn,
    or its run ended. At startup every shown question whose request is gone closes, because a waiting question never
    outlives the process that asked it.

## Chosen shape (B, with grafts)

- **Showing the question.** The bot calls its chat `question_ask` with `threadRequest: <requestId>`. Mousse reads the
  live request and fills the bubble with the canonical prompt and option labels. The bubble names the thread. The bot
  writes none of the question. Options that can't be buttons (more than five, or a label too long) are listed in the
  bubble as plain text from the question's own data (`thread.options`), each label exactly, every space and line break
  kept and no Markdown read, and the owner answers in words. Two threads asking the same words are two questions. Refused
  unless all of these hold:
  - the thread was started by this bot and is supervised by it (`supervisorOf`)
  - the request is a waiting question from the allowlisted origin
  - the request has exactly one question (or up to three, shown as one card: "Several questions in one card")
- **Binding.** The owner taps an option or replies to the bubble. The existing `bots.chat.send` transaction records the
  owner's row as the question's `answer_message`. That row and the question's relay target, together, are the binding.
- **Relaying.** In the turn the owner's answer started, the bot calls `request_answer` with
  `{ requestId, ownerReply: <bot question id> }` and no `answers`. Mousse checks everything again, all synchronously:
  - the bot owns the question
  - the target named in the question matches the request
  - the question is answered by the owner
  - the owner's row is in this very turn (exact-row delivery, from C), and the turn has read it: a reply that joined a
    running turn counts once its note is applied
  - the row is not redacted and has no attachments

  Mousse then reserves the binding in `bots.db` with the id of the thread row it
  will write (so Forget finds that row even after a crash before the next step), settles through
  `UserQuestionService.settleOwnerRelay`, writes the row and the target receipt in `run.db` with the outcome, and marks
  the binding delivered.
- **What the asking agent gets.** The `question_ask` result keeps the answers map: the exact words, or the chosen option
  id. Next to it, a `relayed` block names, per question:
  - who answered (the user, in their chat with the bot)
  - how (typed or tapped)
  - the source link

  No wrapper is needed, because this origin's result format is Mousse's own. `relayed` comes first, so a result cut to
  its head still says so, and the transcript keeps the tool row's output as a fixed line (`keptToolOutput`): only for a
  call of Mousse's own `question_ask` (any runtime's spelling, and the old names the registry still takes, such as
  `ask_user`), and only for a result of that shape, however it is spaced (pretty, compact, re-serialised). Once a
  streamed result is known as relayed, that call's row (known by its id, never by the fixed line) keeps nothing streamed
  after it. Any other tool's output stays as it is.
- **Transcript.** One system row, saved at once. Its `content` is a fixed line without the owner's words. Its
  `ownerRelay` field holds the words and the source. The chat draws it as the answered-question row: "Answered in your
  chat with <bot>", the exact words, and an Open link to `mousse://bot/<id>/message/<messageId>`; the same link opens
  that message where an agent cites it. Handoff skips system rows. The search index sees only the fixed line.
- **Forks.** A fork whose source holds a relayed answer is portable: the adapters branch the whole provider session,
  which holds the words.
- **Forget.** Redacting the owner's row blanks the `ownerRelay` words in each thread the binding reached, and saves the
  thread at once; it counts as done only once that save succeeded (a failed save puts the row back and leaves it to
  do). The row then reads "Forgotten". A binding that was not yet consumed then fails closed. A binding left reserved
  by a crash is reached by the row it named.
  - Forget runs after the chat's Forget, the memory admin's Forget, a reset, a restore from the trash, and at startup.
  - A thread in the trash keeps its row to do: a restore would bring it back, so the restore carries the Forget over.
  - Wiping the bot's history and a reset blank every delivered row first, then close every binding not used yet. A
    purge does the same, and is refused until every row is blanked, so its sweep tries again.
  - Where each binding stands (`owner-reply:` in `bot_memory_state`, no words) outlives a wipe, so none is reused.
- **Closing stale copies.** The question service's `cleared` event withdraws the bot's open copy of that request; its
  bubble reads "No longer needed".

## Several questions in one card

A waiting `question_ask` card can ask up to three questions (the most a card holds). A bot shows such a card to its
owner as one bubble and passes the answers on with one call. Every rule above holds, for each answer. A request with
one question keeps the shape above, unchanged. What changes:

- **Showing.** `threadRequest` takes a request with one to three questions. A request with more is refused with a
  clear line, so the check stays right if the card's limit grows. With two or more, the bot's question keeps every
  question in the thread's order (`relay.parts`): its words, its options, and its buttons when they fit, by the same
  rule as one question. The bubble names the thread. Under it, each question in the thread's own words, with its
  buttons (or its options listed as plain text, as above), and an "Other…" field for words. Then one Send, which stays off
  until every question has an answer.
- **Binding.** Send is one owner message (`bots.questions.answer` with `answers`, one per question in the card's
  order). It is written in the same `bots.chat.send` transaction that answers the question with every part
  (`answer.card`): a tap names its option's label (bound to that option's id), and typed words are kept exactly as
  typed. The message's text lists the answers for the chat and the bot. The parts are what the relay reads, and Forget
  drops them with the message, as it drops a single answer. These bind nothing: a reply in words to the card's
  bubble, a tap on one answer alone, and answers that leave out or add a question.
- **Relaying.** `request_answer { requestId, ownerReply }`, as for one question. Each check runs once for the call;
  then each answer must name an option the thread offered, or be words that are not empty. `settleOwnerRelay` takes
  every answer and settles the request with all of them at once, or refuses and settles nothing.
- **What the asking agent gets.** The answers map has every question. `relayed` names each one, and how it was
  answered (typed or tapped).
- **Transcript.** One row for the card: one binding, one row, so Forget finds it as before. `ownerRelay.parts` holds
  each question and its answer. Forget blanks the words of every part.
- **Not in this slice.**
  - A question that allows several options (`allowMultiple`) takes one option or words, as a single question does now.
  - Answering one question of a card on its own.
  - An app that does not draw cards shows the questions as text, with nothing to tap. The owner answers in the thread.

## Rejected

- **A, bot names any owner message.** It proves whose words they are, but not which question they answer. A "yes"
  written while two questions were open could go to either one.
- **C, `thread_send` settles questions too.** It adds a second way to settle a question, which then has to repeat every
  `request_answer` check. Slice 1 uses only `request_answer`.
- **A wrapper inside the answer string, for every origin.** Not needed where Mousse owns the result format. It is still
  needed for providers' own ask tools (slice 3).

## Council marks (summary)

Criteria:

1. One owner per state.
2. Structure enforces the rules.
3. Remote work and bot-work relays fit.
4. Parts can be replaced independently.
5. Compatibility layers have a removal slice.
6. No false owner attribution.
7. Existing authorization kept.
8. Retry, queue and Forget.

| Proposal | Marks |
|---|---|
| B | Met on 1, 2, 4, 6 and 7. Partly met on 3 and 8. Not met on 5, which no proposal named. |
| C | Met on 1, 2, 6 and 7. Partly met on 3, 4 and 8. |
| A | Not met on 5 and 6, which decided against it. |

Revisit when:

- a provider's own ask tool needs relays, which needs the wrapper design of slice 3
- remote bots answer threads on another computer

## Slices

1. **Local, waiting `question_ask` (this slice).** Everything above. Verified by
   `tests/run/ownerAnswerRelay.test.ts` and `tests/bots/ownerAnswerRelay.test.ts`.
2. **Questions asked without waiting (`question_ask` with `wait: false`).** Settled through `OpenQuestions` in run.db.
   - Settling is a database transaction, so the target receipt can be written in the same transaction as the answer,
     and the uncertain window closes.
   - The answer reaches the thread's inbox, so the inbox copy must carry the `ownerRelay` field and follow Forget too.
3. **Providers' own ask tools (Claude `AskUserQuestion`, Codex `requestUserInput`).** Their answers are plain strings,
   with no room for structure.
   - Needs a Mousse-written envelope with a per-message nonce end line, so the owner's words stay byte-identical.
   - Before either origin is added to the allowlist, it needs a recorded check against the real CLI version.
   - Codex option ids equal their labels, so a typed answer must always go through the envelope.
4. **`thread_send` with owner provenance.** Ordinary send admission, the queue and the agent-message limit stay as they
   are.
   - The binding is a visible "Send to <thread>" choice the owner makes, not a reply to a question.
   - A queued item must check the source again at dispatch.
   - Editing the queued item drops its provenance.
5. **Remote bots and threads on other computers.** The destination checks the binding by pulling from the bot's
   computer, bound to node and destination. A pushed label is never trusted. Approvals stay refused there.
6. **Bot work's own `question_answer`.** It adopts the same source resolver instead of model-typed text, and `relayAnswer`'s
   whitespace collapse is removed.

Not in any slice:

- **Untagged tool approvals.** Several callers ask a tool approval as a plain question with no `ApprovalTag`
  (`AgentChatService`, `MmsWorkflowAgents`, `MmsAgentExecutionService`, `scheduledAgent`). The relay allowlist excludes
  them by construction, but the gap they leave for `approval_respond` is a separate fix.
- **Provider sessions after Forget.** Mousse cannot remove words a provider session already received.
