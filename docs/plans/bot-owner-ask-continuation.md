# Continue work assigned to an owner ask

An ask can already reserve one item and one launch. The launch gate also handles later sends, so it treats more work on the same thread like another launch. Its suggested alternative requires an active run, which an idle thread lacks. A tapped answer without an ask and a forwarded bot message lack saved start authority. A notice can find its assigned job and still be refused at launch. [Original fix](https://github.com/mousse-agent/mousse/pull/2466) · [Tracking issue](https://github.com/mousse-agent/mousse/issues/2541)

## Rules

1. An ask has one item, one current assignment, and one current job or work activation. A new run on the same assignment retains the job ID. A replacement attempt requires an explicit owner action and proof the earlier attempt ended.
2. Owner words, accepted action choices, and verified handoffs keep their actual source and device limit. A choice binds the operation and targets shown to the owner. A plain bot message conveys information.
3. Each delivered wake or notice can act only within the assignment, operation, and predecessor it received. New owner messages visible in chat supply context.
4. A restart recovery requires a recorded service interruption, the expected predecessor, current grant, and the relevant Stop generation. Manual Continue and automatic recovery can start at most one continuation of that predecessor.
5. An informational note can reach a related accessible job. It takes no job, item, or launch authority with it. A note to an idle job waits for its next turn.
6. First launches, continuations and explicit retries have stable receipts. Unknown effects stay with the computer that owns the receipt. Existing IDs and current device, project, and thread reach checks still apply.
7. A refusal reports the state and the available next action. A stopped job can be restarted by an explicit owner action. A held action names its existing request. A stale target names the current work when the caller may see it.

## Ownership and transitions

The owner chat and question service record the exact accepted action. The ask ledger owns the saved work, its current assignment and job, and its operation receipts. The activation engine attaches an existing assignment and permitted operation to a delivered turn. The destination Run Engine owns admission, the run receipt, and Stop. The thread inbox owns related notes.

A saved ask is assigned to one bot and destination before it can start. Reserve its first launch with the existing request and first-message keys. Later continuations reserve a new delivery on the same assignment. Freeze their payload and destination before sending so a retry replays the original operation. An idle thread can start a run for a same-ask follow-up. A thread with an active run queues it behind that run: a send under a saved ask never joins the running turn, because its ledger row settles on the run the send creates. The job projection and send settlement both use the canonical job binding before status is published. A previous run's outcome remains visible after the job resumes.

The destination checks recovery against Stop, the predecessor, and any admitted continuation in the same admission transaction. The Bot Engine must carry the recorded operation through the final grant and device checks. Existing restart admission only checks that the predecessor is terminal and that any uncertain effect was acknowledged. A throwaway test admitted two continuations of one interrupted run under different keys, while the same key replayed. Current queue tests show a saved Stop generation fencing old queue work after a restart. Use the destination fence for recovery and prove that it holds across manual Continue and missed acknowledgements.

An owner can assign work to another bot through an authenticated action that names the ask and receiving bot. Where the original action does not establish that pair, offer a card with the exact work and recipient. The home daemon is the sole writer. The recipient redeems a scoped assignment and gains no unrelated thread or automation rights. Linked devices use the same writer and authenticated delivery. Cross-device activation waits for proof that lost acknowledgements and older receivers preserve that boundary.

A real tap can start a new ask (one typed line of work) or restart listed jobs even when its question has no ask, or hand one of the bot's saved asks to a named bot on this computer (a handoff, not a new ask: the ask, its item and its ledger stay with the bot that saved it). A restart choice records the target job IDs when the card is posted, then saves one operation per accepted answer and target. A default choice has no owner action. A legacy choice can proceed if its saved action identifies the targets. A tap on a card with missing targets restarts nothing: the refusal tells the bot to ask again with `restart` targets, and the owner sees a replacement choice listing the jobs only when the bot asks again. The historical report confirms the tap and refusal, and durable target bindings for that card remain unverified.

Related notes use ordinary sender attribution. A passive note is posted to the thread and never steers it: an active run may receive it as a notice, and a turn that misses it leaves it waiting rather than starting another. An idle job takes a passive note pinned to its current assignment. Reassignment invalidates that deferred delivery. A stale run ID reports the state and offers a route to the current job where the sender has access.

## Decision

Three independent judges chose the single-writer assignment design. It keeps the same work identity through handoff and recovery, makes the owner action verifiable, and calls for a test that races manual Continue, recovery, and Stop. The version in which a recipient creates a linked ask and item makes identity ambiguous. The other single-writer version leaves the exact proof for plain-text handoffs unspecified and does not reconcile simultaneous manual Continue.

The selected design incorporates frozen follow-up payloads, per-target receipts for group restarts, and assignment-pinned notes. The council identified two necessary implementation details. Destination admission must coalesce competing continuations atomically. The job observer must recognize and retain the canonical job, including after a prior run ended. A delayed status event cannot create or reopen unrelated work.

## Proof and rollout

Start with a registered tool and a real test daemon. Launch from owner chat, let the target go idle, and continue on the same thread. Then interrupt the run, deliver its wake and notice alongside a new unrelated chat message, and race recovery with manual Continue and Stop. Inspect the transcript and stored IDs. Repeat with the acknowledgment lost between run admission and ask settlement. Prove the observer sees the canonical job before either order can create a duplicate row.

Next run owner taps and bot handoffs through their normal entry points. Compare genuine action choices with defaults, plain forwards, and narrower devices. Verify the related-note path with a busy, idle, and reassigned target. Check new operations across two daemons before enabling them on linked computers.

Existing asks, attempts, jobs, and first-message receipts keep their IDs. Preserve unsettled operations on their original computer during moves. Legacy reads can be retired once stored rows have been converted, unresolved receipts on older builds have settled, and peers without enforcement can no longer use the operation. Disable new assignments before rolling back delivery. Keep receipt readers until all in-flight effects are known.
