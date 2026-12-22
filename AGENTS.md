# Agents

## Before editing, branching, committing, or opening a PR

**Read and follow [`moostack/skills/work/SKILL.md`](moostack/skills/work/SKILL.md) before your first edit.** This applies to every code, test, script, or doc change — bug fixes, features, refactors, resumed work, local PR testing, and the moment a diagnosis or review turns into making edits. `work` is the backbone skill: load it **in addition to** any specialist skill you are using (`mousse-ui`, `test-the-claim`, `check-on-real-data`, `update-model-catalog`, `debug`).

Discussion, planning, reviews, and diagnosis alone do not authorize code edits or GitHub writes.

## Skills (`moostack/skills/`)

Harnesses do not scan `moostack/skills/` automatically unless synced into this checkout with `node scripts/install-skills.mjs` (writes to gitignored `.claude/skills/` and `.agents/skills/`). Read the `SKILL.md` paths directly when not synced (including in fresh worktrees). Full overview: [`moostack/README.md`](moostack/README.md).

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

- Before blaming the emulator, the environment or a flake, follow "Prove the cause" in `docs/team-workflow.md`.
- Audits and diagnosis read the latest remote default branch (`git fetch` first). PR reviews read the requested PR revision and check findings against that branch.
- Issues, PRs and comments follow "Writing PRs and issues" in `docs/team-workflow.md`.
- Add the `ready` label to a PR once it is ready for review (its checks pass locally and it is no longer a draft): `gh pr edit <n> --add-label ready`. CodeRabbit reviews only PRs with that label; for one review without it, comment `@coderabbitai review`.
- All skills share `docs/team-workflow.md`. Track meaningful work intended for the shared codebase; reuse existing issues/PRs and record material decisions and handoffs. Local PR testing, temporary integrations, and experiments do not create issues, PRs, or pushed checkpoints unless explicitly requested.
- For small, low-risk documentation and communication-guidance changes, review the diff and merge promptly without asking again, subject to GitHub requirements. Other changes need task-specific merge authorization.
- Rust builds: pass `CARGO_INCREMENTAL=0` for one-shot test or review builds, and `CARGO_PROFILE_RELEASE_LTO=thin` with `CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16` for local `mousse-net` release builds. Pass `CARGO_TARGET_DIR` only to `scripts/build-net-helper.mjs` and `scripts/build-spaces-client.mjs`. Never share a build folder between worktrees: one can silently run the other's code.
