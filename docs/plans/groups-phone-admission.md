# Ask the owner's computer to add a personal bot

**Decision requested.** Allow a directly paired phone with Full access to propose a personal bot for a Group and check the outcome. The owner must finish on the computer that runs the bot. This adds three routed calls and a durable request record to [D7](groups-access-decisions.md). It preserves [phone and hosting parity](groups-where-teams-work.md) without moving the bot key.

## Authority and disclosure

The existing desktop permission handlers accept local windows only. Keep that restriction, including for `groups.personal.add`. The new methods use version 1 of each method on the existing authenticated paired connection. Offer them only with verified native admission, owner journal and terminal exclusion support. Otherwise hide the action. This blocks release until both direct and Plus flows work.

On every request, before returning data and at confirmation and commit, verify the originating device is still the owner's directly paired phone with Full access. Check authenticated device identity, full control, the original starter and absence of agents, bots and intermediate devices. Bind the request to that device, computer, profile, authenticated owner login, Group, membership period and signing device. Never trust a supplied member ID as evidence. Recheck the active Group and channel and current permission to add the bot. On mismatch give only `not_available`. Discard late replies after a change. A different phone cannot discover a pending request or its outcome.

## What the owner sees

1. `groups.phone.personal.list` takes Group and member IDs. Return only the owner's existing public bot choices and permission template, snapshot ID, roles version and readable role directory at that version. Include only this phone's unresolved operation and bot references, one per pending bot. No private bot instructions, skill bodies, credentials or unrelated grant lists.
2. `groups.phone.personal.add` takes the member ID and the original personal add choices, including Group, channel, bot, snapshot ID and operation ID. It queues a request. It cannot admit a bot. Allow one outstanding request per bot in the Group and three per phone on that computer. Reject excess requests without prompting.
3. The computer shows a read-only sheet naming the authenticated phone, bot, Group, channel, exact people and role members, abilities, resources and tool approvals. Only the owner's local Add action followed by successful system confirmation may invoke local admission. Bind confirmation to that one request. Recheck the original native and desktop snapshots, including role joins. Never refresh consent silently.
4. `groups.phone.personal.status` takes Group, member and operation IDs. Both add and status return the current state. Show `confirm_on_computer` while waiting, `adding` while processing, `added` with the bot ID only after both D7 confirmations, `refused` with a safe reason only for a proven terminal outcome, or `unknown` when unresolved. No admission on timeout or automatic fallback to another computer.

## Recovery

Before acknowledging a request, durably reserve its ID and exact intent digest in the owner journal with the caller binding and a fixed ten-minute deadline. Keep the filled sheet in memory. An identical retry returns current state without another prompt or extending the deadline. Changed intent conflicts. A restarted phone recovers unresolved IDs through the list. A disconnected phone queries status with the same ID.

Serialize confirmation, expiry, refusal and restart recovery with native admission. If the computer loses the unconfirmed sheet, close the reservation. On decline, failed system confirmation, stale choices or expiry, require durable terminal exclusion before reporting refusal. All entry points, including delayed local window retries, must honor that exclusion. Journal absence alone proves nothing. If submission may have started, reconcile the original operation under D7. While uncertain, keep the bot inactive and report unknown. Reconcile before accepting new work after restore. Preserve terminal evidence against rollback and replay. Require a new ID and fresh review for changed choices.

## Release evidence

- On Android and iOS against direct and Plus Groups, verify the real sheet and system check, one visible bot after success, owner-only grants and the same ID after a lost answer. Confirm the key stays on the computer.
- Refuse a second phone, indirect caller, agent, revoked pair or changed login during list, prompt, confirmation and delivery. Compare replies for absent and inaccessible requests.
- Change role joins, Group owner or tool before commit. Verify no grant. Repeat with a changed intent under the same ID, concurrent duplicate calls and a full queue.
- Restart each side before and after submission. Race expiry with confirmation. Restore an old copy, retry from a surviving window and deliver a late acknowledgement. Verify no activation after terminal refusal and no false refusal when the journal is unavailable.

This proposal requires owner approval and independent protocol review before activation. It grants no release authority.
