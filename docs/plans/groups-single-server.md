# Groups on a single live server

Architecture change for review before merge. Applies to desktop, phone, Plus and self-hosted Groups.

## What changes this phase

The access decisions D5–D8 previously required independent confirmation for restricted operations. A Group whose verified owner-signed initial record explicitly selects the local writer can use that writer without a keeper or witness. This includes private chat, approvals, personal bots and phone requests. Both clients verify the same authority through Spaces. Plus supplies the managed node and checks that the Group is still served under its current lease. A readiness response alone grants nothing.

Verify the owner, Group, writer and any applicable generation independently of launch settings. Local mode identifies the writer by its original signing key and has no separate writer generation. Keep the signed mode fixed. Never infer local mode from an absent record, a missing setting, a failed service or an unrecognized response. A Group naming independent authorities keeps those requirements. Existing Groups retain ordinary messaging and bot replies under their current rights. A Group without verified initial authority still needs verified enrollment for protected features under D8.

## Live decisions

The serving writer checks current membership, signing device, pending removals, exact audience and bot set, channel, rights and encryption epoch in the transaction serving or committing the operation. An obsolete or ambiguous choice cannot authorize an action. Keep private content encrypted and private grants sealed. The client checks current authority again before releasing results and suppresses stale responses.

For a local Group, verify a distinct writer-signed confirmation bound to the Group, original writer, revision, entry, content, exact readers, bots and encryption epoch. Reject a confirmation from another mode. Use the last actual role addition in that Group's verified history for join identity. Unrelated edits do not renew a join. A leave and rejoin requires fresh consent.

The phone may only request, list and check its own operation through its directly paired Full access connection. The computer alone reviews the exact selection, requires local Add and a successful system check, and holds the bot key. A receipt for a request cannot authorize publication. Keep all unresolved authorization-order and owner-record decisions separate.

## Ownership transfers

For a Group whose signed initial record selects the local writer, keep that authority after a verified ownership transfer. The same store must verify the current owner's authorization and the active successor's signed acceptance for this Group, operation and prior revision. Record the transfer, owner and term in one transaction. The store checks each authorizing device against the command receipt and verifies each successor's acceptance again.

After any transfer, including a return to the founder, require an unbroken chain from the founding owner to the active owner. Its last revision must equal the current term and cannot exceed the Group revision. Clients verify the chain and signed acceptances from `group.info` (field 6, keys 3 and 4, and field 7) and compare the active owner with their directory. A term number alone cannot prove a transfer. Groups transferred before the store recorded this history remain ineligible. Keeper Groups remain fenced after any transfer. See `spec/local-owner-transfer.md` in mousse-spaces.

Treat the owner as unchanged only in the original term with no recorded transfers. Revoking the founding device in that term blocks protected operations. After a verified transfer, the chain establishes authority even if the founder's device is later revoked. The revoked device itself remains barred.

Reject earlier approvals and pending writes tied to the previous term. Earlier grants need the new owner's agreement, even if ownership later returns to the original owner. Keep receipt access limited to authorized readers. A receipt issued before the current term cannot authorize a release. A transfer cannot enroll a Group or replace its named independent authorities. If the transfer cannot be verified, keep protected operations unavailable.

## Unsupported operation

**Restoring an older server backup is unsupported.** It can bring back revoked rights, removed devices and old approvals, or lose evidence that an action already ran. A local signature proves what the current writer recorded. It cannot prove that the server remembers later events. Do not put an old copy back into service as a current Group.

## Acceptance before release

Exercise direct and managed Groups without independent services. Use real clients to send and open encrypted messages, approve an exact request, and add a personal bot locally and from a paired phone. Check ordinary members, concurrent revocation, a removed device, changed joins, stale approvals and unsupported peers. Verify that a Group with named independent authorities cannot silently switch mode. Distinguish simulated prompts from actual system checks.
