# Ask the owner's computer to add a personal bot

**Decision requested.** Allow a directly paired phone with Full access to propose a personal bot for a Group and check the outcome. The owner must finish on the computer that runs the bot. This adds three routed calls and a durable request record to [D7](groups-access-decisions.md). It preserves [phone and hosting parity](groups-where-teams-work.md) without moving the bot key.

## Authority and disclosure

The existing desktop permission handlers accept local windows only. Keep that restriction, including for `groups.personal.add`. The new methods use version 2 of each method on the existing authenticated paired connection. Offer them only with verified native admission, owner journal and terminal exclusion support. Otherwise hide the action. This blocks release until both direct and Plus flows work.

On every request, before returning data and at confirmation and commit, verify the originating device is still the owner's directly paired phone with Full access. Check authenticated device identity, full control, the original starter and absence of agents, bots and intermediate devices. Bind the request to that device, original pairing and uninterrupted Full access period, computer, profile, authenticated owner login, Group, membership period and signing device. Never trust a supplied member ID as evidence. Recheck the active Group and channel and current permission to add the bot. On mismatch give only `not_available`. Discard late replies after a change. Revocation permanently invalidates pending confirmation, even after reauthorization. Reconcile submitted work privately. A new grant cannot inherit the old request.

A second authorized phone sees ordinary catalogue changes after admission. It cannot learn about another phone's pending request. Scope queues, IDs and status to the authenticated caller binding. Use distinct internal journal identities for different callers even if they supply identical IDs. A guessed foreign ID behaves like an absent ID.

## How a request names the Group

By `memberId` alone: the owner's member ID, which the Group's server gives them once for each Group and which is the same on all of their devices. A `groupId` belongs to one device, so the phone's own says nothing to the computer. A `spaceId` would not do either: a private Group has none, and the phone has none for a hosted Group it joined.

- The computer finds its own Group in the last whole list it read of them. If it read none since it started, such as without a window, it reads that list once, as a window does. It opens and joins none for this.
- A Group it is not in, only heard of or was removed from is `not_in_group`. The phone then offers no adding through that computer.
- A server makes these IDs and could copy one from elsewhere, so with two such Groups it is neither: `not_available`. So it is while a Group that can't be read now may be the one.
- It only names the Group. Every check above follows, with the member ID compared to the authenticated one.
- Answers name the Group by `memberId`. The computer's `groupId` stays there, and the journal goes on by it.

Version 1 named the Group by the phone's `groupId` and never worked between two devices. A phone that knows only version 1 offers nothing with a newer computer, and its request is `not_available`. A phone that knows version 2 offers nothing with an older computer.

The phone offers it by the access level alone: Full access. Read-only and Off are refused all three calls, and the computer names no version of them there.

## What the owner sees

1. `groups.phone.personal.list` takes the member ID. Return only the owner's existing public bot choices and permission template, snapshot ID, roles version and readable role directory at that version. Include only this phone's unresolved operation and bot references, one per pending bot. No private bot instructions, skill bodies, credentials or unrelated grant lists.
2. `groups.phone.personal.add` takes the member ID and the original personal add choices, including channel, bot, snapshot ID and operation ID. It queues a request. It cannot admit a bot. Allow each phone one outstanding request per bot in the Group, with no limit on the total; each still expires after its ten-minute deadline. Two phones can independently queue the same available bot. Neither reserves the bot against the other. Serialize final admission by owner, Group and bot. Only one can commit. After admission close competing requests as stale without naming another phone. Reject a second request for the same bot without prompting.
3. The computer builds a read-only sheet from the verified catalogue and original request. Display and bind every effective choice, including the authenticated phone, bot name and public description, Group and channel, Group owner as reader, everyone or specific people and current role members, selected skills and versions, private-note permissions, each ability and version, autonomous action choices, resource scope and exact tool approvals. Make the selected skill text reviewable locally and bind its contents in the consent snapshot. Reject any choice the sheet cannot represent. Only the owner's local Add action followed by successful system confirmation may invoke local admission. Bind confirmation to that one request. Recheck the original native and desktop snapshots, including role joins. Never refresh consent silently.
4. `groups.phone.personal.status` takes member and operation IDs. Both add and status return the current state. Show `confirm_on_computer` while waiting, `adding` while processing, `added` with the bot ID only after both D7 confirmations, `refused` with a safe reason only for a proven terminal outcome, or `unknown` when unresolved. No admission on timeout or automatic fallback to another computer.

