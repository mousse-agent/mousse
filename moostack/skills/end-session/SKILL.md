---
name: end-session
description: Use ONLY when the user explicitly asks to end the session — never on ordinary task completion, commit/push requests, or casual goodbyes. Preserves local work or publishes the chosen outcome and writes a handoff.
---

# End session

Use this skill only after an explicit request to end the session. Do not read all of [the shared team policy](../../../docs/team-workflow.md); read the section a step names when you reach that step: "Decide what needs tracking" (scope), "Testing scope", "Review and merge", "Failures and interruptions", "Local availability after merge", "Cleanup after merge", and "Writing PRs and issues". Use the outcome already requested. Do not ask again for commit/push/merge authority already given for this task.

Determine whether the work is local-only or intended for the shared codebase before publishing. For local PR testing, temporary integrations, or experiments, preserve the local result and report its location and verification. Do not create issues or PRs, push, or post GitHub handoffs unless explicitly requested. A request to end the session does not by itself promote local work into a shared deliverable. Apply the publishing steps below only to shared work or the specific publication requested.

For shared work, if the user only says "end session," briefly offer WIP handoff, ready for review, or ready to merge.

## Publish the selected outcome

Use [work](../work/SKILL.md) for inspection, verification and publication. Preserve unrelated edits. If there is no change, say so and skip publication.

- **WIP** — Keep the issue open and record the next step and owner.
- **Ready for review** — Mark the verified PR ready and add the `ready` label.
- **Ready to merge** — With merge authority, follow [merge and sync](../work/merge-and-sync.md). Report any unmet requirement and leave the PR open if blocked.

## Leave a durable handoff

For shared work, post this information on the existing issue, or the PR when no issue is needed (or update an existing current handoff); keep detailed verification in the linked PR. Create no separate issue just for session wrap-up:

```text
Status: WIP / blocked / ready for review / merged
Owner / next actor:
Branch, published commit, and PR:
Completed:
Verification: passed, failed, and not run
Decisions and blockers:
Next action: concrete step or command, including relevant files
```

Use "none" where appropriate. A fresh teammate should be able to continue from this record and the remote branch without the original machine or private chat.

Report links and the published commit to the user. If publishing or GitHub updates fail, state exactly what remains local or unrecorded; follow the shared failure policy.
