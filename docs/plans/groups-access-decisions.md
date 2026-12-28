# Groups access history, personal bots and recovery

**Proposed decisions for the owner.** This adds questions to the [permissions proposal](groups-permissions-architecture.md) (§§3, 4 and 15) and the [base plan](groups-where-teams-work.md) (§§11.2–11.4). Those documents retain their existing status. Accepting these recommendations would settle product behaviour only. Wire formats, migrations, protocol clearance and release each require separate evidence and approval.

Sam can mention Design without learning which bots Design can use. After Sam loses admin rights, even a delayed reply to an earlier edit must withhold the list of people who can use a bot. After Sam revokes a phone, restoring yesterday's server must keep that phone out even if Sam's other devices are offline.

## Decisions requested

| ID | Recommended choice | Consequence or alternative |
|---|---|---|
| D1 | Keep the existing role directory available to current full members for mentions and the people picker. Only the Group owner and current admins can see who holds a Group bot right, including the mapping from roles to rights. | Hiding all role membership would also change mentions and the picker. Guests get no unrelated roster or device history. |
| D2 | Owning or running a Group bot gives no extra access to holder lists. Only the personal bot's owner manages its private grants. | A runner needs scoped evidence for the exact action. If it cannot check that evidence, it cannot act. Giving every runner a full list would widen disclosure. |
| D3 | Keep private activity, recipients and grant details out of member-visible events and history. Allow ordinary role announcements within their existing audience. | Review the information revealed by timing, counts, change classes, retries and watch reasons before approving any encoding. |
| D4 | Treat a member's filtered answer about what they can ask as guidance for display. Recheck permission before disclosure and at commit. | A local action needing independently verifiable authority waits for that proof. A server assertion alone cannot replace shared Rust access rules. |
| D5 | Treat rights found only on the serving disk as unconfirmed for restricted work, including during migration. | A restore may temporarily block private answers, approvals and key release. Allowing them from the restored copy could revive a revoked right. |
| D6 | Require fresh evidence from the keeper and an independent witness for client catch-up. | If either is unavailable, protected work waits. Previously authorized local copies remain readable. Keep drafts local. The owner must accept the outage behaviour and confirm independent placement for Plus and self-hosting. |
| D7 | Record the bot kind immutably at registration. Only the authenticated owner can admit a personal bot. | Older peers without explicit support cannot admit one. Local possession of a key cannot determine the kind. |
| D8 | Bind the initial Group authority and subsequent device changes to signed records. Existing Groups without that authority stay ineligible until verified enrollment. | A server setting or a database upgrade alone cannot enroll an existing Group. |

## What can be contained immediately

The planned member log lets members replay signed entries. A plaintext right carries its holders. Relaying that entry would defeat the filtered rights read. Keep such writes disabled. Permit only explicitly reviewed entry kinds for the requesting audience. Refuse the entire requested page on a sensitive, unknown or mixed entry. Never remove a position, rewrite a signed body or report an empty success. A prefix cannot authorize anything. A reader starting after a blocked position still needs verified continuity from a trusted anchor.

Check the live device, membership period and authority on every page, retry and protected release. Serialize the release decision with revocation. On demotion, departure, account switch or watch replacement, cancel work, drop cached editor views and discard late replies. Previous recipients may have saved what they already saw. No further history or receipt may restore their old visibility.

Apply these rules to direct and hosted clients, phones, bots, logs, exports and recovery. Deny guest access to a general member relay until it can prove the necessary scope. Reject unconfirmed or partially migrated rights with `cannot_check`. Preserve pending operation IDs for reconciliation. A refusal at a new cursor can itself reveal activity. This is emergency containment only. Keep confidential writes off until otherwise identical histories with and without private changes are indistinguishable to outsiders, including page boundaries, errors and retries.

## Architecture requiring separate review

### One order with limited disclosure

Keep a single signed access order. Bind the Group, protocol version, writer generation, position and predecessor to an opaque commitment for each confidential change. The keeper and writer must retain durable evidence sufficient for deterministic replay, without exposing personal bot grants or private conversation bodies. Authorized readers verify disclosed bodies against the same order. Group editors get Group bot rights. Private conversation records remain scoped to their readers. Personal grants stay in the owner's sealed stream.

Protocol reviewers must specify how to hide small, enumerable holder sets throughout the chain, including receipts and head proofs. They must decide how private changes remain indistinguishable from ordinary traffic or padding, who can obtain historical openings, and how a runner verifies completeness after a role change without receiving other people's rights. A fixed-size field alone does not answer these questions. Do not enable a dependent action until shared Rust replay and its permitted projection agree at the same confirmed head.

### Personal bot admission

Negotiate support before registration. Bind the immutable kind, fresh bot identity, Group, channel, owner membership period, signing device and operation ID to the authenticated choice. Refuse a moderator registering a personal bot for someone else. Only verified legacy Group bot records may use the old default. Reject ambiguous records, missing negotiated fields and downgrade attempts.

Keep the personal bot hidden and unusable until registration and its sealed owner record are both durably confirmed. Bind consent to the exact snapshot shown to the owner, including Group owner, selected membership periods, role IDs and join IDs, abilities, resource versions and tool approvals. Before committing, compare those dependencies with live authority. If they changed, stop and request fresh consent under a new operation ID. Never rebuild a pending grant from today's roster. Bind local IDs and selected skills privately. Keep personal instructions, memory, files, sign-ins and account labels out of Group records. Every new ability starts at Only me. Private notes start at Nobody and each answer needs consent.

