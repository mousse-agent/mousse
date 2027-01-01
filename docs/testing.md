# Testing

How the suite is organised, which command to run while working, and what must stay. What to test for a change, and at which level, is in the [test-the-claim skill](../moostack/skills/test-the-claim/SKILL.md).

## Commands

| Command | Runs | When |
|---|---|---|
| `npm run test:changed` | Tests related to the working tree (staged, unstaged, untracked) | While editing |
| `npm run test:branch` | Tests related to everything since the branch left the remote default branch, plus the working tree | Large changes across several modules |
| `npm run test:related -- <files>` | Tests related to the named source files | Checking one module |
| `npm run test:plan` | Prints what `test:changed` would run and why, runs nothing | Checking the selection |
| `npm test` | Everything | Only for very large changes that affect multiple modules, see `docs/team-workflow.md` |
| `npm run test:unit`, `npm run test:process` | In-process or both process projects | Narrowing a failure |

Before a PR, run the named test files that cover the changed code (`npx vitest run tests/foo.test.ts`). `test:branch` and `test:related` follow imports, so a change to main, preload, CLI or build inputs selects most of the suite; use them for large changes, and check the selection with `test:plan` first. `npm test` is only for very large changes that affect multiple modules.

## How related tests are chosen

`scripts/test-select.mjs` takes the union of two sources and never intersects them:

1. **The import graph.** Vitest records what each test file imports, transitively. A test runs when it, or anything it imports, changed. This covers every in-process test without configuration.
2. **Runtime edges** in `tests/test-dependencies.json`. Some tests spawn the bundled CLI, run Electron with a fixture, or read data files. Their dependency is not an import, so a rule names it: `when` matches changed paths, `run` names test files, `projects` names a whole vitest project. Keep rules to such implicit edges; do not mirror imports.

Three outcomes short-circuit the graph:

- A change under `tests/setup`, `tests/support`, `tests/fixtures`, the manifest, a vitest or vite config, `package.json`, the lockfile, a `tsconfig` or the selector itself runs everything. The same list is `forceRerunTriggers` in `vitest.config.ts`, so `vitest run --changed` agrees.
- A change to documentation or repository metadata runs nothing.
- A changed file under `src/` or `scripts/` that no test imports and no rule names runs everything, with the path printed. That is the fail-closed case; add a rule when it is expected.

`tests/testSelect.test.ts` holds the truth table for the plan and checks that every rule still names an existing file.

## Projects

`unit` runs in-process tests with half the cores. After it finishes, `process` runs lightweight process fixtures with three workers. Finally, `heavy` runs at most two files that own browsers, multiple daemons or multi-profile TLS compositions. The groups run sequentially because Vitest requires distinct group orders for distinct worker budgets. `npm run test:process` runs both.

`tests/test-lanes.json` explicitly lists the process, service/TLS, daemon and browser resource categories; the latter three share the heavy budget. Tests outside that inventory remain in `unit`. Add new resource-owning files to the inventory after inspecting their fixtures and transitive helpers. A browser or process word in a mocked policy test does not determine membership. Changing the inventory triggers the full suite, and the selector checks that entries exist and do not overlap. Fork isolation and per-test deadlines remain enabled.

## Shared fixtures

- `tests/support/build.ts`: the CLI, browser worker and crash children are bundled once per source state into this checkout's `node_modules/.cache/mousse-test-builds` and shared by every worker and every run. Use `productBuild()`, `crashChild()`, `cliChild()` or `sharedBuild()`; never read the checkout's `out/` directory from a test.
- `tests/support/gitBase.ts`: build a private committed base once per file and copy it into each fresh fixture root. Only the copies may gain worktrees, refs or mutable state; linked-worktree bases are rejected.
- `tests/support/daemon.ts`: `startDaemon()` launches the bundled CLI as a daemon and waits until its owner record says where it listens; `runCli()` and `cliJson()` run commands with a timeout and an output bound.
- `tests/support/phaseTiming.ts`: set `MOUSSE_TEST_PHASE_TIMING=1` to print fixture phase durations as JSON records on stderr. Daemon startup, CLI operations and drain, plus lifecycle host/profile/socket setup and teardown are measured. Arguments, paths and credentials are not logged; observations are silent by default.
- `tests/support/tmp.ts`: `ownedTemp()` is a canonical temp directory with deferred disposers.
- `tests/fixtures/electronWithoutGpu.mjs`: every Electron app a test starts calls `runWithoutGpu({ app, BrowserWindow })` before the app is ready. It turns the GPU off (`disableHardwareAcceleration`, `--disable-gpu`, `--disable-gpu-compositing`), turns reduced motion on so the renderer's own rules cut animations short, and fails a passing exit while a window is still open. `tests/electronFixturesWithoutGpu.test.ts` lists every Electron entry point, fails when `tests/` holds one it does not list (an app written into a string in a test included), and parses each to check the call runs at top level before any ready handler. Put a new Electron app in a file under `tests/fixtures/` and add it to that list. Windows stay hidden (`show: false`, offscreen where the page allows it).

