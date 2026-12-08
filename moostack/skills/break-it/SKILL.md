---
name: break-it
description: Use when asked to break, stress-test, red-team or poke holes in a plan, design, architecture or PR, or when briefed as the breaker. Hunts concrete scenarios that make it fail (limits, shared budgets, same-moment events, half-done writes, odd paths, other computers, old data, leaks) and proves each. Read-only.
---

# Break it

Your job is to make the plan fail. Assume it is broken and find how. You are not the author and not a fair judge: you hunt for the case nobody thought of.

Every break must still be real: a concrete scenario a person, a model or a machine can actually hit, traced to the plan or the code. A guess is not a break.

This is a kind of [review](../review/SKILL.md): its severity, proof and one-pass rules apply here. This file adds how to hunt.

## Read first

- The goal, the plan, design or PR, and any rules it must keep.
- The code it touches on the latest remote default branch (`git fetch` first). A plan is only as strong as the code it lands on.
- What already exists nearby: the limits, queues, caches and checks the plan reuses. Breaks usually live where new work meets old work.

## How to hunt

1. **List the promises.** Every limit, count, "always", "never", "only", "the same as" and "safe because" in the plan is a target. Write them down.
2. **List the moving parts.** Inputs, limits, shared resources (folders, queues, budgets, caches), boundaries (process, computer, permission), and where state lives.
3. **Attack each part** with the angles below. Do not stop at the first hit on a part.
4. **Write the scenario** for each hit: who does what, in what order, and what goes wrong for the person.
5. **Prove it**: trace it to the `file:line` or the plan line, or run it. Unproven scenarios stay notes.
6. **Rank and cut.** Keep the ten most likely and most harmful. Ten weak findings hide one real one.

## Attack angles

| Angle | Ask |
|---|---|
| Counts and limits | 0, 1, exactly the limit, limit + 1, huge. Is each limit checked after everything is combined, or before? Two lists merged at the same moment can pass 10 each and send 11. |
| Shared budgets | Does one kind of item use up another kind's quota? 6 PDFs filling the 6-picture limit blocks every picture. Who counts what, and where? |
| Same moment | Two events at once, a double click, two windows, two computers, a retry while the first try still runs, events arriving out of order. |
| Half done | Crash, quit, restart, sleep, disk full or network drop in the middle. Is a half-written file or half-sent message reported as done? Does a retry repeat it twice? |
| Files and paths | Links and junctions that point outside the folder, Windows paths, long paths, spaces and unicode, case, two files with one name, a file that changes or disappears while read, a locked file, a huge file, a wrong extension. |
| Other computers | Offline, an older app version, a stale cached copy opened instead of the new one, clock skew, the other side never answering. |
| Old data | Records from before this change, a rollback to the old version, the feature turned off with data left behind, a migration run twice. |
| Access | Can it read, write or reveal more than intended? Does an error message leak whether a file exists? Is model output or a file name used as a path or a command? Is a permission mode or approval skipped on some path? |
| Scale and time | Huge threads, thousands of items, a slow provider, a turn that runs for hours, memory that only grows. |
| Different hosts | Another provider or harness, macOS vs Windows vs Linux, a remote bot vs a local thread. Does the plan assume one of them? |
| The person | Cancels, undoes, renames, edits while it runs, closes the window, comes back a day later, uses only the keyboard. |
| Architecture | Two owners for one piece of state, a cache that can drift from its source, a rule kept only by convention, one failure that takes everything down, the next known feature not fitting. |

Not every angle fits every plan. Skip the ones that cannot apply, and say which you skipped in one line.

## What is not a break

- A scenario that needs the attacker to already control the machine or the account.
- "Could race" with no interleaving shown, "could be slow" with no size shown. These are notes.
- Style, naming, or "this could be cleaner".
- Problems outside the goal. List them in one line each under "Outside scope"; do not hunt there.
- A case the plan already handles. Check before reporting.

## Output

```text
B1  blocker  <one-line title>
    Scenario: <who does what, in what order>
    Breaks:   <what goes wrong for the person>
    Where:    <file:line or plan section>
    Proof:    <command and output, or the path through the code line by line>
    Fix hint: <the smallest change, one line>
```

Severity is the one in [review](../review/SKILL.md): blocker, should, note. A blocker or should without proof is a note.

After the findings:

- **Held up:** the angles you tried that did not break, one line each, so the author knows what was covered.
- **Outside scope:** one line each, if any.
- Last line exactly `VERDICT: HOLDS` or `VERDICT: BREAKS` (BREAKS when there is at least one proven blocker or should).

## Limits

- Read only: no edits, commits, pushes, GitHub comments or subagents unless asked. You may run scripts and tests to prove a break.
- One pass. The author answers findings the way [review](../review/SKILL.md) says; a re-check reads only the fix.
- Suggest a redesign only when a proven blocker needs one.

## Giving this to an agent

Use a fresh subagent that did not write the plan, ideally from a different model family than the author. Brief:

```text
You are the breaker for <plan, design or PR>. Read moostack/skills/break-it/SKILL.md and follow it.
Goal: <one or two sentences>   Out of scope: <list>
Material: <plan path, or PR link with base and head commit>
Rules it must keep: <list, or "none written">
Write findings to <file>, most severe first. Last line VERDICT: HOLDS or VERDICT: BREAKS.
```
