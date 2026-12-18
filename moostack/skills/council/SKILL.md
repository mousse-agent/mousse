---
name: council
description: Run only after the human says yes (ask first; never start without explicit agreement). Multi-reviewer check (two model families unless more are named) for heavy core infrastructure (run engine, persistence/migrations, auth, daemon protocol, networking/security, data deletion).
---

# Council

A council runs [review](../review/SKILL.md) with several independent reviewers. The same rules for proof and severity apply. Merge authorization stays separate.

## When to use it

**Ask the human first, every time.** Say in one line what you want reviewed and why, and run it only after a yes. A yes covers that one review, not later ones. At level 3 of [design](../design/SKILL.md) the council judges the proposals and names the winner; its yes is asked for when that design starts.

Use it for work that is both:

- **Core infrastructure that should not break:** the Run Engine and queues, durable state and migrations, authorization and permission modes, approvals, the daemon protocol, network transports and enrollment, credentials and sign-in, automatic deletion or cleanup, crash recovery.
- **Heavy:** a new subsystem, concurrency, restart and replay behavior, or a security boundary. Not a few lines.

Everything else gets the one review pass its tier sets in [review](../review/SKILL.md). If unsure, ask: "if this is wrong, does it corrupt data, leak access, or break every turn?" If not, skip the council.

## Members

Two reviewers unless the human names more, at high effort, each from a different model family, none of them the author. Every extra member costs a full review, so do not add one yourself.

Use the model families the human chooses. Use their saved preferences when available. Otherwise ask alongside the council request. Save standing choices only in a personal preference store. A choice for one council overrides them for that council alone. Use the newest model of each family that is available, looked up when the council starts. Never write a family or a model ID into the repository, a skill or a brief.

When the council judges design proposals, a member may share a family with a proposer, as long as it is a fresh session and the proposals carry no author names.

If a member is unavailable or out of usage, say so and run with the rest. Do not substitute another family, and do not retry a member that hit its limit.

Use separate checkouts when available. Reviewers may run Git and focused checks in the permissions available to them. If a check cannot run, report the gap. Run reviewers in parallel.

## Rounds

Follow [review](../review/SKILL.md) for one pass and a re-check of the fix only. A council gives several independent readings in that pass. Report unresolved disagreement with each side’s evidence.

## Running a round

- Start each member with fresh context. Send any re-check to the same reviewers.
- Give the material, not your verdict: the request and its Done when, the rules the change must keep, the design or the PR with base and head commit, the checks that ran, and earlier findings with the responses.
- Check each finding against the code as it arrives. A finding about code the default branch already changed is not a finding.
- Keep scope. Findings outside the goal go to a follow-up issue. If fixes grew the diff more than the findings needed, cut.

Record it in the PR under `## Council review`: one row per round with each reviewer's verdict, and how many findings were fixed and declined. Label them Reviewer 1, Reviewer 2 and so on, not by model.

## Briefs

Request changes only for a proven blocker.

Review of a design, a plan or a PR:

```text
You are one of <n> independent reviewers of <a design | a plan | a PR> for <repo>. Review only: no edits, commits, pushes, GitHub comments or subagents. You may run git, tests and scripts.
Read moostack/skills/review/SKILL.md and follow "Reviewing" (for a design or plan, also "Reviewing a plan"): its severities, proof rule and finding format.
Request: <the request>   Done when: <the finish line, or "none written">
Material: <design or plan path, issue link | PR link, base <sha>, head <sha>, diff: git diff <base>...<head>>
Rules the change must keep: <list, or "none written">
Checks that ran: <commands and results, or "none">
Check against the code on the default branch, and look past this brief: what does it not cover, and what breaks first in daily use?
<Design or plan: does it reach Done when, does every piece of state have one owner, are the rules kept by structure, do the next known features fit, can the slices merge on their own, what stays switched off or undeleted when the plan ends.>
<PR: the intended case with the promised settings, callers the change breaks, ways it gives more access than intended, concurrency and restart, Windows paths, tests that would pass with the fix removed, scope against the design.>
Return findings, most severe first, then what you would cut. No score. Last line exactly VERDICT: APPROVE or VERDICT: CHANGES REQUESTED.
```

Re-check of the fix:

```text
You are re-checking fixes to <a design | a plan | a PR> for <repo>. Review only: no edits, commits, pushes, GitHub comments or subagents. You may run git, tests and scripts.
Read "The re-check" in moostack/skills/review/SKILL.md. Read only the fix: git diff <commit the first round saw>..<head>
Findings and what was done about each: <file>
Mark every finding `fixed` or `still open: <reason, with proof>`. Report new breakage inside this diff under the same severity and proof rules. Anything outside this diff is a note.
No score. Last line exactly VERDICT: APPROVE or VERDICT: CHANGES REQUESTED.
```

Judging proposals (level 3 of design), one round:

```text
You are one of <n> independent judges of design proposals for <repo>. Review only: no edits, commits, pushes, GitHub comments or subagents.
Problem, flows, Done when and rules: <path>
Proposals: A <path>, B <path>, C <path>. You are not told who wrote them.
Rubric: <path>   Results of the spikes: <path>
For each proposal, mark every criterion met, partly met or not met, with the reason. A claim about the code needs the file:line that shows it. No overall number.
Then name the one proposal you would build, and the one or two things worth taking from each of the others.
Last line exactly WINNER: A, WINNER: B or WINNER: C.
```
