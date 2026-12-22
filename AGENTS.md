# Agents

## Before editing, branching, committing, or opening a PR

**Read and follow [`moostack/skills/work/SKILL.md`](moostack/skills/work/SKILL.md) before your first edit.** This applies to every code, test, script, or doc change — bug fixes, features, refactors, resumed work, local PR testing, and the moment a diagnosis or review turns into making edits. `work` is the backbone skill: load it **in addition to** any specialist skill you are using (`mousse-ui`, `test-the-claim`, `check-on-real-data`, `update-model-catalog`, `debug`).

Discussion, planning, reviews, and diagnosis alone do not authorize code edits or GitHub writes.

## Skills (`moostack/skills/`)

Harnesses do not scan `moostack/skills/` automatically unless synced into this checkout with `node scripts/install-skills.mjs` (writes to gitignored `.claude/skills/` and `.agents/skills/`). Read the `SKILL.md` paths directly when not synced (including in fresh worktrees). Full overview: [`moostack/README.md`](moostack/README.md).

### Backbone (every edit, branch, commit, PR, or local test)

| When | Read and follow |
|---|---|
| Any bug fix, feature, refactor, doc edit, resumed work, or local PR test | `moostack/skills/work/SKILL.md` |

### Planning, diagnosis, and review (read-only; add `work` once edits start)

| When | Read and follow |
|---|---|
| Planning a new subsystem, replacing one, or changing how major parts talk to each other | `moostack/skills/design/SKILL.md` |
| Starting work that will not fit one PR, or a PR in progress outgrowing one goal | `moostack/skills/slice/SKILL.md` |
| Presenting a final plan or starting a substantial implementation (read-only) | `moostack/skills/check-related-work/SKILL.md` |
| Diagnosing a bug, failing test, or flaky failure whose cause is not known after a first look, or after a fix failed | `moostack/skills/debug/SKILL.md` |
| Reviewing a PR, diff, or plan, requesting a review, before merging tier 3–5 work, or answering review findings | `moostack/skills/review/SKILL.md` |
| Asked to break, stress-test, red-team, or poke holes in a plan, design, architecture, or PR, or briefed as the breaker | `moostack/skills/break-it/SKILL.md` |

### Specialists (load alongside `work` when matched)

| When | Read and follow |
|---|---|
| Building, restyling, or reviewing UI in `src/renderer` | `moostack/skills/mousse-ui/SKILL.md` |
| Writing, changing, or reviewing tests for a feature or fix | `moostack/skills/test-the-claim/SKILL.md` |
| Changing how threads are stored, synced, sized, or read (storage, sync, size-limit, perf) | `moostack/skills/check-on-real-data/SKILL.md` |
| Adding, retiring, or re-tiering models in `src/mms/models/models.json`, or changing `namingProviders` | `moostack/skills/update-model-catalog/SKILL.md` |
| Posting screenshots or videos to a GitHub PR or issue (never commit them to the repo), or publishing a UI or behaviour PR's `verification-report` artifact | `moostack/skills/gh-attach-images/SKILL.md` |

### Explicit-request only (never auto-trigger)

| Only when | Read and follow |
|---|---|
| Human agrees to a multi-reviewer check for heavy core infrastructure (ask first; never start without a yes) | `moostack/skills/council/SKILL.md` |
| Asked for a retro or why work took so long | `moostack/skills/retro/SKILL.md` |
| Asked to build, publish, or install a nightly | `moostack/skills/nightly-build-release/SKILL.md` |
| User says "fixed" or "fixed it" after a long debugging session | `moostack/skills/debug-journal/SKILL.md` |
| Explicitly asked to end the session (never on ordinary task completion, commit/push, or casual goodbyes) | `moostack/skills/end-session/SKILL.md` |

## General rules

- Delegate to subagents only for substantial tasks; handle small changes directly on the main thread.
- Exploration and codebase discovery may be delegated to a dedicated explorer subagent.
- Always use `rg` (ripgrep) for content search, never `grep`.
- Never put a failing or non-connecting test down to "emulator limit", "environment", or "flake" without logs from both sides plus either a control probe or a reproducer issue, and never skip a route, punch, or dial silently. See "Prove the cause" in `docs/team-workflow.md`.
- Audits and diagnosis read the latest remote default branch; PR reviews read the requested PR revision and check findings against the latest remote default branch. Run `git fetch` first; for default-branch audits when the checkout is behind, read a detached worktree at the remote default branch instead, or state how many commits behind the reviewed code is. A finding about code the default branch has already changed or removed is not a finding.
- While working, run focused tests for the changed behavior and directly affected areas. The pre-PR test rule lives only in "Verify" in `moostack/skills/work/SKILL.md`; run it through `node scripts/verify.mjs`. Hosted CI runs only basic checks.
- In GitHub issues, PRs, and comments, describe the change and the result, not the steps taken: "Sessions now restart when the model changes", "Tested on macOS and Linux". Most sentences need no actor. When one does (a decision, a verification result, a merge), use first person sparingly: "I merged this after the retry test passed." Never narrate requests or approvals in third person ("Merge authorized by the user", "The user requested...").
- Write issues, PRs, and comments in plain words for a teammate who has not seen the chat. Follow "Writing PRs and issues" in `docs/team-workflow.md` and use the terms in `docs/GLOSSARY.md`.
- Add the `ready` label to a PR once it is ready for review (its checks pass locally and it is no longer a draft): `gh pr edit <n> --add-label ready`. CodeRabbit reviews only PRs with that label; for one review without it, comment `@coderabbitai review`.
- All skills share `docs/team-workflow.md`. Track meaningful work intended for the shared codebase; reuse existing issues/PRs and record material decisions and handoffs. Local PR testing, temporary integrations, and experiments do not create issues, PRs, or pushed checkpoints unless explicitly requested.
- For shared changes, use a task branch based on the actual remote default branch. For local testing, use the requested source, target, and checkout. Preserve unrelated changes; use a separate worktree when necessary.
- For small, low-risk documentation and communication-guidance changes, review the diff and merge promptly without asking again, subject to GitHub requirements. Other changes need task-specific merge authorization.
- Keep Rust builds small and bounded across worktrees: pass `CARGO_INCREMENTAL=0` for one-shot test or review builds, and use `CARGO_PROFILE_RELEASE_LTO=thin` and `CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16` for local `mousse-net` release builds (leaving full LTO for packaging). Pass `CARGO_TARGET_DIR` only to scripts that honor it (`scripts/build-net-helper.mjs`, `scripts/build-spaces-client.mjs`), not globally, since the other native helper build scripts hardcode `target/release/`. Never share a build folder between worktrees (`build.build-dir`, `CARGO_BUILD_BUILD_DIR` or `CARGO_TARGET_DIR`): Cargo treats two worktrees of one repository as the same build, so one can silently run the other's code. Cap `build.jobs` in `~/.cargo/config.toml`.
