# One job per owner ask

The owner can keep chatting while a bot handles a job notice or wake-up. An unrelated notice could see the owner's new message in recent chat and make a second thread and item. The launch keys were scoped to the calls, and both calls succeeded. [Issue #2459](https://github.com/mousse-agent/mousse/issues/2459)

## Rules

1. An owner-message turn saves its ordered list of asks in one transaction. A second save reads the same list, including after a restart.
2. Each ask has one item. The launch request and its destination are saved before the thread or work starts. An ask can have one active attempt.
3. Retries use the saved request and the same keys for creation and the first message. An uncertain result stays with its original destination. An explicit new attempt requires a known end to the previous one.
4. The current grant and device limits apply to a retry. A narrower device limit cannot widen the original receipt.
5. A wake or notice can act on work named by its saved trigger. Recent chat gives context. A journal reference gives no authority to start work.
6. Existing items and thread links keep their IDs. A bot move keeps saved asks and leaves unresolved launches on the computer that owns their receipts.

## Design

Mousse saves an ask ID for each position in the first accepted list. One record reserves its item. Another stores an attempt and its frozen request. A new thread uses the attempt key in the existing create and first-message receipts. A handoff to an existing thread uses the same rule for its first send. If the launch finishes before the ledger write, recovery uses those receipts to fill in the same job and item.

Notice scope comes from the jobs and wakes the engine delivered. A wake on a time or pull request can carry the saved ask ID. A clarification tap can continue the saved ask attached to that question. More work for an ask goes to the thread it works in and keeps its job, and a restart's cut-off is carried on once ([continuation](bot-owner-ask-continuation.md)); a notice from a previous attempt cannot start it again. A separate promise in a bot reply can still be tracked without authorizing a launch.

The level-3 design compared a saved full list to assigning ask IDs as launch calls arrive. The full list handles reworded replays while allowing more than one ask in a message. Assigning IDs at launch is smaller, but an extra call may allocate an extra slot.

The guidance council chose to put the save-first rule in the instructions and replace conflicting tool wording. The lighter alternatives put it in tool descriptions or a per-turn status line. All three judges preferred giving the bot its first step before launch and naming which work notices may continue. A changelog entry tells existing bots once.