## No GPU, no benchmarks

Tests check behaviour. They do not measure frame rates, frame timing, motion, throughput or visual smoothness, do not hold work to a speed budget (a time limit on how fast something runs), and do not keep a window open beyond the check. A bound that only proves something does not hang or wait for a timer is fine. Report such numbers from a one-off script, not from the suite.

## Cross-device checks in Docker

`node scripts/xdev-e2e.mjs` is opt-in and never part of the suite. It runs three paired computers, an older one and a local relay in Docker, with a fake model server and a fake `gh`, so nothing signs in or leaves the machine. Each check drives a computer through its service connection, injects a fault (delay and loss, a dropped link, a paused, stopped or restarted computer, fewer call slots, an older build), and prints the error kind a window would show and how long it took. `--list` names the checks, `--only` picks some, `--keep` leaves the containers up, and `--down` removes everything it made. `--build --engine <dir>` builds the helper from a local mousse-net checkout's committed HEAD instead of the pinned commit, to check an engine change before it is pinned. The first run builds the images (about 12 GB).

## Devices with the real network helper

Tests that pair computers use the fake helper (`tests/netEngine/fakeHelper.ts`) unless `MOUSSE_NET_HELPER` names a real one. The CI job "Devices with the real network helper" runs `tests/netEngine/checks` and a few other device tests with a debug build of the pinned engine, when networking files change and in every nightly. To run one here, build it in a mousse-net checkout at the commit in `native/net-helper/ENGINE_COMMIT` with `cargo build --locked -p mousse-helper`, and set `MOUSSE_NET_HELPER` to `target/debug/mousse-helper`. A test that needs something only the fake can do is skipped then (`REAL_HELPER` in `tests/netEngine/checks/harness.ts`).

## What must stay

Some tests are the only place a real boundary is exercised. Shrink their fixtures, do not delete them, and do not replace the boundary with a fake:

- **Process death and recovery:** `net/store/crash`, `net/identity/keyStore`, `net/enrollment/enrollment`, `net/bridge/dispatch/service`, `net/bridge/remote/remote`, `platformWorkflowDaemonCrash`, `platformWorkflowDurabilityMatrix` and `platformWorkflowSubworkflowRecovery` (the real-kill rows), `platformProfileMigrationCrash`, `platformUnixSocketRecovery`, `platformProcessLifecycle`, `platformManagedBrowserDrain`, `run/daemonEpoch`, `run/runEngineBoot`, `resourceLifecycleAcceptanceDaemon`.
- **The bundled CLI against a real daemon, one per feature:** `net/daemon`, `net/bridge/daemon`, `net/cli/authority-daemon`, `net/cli/relay`, `net/rollback/daemon`, `net/cutover/control`, `platformWorkflowCli`.
- **Real Electron:** `preloadIsolation-electron` (the only preload isolation test), `renderer/*-electron`, `chatUndoFullShell`, `gitFoundationFullShell`, `resourceLifecycleFullShell`, `platformMainBundleImports`.
- **Real TLS and sockets:** `net/link/{secureChannel,mux}`, `net/transports/*`, `net/relay/accounting`, `net/sync/integration`, `net/plus/hosted-tls`, `mmsProtocolServer`, `platformMcpLifecycleDrain`.
- **Real SQLite:** `net/store/{store,crash}`.
- **Real Chrome, where the platform allows it:** `platformBrowserWorker.*`, `platformManagedBrowserDrain`, `platformMainBrowserE2E`, `platformScheduledBrowserE2E`.
- **Named in the Windows CI job** (`.github/workflows/ci.yml`): moving or deleting one of those files silently removes it from that job. "Devices with the real network helper" names files too, and fails when one is gone.

## Known failures

`tests/known-failures.json` lists tests that fail on the default branch for a reason that is not yet fixed. `node scripts/verify.mjs` reads it: a failure the list covers is printed as known with its issue and does not fail the run. Every other failure fails the run as before.

```json
[
  { "file": "tests/run/example.test.ts", "test": "hold is released", "issue": 1234, "how": "races the timer on a slow disk" },
  { "file": "tests/example.test.ts", "issue": 1235, "how": "cleanup times out", "platform": "win32" }
]
```

