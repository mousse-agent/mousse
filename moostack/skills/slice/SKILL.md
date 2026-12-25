---
name: slice
description: Use before starting tier 4–5 work that will not fit one PR, or when an in-progress PR outgrows one goal. Plans independently mergeable 1-day slices; does not implement.
---

# Slice

## 1. Write the rules first

Start the tracking issue with “Done when …”. Describe who can do what, under which conditions, and how to check it. For internal work, name the property to prove or the dependency to remove. Keep the original request visible when the plan changes.

For work on state, ordering, retries, spend or permissions, write the rules the code must keep before cutting anything: five to ten sentences, each one checkable. "A result is marked as told only after the turn that read it ends." "A hold that is never used is never charged."

The rules go in the tracking issue. The implementer lists inputs against them ([test-the-claim](../test-the-claim/SKILL.md) section 4), and the reviewer checks the diff against them. Edge cases found one review at a time are almost always a rule nobody wrote down.

## 2. Cut the slices

- Start with the smallest complete case that works through the normal entry point. For example, let one type of document survive save and reopen before adding more types. Keep incomplete cases out of reach.
- A prerequisite may land alone when it is safe on its own. Name the case it unlocks and why they need separate PRs. A migration may have to reach every writer before any reader switches.
- For a replacement, include switching callers, checking the result and retiring the old path. If two paths must coexist, write down why, who still needs each and what lets you remove the temporary one.
- Keep each PR independently safe to merge. Aim for a day. Split by case when work grows. Keep changes together when splitting would leave a broken intermediate state.

## 3. Order them

For each slice write: what it depends on, the files it will change, and how it is verified (named tests and the direct check).

- Slices that share no files and no dependency run in parallel. Two slices that change the same file run one after the other.
- No stacking. A slice branches from the default branch after the slices it depends on have merged. If it must start earlier, it branches from that one slice's branch, the PR says so, and nothing is built on top of it.
- Shared counters (a migration number, a contract version) are assigned in the plan, so two parallel slices never take the same one.

## 4. Keep the plan in the issue

Keep the ordered checklist in the tracking issue. For each PR, link the result and mark what it proved. When resuming, start at the first unmet condition. If time runs short, show what remains and the effect of cutting it. Changing the order is fine. Dropping a requested outcome needs agreement, even when it has a new issue number.

Check the combined result against “Done when” before the final merge. Confirm the target branch contains that result before reporting completion. A test using a private flag proves only that configuration. If the goal was a pilot, verify it for the agreed pilot audience.

## 5. Check the plan once

Run [check-related-work](../check-related-work/SKILL.md) on the plan's paths. A tier 5 plan gets one read by someone who did not write it ("Reviewing a plan" in [review](../review/SKILL.md)). Work that has no settled architecture yet goes through [design](../design/SKILL.md) before it is sliced. Other plans need none. No rounds, no scores.
