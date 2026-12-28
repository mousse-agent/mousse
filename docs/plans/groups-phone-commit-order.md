# When a phone request becomes a completed admission

**Owner decision requested.** May the owner's computer make the final, durable admission decision after the Group has prepared the exact change? This orders the decision against loss of phone access on the same computer. It changes which event counts as commit for [phone requests](groups-phone-admission.md). Keep [D7](groups-access-decisions.md) consent and disclosure rules. No new phone calls, signing authority for the phone or key transfer.

## Why a reply cannot decide this

In the Spaces candidate `3ce3686`, `spaces-store/src/apply.rs` enables the bot in the server's approval transaction. The desktop records `approved_at` after the reply in `mousse-spaces-client/src/groups/personal.rs`. The reply can be lost. The server can also receive an approval sent before a local revocation only after it. A local receipt counter cannot distinguish those orders. Later removal cannot prove that the bot was inactive.

## Proposed order

1. Keep the owner's local review, Add and system check. Require negotiated support on both sides. Prepare registration and the sealed owner record durably. Keep the bot hidden, unable to log in, read, answer, use tools or obtain keys. Block every older approval path for that registration. Bind one preparation to the exact D7 snapshots, operation, owner, bot and writer generation. Keep the phone identity and authorization details private to the computer.
2. Require verified evidence that both preparations are durable and that the Group authority dependencies are still valid at decision. The Group must serialize conflicting changes with the preparation. Never delay a safety revocation to finish an add. If continued validity cannot be established, stop. A cached roster or an earlier successful read is insufficient.
3. On the owner's computer serialize one durable commit or exclusion with the actual Full access and pairing changes, including revocation while offline. Recheck the original binding, login, membership, watch, signing device, deadline and exact consent in this step. Only a committed decision can release the owner's single-use authorization for that preparation. An asynchronous notification after a settings write cannot establish the order.
4. The Group may publish only with that authorization. Apply exactly the prepared bot and grants together, at most once. Recheck current authority and refuse a superseded preparation. Later Group removals and changes still take precedence. Keep publication recoverable by the same ID. No added result until publication is verified. Never use a fallback approval or reconstruct consent.

**If revocation wins**, no authorization can be issued, even after regrant. The prepared bot stays inactive. **If commit wins**, later phone revocation ends access to the request but does not undo admission. The bot may first appear after the phone is revoked if delivery was interrupted. This delayed visibility is the product tradeoff for the owner to approve. Only an authorized owner can reconcile it. A new phone grant receives no old result.

## Failure and recovery

An unreachable host before commit leaves the request pending and inactive. An unreachable host after commit leaves publication unverified. Report unknown and reconcile privately. A lost publication reply may hide a completed publication. Never infer inactivity from that reply. Report refusal only with durable evidence excluding all later publication. Reject a delayed decision after exclusion. Preserve a committed operation against a competing local or phone add for the same bot.

Require rollback-resistant evidence of the decision and the original authorization period before issuing or accepting a replay. Fence restored writers and restored owner state until reconciled. If ordering, preparation validity or uniqueness is uncertain, allow no new activation. Expose no other phone's queue, identity or intent to the Group or another phone.

## Proof required before implementation clearance

- Independently review how the two authorities serialize conflicting changes during a partition, how preparations are fenced and retired, and how a restored computer proves that a grant or decision is current. These mechanisms and wire records remain open. If they cannot meet the guarantees, keep the feature blocked.
- Exercise both orders around registration, sealed record, decision and publication. Drop each reply, disconnect the host, restore older copies and restart each side. Inspect actual server visibility, login, reads and grants throughout. Require zero activation when revocation wins and exactly one eligible bot when commit wins and authority remains current.
- Repeat with stale consent, role rejoin, owner or device change, expired requests, duplicate submissions, two phones using the same ID and a competing local add. Verify retry and permanent exclusion after regrant.
- Demonstrate successful admission and recovery on direct and Plus Groups with matched clients. Test real local consent separately from simulated prompts. Require independent protocol review and owner clearance before changing wire behavior or activating anything.