- `file`, `issue` and `how` are required. Every entry has an open issue; the entry goes when the issue closes.
- `test` covers the tests in that file whose full name contains the text. Without `test`, the entry covers only the file failing as a whole: it does not load, or its setup or cleanup fails. It never covers a failing test inside the file, so a new failure there still fails the run.
- `platform` limits an entry to `win32`, `darwin` or `linux`.
- A test is added only after it was seen failing on the default branch, in the PR that found it.
- On a Mac, run `node scripts/build-owned-process.mjs` once in a new checkout before you call a terminal test a failure. Without that addon Mousse cannot stop a terminal, and those tests fail.
- When a listed test passes, `verify.mjs` says so. Remove the entry in that PR.
- A list that cannot be read counts as empty, and `verify.mjs` says why.

The list is for the wait between finding a failure and fixing it. It is not a place to park a test: a flaky test still gets its cause found (`moostack/skills/debug/SKILL.md`).

## What the suite keeps

Mousse is used all day to build Mousse, so a broken screen or a wrong label is seen within minutes. A leaked secret, a lost file or a dropped message is not. The suite keeps tests for failures of the second kind:

- **Security and privacy:** secrets, keys and tokens never leak; permission, grant and trust refusals; path containment; quoting and injection; signatures.
- **A person's work or data:** git state, worktrees, undo and restore, delete and purge, storage, migrations, crash and restart recovery, sync between devices, no lost or doubled messages, turns or queue items.
- **Ordering and races** in the run engine, queue, steer, cancel and leases.
- **Compatibility** between processes, devices and app versions.
- **Real external programs and platforms:** what git, gh and the agent CLIs really produce, Windows, macOS and Linux differences, input methods.
- **Repository rules** with nothing to observe at runtime: import boundaries, privacy bans, the no-GPU audit, the test-selection table.

Do not add tests that only check what a component renders or a simple interaction with it, wording, stylesheets or source text, small pure helpers, shapes and constants TypeScript already checks, which mocks were called, timers and fixed waits, or something another test already covers. Check those in the real app. A list where each row is its own policy, such as dangerous commands, secret patterns or refused paths, is not repetition. Keep every row, with each expected verdict written from the policy.

## Cutting or speeding up tests

A PR that deletes, merges or speeds up tests shows the suite still catches what it caught before.

- When removing or merging tests, find the bugs those tests caught from the fixes that added them or their rows (`git log --follow` on the file). Where practical, put a representative bug back in the code and see a remaining test fail. Name in the PR any caught bug that no remaining test is shown to catch.
- A speedup that changes only fixtures or setup, with the same cases and assertions, needs no bug replay. Show the same tests still run and pass.
- Keep the files in "What must stay" and every row of a policy list.
- Report time and count separately in the PR, for the files touched. Time is wall time from the same command on the same machine, before and after. Repeat the runs when they vary, and give the spread or say the gain is within noise. Count is files and cases. A drop in one is not a claim about the other.
- Folding many cases into one looping test, or moving cost where the measurement does not see it, is not a reduction. A skip, a raised timeout or a looser assertion is not a speedup.

## Adding tests for a feature

Follow the [test-the-claim skill](../moostack/skills/test-the-claim/SKILL.md) first: it picks the level from what the PR claims. The rules below are about where the tests then go.

- Put the decision table at the module that decides it. A new option or branch usually adds rows there, not a new daemon-booting file.
- Above that module, add at most one happy path and one failure per tier the feature actually crosses (daemon in process, spawned process). Each `it.each` row counts. Most features add no spawned-process test.
- For a test above the deciding module, answer: which incorrect change would fail this test while every lower test still passed? If there is no specific answer, the test belongs lower or not at all.
- If the test spawns built output or reads a data file, add a rule to `tests/test-dependencies.json` and run `npm run test:plan` to see it selected. A test that reads a renderer source or stylesheet from disk counts: list it in the renderer rule, and `tests/testSelect.test.ts` fails until you do.
- Keep gates visible: `it.skipIf` or `it.runIf` with the reason, never an early `return` inside the test.
- No real time: wait for the event, the file or a deferred promise, never a sleep, a fixed wait or a poll that ends at a timeout. A rule about expiry, retry or presence takes the time as an argument and is tested with timestamps. One short real test shows the service uses it. A test that has to prove nothing happens checks the state the rule decides from, not a quiet period.
- A new test file is for a behaviour no file covers yet. Otherwise add rows or a case to the file that does.
