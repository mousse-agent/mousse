# Agents

## Before editing, branching, committing, or opening a PR

**Read and follow [`moostack/skills/work/SKILL.md`](moostack/skills/work/SKILL.md) before your first edit.** This applies to every code, test, script, or doc change — bug fixes, features, refactors, local PR testing, and the moment a diagnosis or review turns into making edits. `work` is the backbone skill: load it **in addition to** any specialist skill below (`debug`, `mousse-ui`, `test-the-claim`, `check-on-real-data`, `update-model-catalog`).

Discussion, planning, reviews, and diagnosis alone do not authorize code edits or GitHub writes.

Minimum checkpoints from `work` (read the skill for full tier rules):
- Size the change into tier 1–5 and record it (`node scripts/task-notes.mjs set tier <1-5>`).
- Run `node scripts/team-status.mjs --fetch` and `node scripts/related-work.mjs` before edits; claim tier 3+ work with `work-claim.mjs`.
- Branch shared changes from the freshly fetched remote default branch; never touch unrelated edits (use a worktree).
- Run `node scripts/verify.mjs <named test files> [--typecheck ...]` on the commit you publish; PR bodies must end with `Closes #N`, `Refs #N`, or `No issue`.

## Skills (`moostack/skills/`)

Harnesses do not scan `moostack/skills/` automatically unless synced with `node scripts/install-skills.mjs` (writes to gitignored `.claude/skills/`, `.agents/skills/`, `.codex/skills/`, and `.mousse/skills/`). Read the `SKILL.md` paths directly when not synced. Full overview: [`moostack/README.md`](moostack/README.md).

### Backbone (every implementation or local test)

| When | Read and follow |
|---|---|
| Any bug fix, feature, refactor, doc edit, resumed work, or local PR test | `moostack/skills/work/SKILL.md` |

### Specialists (load alongside `work` when matched)

| When | Read and follow |
|---|---|
| Planning a new subsystem, replacing one, or changing how major parts talk to each other | `moostack/skills/design/SKILL.md` |
| Starting work that will not fit one PR, or a PR in progress outgrowing one goal | `moostack/skills/slice/SKILL.md` |
| Presenting a final plan or starting substantial multi-module work (read-only) | `moostack/skills/check-related-work/SKILL.md` |
| Cause of a bug or failing test is not known after a first look, a fix failed, or it is flaky | `moostack/skills/debug/SKILL.md` |
| Building, restyling, or reviewing UI in `src/renderer` | `moostack/skills/mousse-ui/SKILL.md` |
| Writing, changing, or reviewing tests for a feature or fix | `moostack/skills/test-the-claim/SKILL.md` |
| Changing how threads are stored, synced, sized, or read (storage, sync, size-limit, perf) | `moostack/skills/check-on-real-data/SKILL.md` |
| Reviewing a PR, diff, or plan, before merging tier 3–5 work, or answering review findings | `moostack/skills/review/SKILL.md` |
| Adding, retiring, or re-tiering models in `src/mms/models/models.json`, or changing `namingProviders` | `moostack/skills/update-model-catalog/SKILL.md` |
| Posting screenshots or videos to a GitHub PR or issue (never commit them to the repo) | `moostack/skills/gh-attach-images/SKILL.md` |

### Explicit-request only (never auto-trigger)

| Only when | Read and follow |
|---|---|
| Human explicitly agrees to multi-reviewer review for heavy core infrastructure | `moostack/skills/council/SKILL.md` |
| Asked for a retro or why work took so long | `moostack/skills/retro/SKILL.md` |
| Asked to build, publish, or install a nightly | `moostack/skills/nightly-build-release/SKILL.md` |
| User says "fixed" or "fixed it" after a long debugging session | `moostack/skills/debug-journal/SKILL.md` |
| Explicitly asked to end the session (never on ordinary task completion, commit/push, or casual goodbyes) | `moostack/skills/end-session/SKILL.md` |

## General rules

- Delegate to subagents only for substantial tasks; handle small changes directly on the main thread.
- Exploration and codebase discovery may be delegated to a dedicated explorer subagent.
- Always use `rg` (ripgrep) for content search, never `grep`.
- Reviews, audits, and diagnosis read the latest remote default branch. Run `git fetch` first; if the checkout is behind, read a detached worktree at the remote default branch instead, or state how many commits behind the reviewed code is. A finding about code the default branch has already changed or removed is not a finding.
- While working, run focused tests for the changed behavior and directly affected areas. The pre-PR test rule lives only in "Verify" in `moostack/skills/work/SKILL.md`; run it through `node scripts/verify.mjs`. Hosted CI runs only basic checks.
- In GitHub issues, PRs, and comments, describe the change and the result, not the steps taken: "Sessions now restart when the model changes", "Tested on macOS and Linux". Most sentences need no actor. When one does (a decision, a verification result, a merge), use first person sparingly: "I merged this after the retry test passed." Never narrate requests or approvals in third person ("Merge authorized by the user", "The user requested...").
- Write issues, PRs, and comments in plain words for a teammate who has not seen the chat. Follow "Writing PRs and issues" in `docs/team-workflow.md` and use the terms in `docs/GLOSSARY.md`.
- All skills share `docs/team-workflow.md`. Track meaningful work intended for the shared codebase; reuse existing issues/PRs and record material decisions and handoffs. Local PR testing, temporary integrations, and experiments do not create issues, PRs, or pushed checkpoints unless explicitly requested.
- For shared changes, use a task branch based on the actual remote default branch. For local testing, use the requested source, target, and checkout. Preserve unrelated changes; use a separate worktree when necessary.
- For small, low-risk documentation and communication-guidance changes, review the diff and merge promptly without asking again, subject to GitHub requirements. Other changes need task-specific merge authorization.