An identical retry resumes the same operation and returns the original bot ID after current authorization. Changed intent under that ID conflicts. A lost acknowledgement leaves the operation unresolved until reconciled. Allow abandonment only after proving the operation has not committed and recording a durable terminal outcome that excludes any later commit. If the outcome is uncertain, keep it pending and inactive. Neither a delayed acknowledgement nor replay after abandonment may activate the bot. After admission the owner can read, narrow and reapprove grants. A changed or missing tool stays paused. Removing unrelated access must still work offline. Role growth needs new consent for personal bots. Departure removes access immediately and rejoining cannot revive it.

### Creation, devices and authenticated catch-up

At creation the owner's signed first record must bind the Group identity, initial authority, writer and generation, and the approved keeper and witness identities. Verify the owner's identity independently of server configuration. Reject substitution and reuse of one authority as both keeper and witness. Define succession, key rotation, handover and existing Group enrollment before migration. Fence the old writer and suspend dependent releases on an unverified transition.

Bind each device change to its person, membership period, device key, prior confirmed state and operation. Require the new device and an authorized existing device, recovery credential or trusted issuer for addition as in §11.2. Retire removed keys permanently. Apply the base plan's concurrent removal rules in either delivery order. Block pending removals immediately. Check the exact eligible device and bot recipients against the signed key record before sealing and again at commit. A member ID alone cannot authorize all that person's devices.

**Publication must also protect the interval between sealing and upload.** No stale writer may receive newly submitted content in a form a removed device can decrypt, even if the final commit refuses it. The [base plan experiments](groups-where-teams-work.md) reproduced this failure with checks on both sides of upload. Protocol review must establish where authority and release are made indivisible and measure the availability cost before dependent work proceeds.

On every start and catch-up verify fresh challenge responses for the exact Group, generation and confirmed history from both named authorities. Verify uninterrupted signed entries and receipts from a trusted anchor. Persist the highest confirmed generation, position and head per Group and device across restarts. Reject a lower generation, rollback, forks and gaps. Refresh if authority moves during replay. Require independent current evidence even on a new device with no saved position.

D6 adds a third independent authority beyond the base plan's writer and keeper. A confirmed revocation must survive restoring both writer and keeper to an earlier state with every honest peer offline. The keeper must durably record access changes before success. Never confirm while the witness lacks the evidence needed to enforce that guarantee. Specify the witness acknowledgement point, recovery from lost replies and authenticated repair of lagging copies. Identical retries must be idempotent. A conflicting entry at the same position must stop recovery. A restored keeper cannot declare itself current. If all three stores roll back together, local agreement cannot establish freshness. Require an independently retained current record or remain closed. Prove separate failure and restore control, including who can restore which copies, before relying on this topology.

## Acceptance evidence

Start with one Group, an editor, an ordinary member with two devices and one Group bot. Grant through a role, revoke the grant, demote the editor and restore an old writer with the other peers offline. Capture only synthetic evidence. Run these focused checks before broad CI.

| Case | Required result |
|---|---|
| D1–D4, direct, hosted and phone | Inspect decoded reads, picker, mentions, events, errors and receipts as editor, member, guest and non-editor runner. Only editors see the holder mapping. No unrelated guest roster. No private activity signal. |
| D1–D5, stale authority | Demote between pages, during save recovery and just before delivery. Replace the watch and rejoin with a new membership period. No late list, stale permission or restored grant. |
| D3–D6, continuity | Try mixed pages, boundary cursors, missing or reordered positions, a changed head and an unsupported kind. Compare paired histories with and without private changes for outsider-visible differences in cursors, errors, retries and notifications. No partial authority. Valid signed history replays unchanged and agrees with the authorized view. |
| D5–D6, recovery | Restore before and after confirmation, lose an acknowledgement, repeat it, interrupt catch-up and restore keeper plus writer with the witness current. Refuse stale startup, preserve the floor after restart and allow only the reconciled writer. Test a spent invitation and a revoked right. Separately delay the witness before confirmation (no success), lose the reply after confirmation (one original receipt on retry), and disconnect the witness (no new protected release). |
| D7, admission | Crash after either write before the other completes. Restart after abandonment, replay the request and deliver a late acknowledgement. The bot stays absent. Add Kim to Design after consent and before retry. Kim gets nothing without fresh consent. Repeat with a changed owner or tool. Verify one visible bot only after success, owner-only readback, paused tools and offline revocation. |
| D8, creation and devices | Substitute a key, omit genesis, remove a phone after sealing but before upload and restore a pre-removal writer including memory. Inspect what reaches the old writer even on a refused commit. It must receive nothing the phone can decrypt. Deny the retired device content, keys and approvals while preserving the eligible second device. Check exact recipients and old-writer refusal. |

Use existing native wire and recovery suites, then locked builds of the same fetchable Spaces revision on desktop, phone and Plus. Run isolated Linux image recovery with matched engine and fixture, paired control and Group copies, and post-cutover removals. Record physical independent recovery separately from simulations. Require independent protocol review of the final formats, established HPKE library and default suite interoperability, final revision review and owner approval before any rollout.