## Recovery

Before sending, the phone durably saves the operation ID and minimum routing and account binding in protected local storage. If saving fails, send nothing. Keep the ID until the same authorized caller receives and acknowledges a verified terminal outcome. Store no filled sheet or bot key in this record. On restart query status for retained IDs even when the pending list is empty. Never automatically resubmit a lost choice.

A phone can crash after saving the ID but before sending the request. For an authenticated status check, look up the ID under the original caller binding and serialize that lookup and any exclusion with admission in one journal transaction. If admission won the race, return its actual state. If the journal proves the ID was never reserved, durably exclude it so even a delayed add cannot succeed. Only then return `refused` with `expired`. If the read, exclusion or commit is uncertain, return `unknown` and keep the ID on the phone. A lost refusal is recoverable by status after restart.

Before acknowledging a request, durably reserve its ID and exact intent digest in the owner journal with the caller binding and a fixed ten-minute deadline. Keep the filled sheet in memory. An identical retry returns current state without another prompt or extending the deadline. Changed intent conflicts. The list supplements recovery of unresolved requests. A disconnected phone queries status with the same ID.

Adding the bot changes rights in the Group, which ends the session that adds it, often before its answer is read. The computer then looks for the bot in a new session with every check of its own, as it does after a start, and runs it. It does not wait for the phone to ask: the phone may be put away.

Serialize confirmation, expiry, refusal and restart recovery with native admission. If the computer loses the unconfirmed sheet, close the reservation. On decline, failed system confirmation, stale choices or expiry, require durable terminal exclusion before reporting refusal. All entry points, including delayed local window retries, must honor that exclusion. Journal absence alone proves nothing. If submission may have started, reconcile the original operation under D7. While uncertain, keep the bot inactive and report unknown. Reconcile before accepting new work after restore. Preserve terminal evidence against rollback and replay. Require a new ID and fresh review for changed choices.

## Release evidence

- On Android and iOS against direct and Plus Groups, verify the real sheet and system check, one visible bot after success, owner-only grants and the same ID after a lost answer. Confirm the key stays on the computer.
- Refuse access to another phone's request, indirect calls, agents, revoked pairs and changed logins during list, prompt, confirmation and delivery. Revoke and restore Full access before delayed confirmation. Verify it cannot commit.
- Compare a second phone's list, add and status for an available bot with and without a pending request on the first phone. Repeat with identical operation IDs. Verify equal observable behavior before admission and at most one committed bot.
- Crash after saving the ID and before sending. Race status with a delayed add in both orders. Fail the journal read and exclusion write separately. Restart after a lost refusal and verify the exclusion still holds for that phone only.
- Drop the final answer after commit, restart the phone with an empty pending list and recover the original result. Repeat after refusal and after switching accounts. Verify a failed local storage write prevents submission.
- Vary each consent field independently. Verify the sheet shows the exact change or rejects it. Change skill text under the same name during review and verify the old approval fails.
- Change role joins, Group owner or tool before commit. Verify no grant. Repeat with a changed intent under the same ID, concurrent duplicate calls and a full queue.
- Restart each side before and after submission. Race expiry with confirmation. Restore an old copy, retry from a surviving window and deliver a late acknowledgement. Verify no activation after terminal refusal and no false refusal when the journal is unavailable.

This proposal requires owner approval and independent protocol review before activation. It grants no release authority.
