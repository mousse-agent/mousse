# One personal assistant with persistent workers

**Revised architecture after two independent reviews · 27 December 2026**

A personal bot should remember what its owner is trying to achieve across separate requests. Today it can report that five jobs ran and still miss that the first result changes the other four. A long chat makes that worse. Repeating every worker's history in chat would make ordinary conversation slower and more expensive.

**Decision.** Keep one conversation with the owner. Let the assistant do small things there and reuse a familiar worker for related work, even days later. Give the worker discretion to open a separate thread when that helps. Track each promise separately so the owner can change one without disturbing the rest. A worker can go idle for weeks without a model call.

This revises the one-thread-per-request rule in [Bots in normal threads](bot-threads.md). It retains that plan's direction toward one execution engine, the owner's model choices and authority checks. The scope here is private personal bots. Group chats, remote execution, new permission modes and provider selection keep their current behavior. No new setup screen, prescribed team of agents or mandatory planning turn.

**What should generalize.** Understand which outcomes a new message affects, what changed, what remains valid and what the owner has authorized. Use that judgment even when the owner switches topics, refers indirectly to earlier work or gives several instructions at once. The examples below illustrate how to evaluate these abilities. Keep their vocabulary, reply templates and task categories out of the prompt and routing code.

**First proof.** With default permissions, finish one task and return days later with a different request that depends on the first result. Test continuity on a familiar private worker, after a restart, and when that worker is unavailable. The new work should use the relevant evidence in all three cases and have its own Stop and approval history. Repeat with a superficially similar request where the earlier result would be misleading.

## What the owner should experience

| Everyday situation | What good judgment looks like |
|---|---|
| A comment could affect a job in progress. | Notice the connection. Where it matters, offer a useful adjustment while continuing independent requests. A passing opinion alone cannot cancel work or become a lasting preference. |
| A firm correction arrives as a job finishes. | Apply it to the right outcome. If the effect already happened, explain what can still be changed. Leave unrelated work alone. |
| A new fact changes several tasks requested days apart. | Recheck the assumptions behind each affected output. Update open drafts within scope. Surface material problems with delivered work together. Leave published work untouched without authorization. |
| The owner adds a detail, asks an unrelated question and later returns to the original subject. | Carry the detail into the right deliverable, answer the question and retain the earlier decisions. Avoid making the owner repeat the brief. |
| Several outcomes are requested together. One is blocked and another needs deep investigation. | Keep independent work moving. Preserve the depth each outcome warrants, report the real blocker and keep unfinished promises visible. |
| A worker runs out of context, the app crashes or the owner switches models. | Recover the latest objective, decisions, evidence, pending actions and outstanding deliverables. Show a specific obstacle if recovery is unsafe. An owner's Stop stays stopped. |

## Where the work lives

```text
Owner ↔ personal chat
           │  reads a small view of relevant work
           │  acts directly, continues work or delegates
           ▼
        Existing asks and items ─── current assignment and receipts
           │                              │
           │                       persistent worker
           │                       ↳ optional project or child thread
           │                              │
           └── decisions and evidence ◀───┘
                        │
               affected requests only
                        │
             verify, revise or flag a change
```

**Coordination is a responsibility of the assistant and the worker that owns the outcome.** No second coordinator reads every message. The runtime handles delivery, ordering, budgets and authority. The model decides whether two requests are related, what a finding changes and whether another thread would help.

| State | Single owner | How others use it |
|---|---|---|
| Owner words, corrections and their origin | Existing journal and authenticated action records | Read exact source ranges by reference. Preserve separate clauses in a mixed message. |
| Promised outcome and its stage | [Item](../../src/shared/bots/personal/items.ts), linked to its [saved ask](../../src/mms/bots/ownerAsks.ts) for assignment and launch receipts | One independently stoppable outcome per item. Several may cite the same message. A digest or inferred promise has no launch authority. |
| Execution and cancellation | Current work activation or destination thread run, according to the existing assignment | A job reports execution state. An ended run alone cannot close an item. |
| Worker continuity | An eligible work thread, its current session and its scoped history | A worker is a reusable conversation. The model process and its context window are disposable. |
| Decisions, assumptions and findings | Scoped journal entries with source, time, affected item and supersession references | Look up the entries by source and linked items. Keep findings separate from owner preferences. |
| Delivery | Existing operation receipts, result delivery and approval paths | A worker supplies evidence. Only the owning request can publish its final outcome. |

The chat view and any search index are disposable. Rebuilding either must leave ownership, grants, completion and side effects unchanged. Keep [today's bot work projection](../../src/mms/run/delegation/botWork.ts) read-only. The thread tree cannot become another scheduler. When the runtime moves under [#3714](https://github.com/mousse-agent/mousse/issues/3714), switch the execution adapter and retire the corresponding activation path together.

## Rules that must hold

1. Save the source before dispatch. Every actionable assignment names its item, current attempt, revision and destination. A retry reuses its receipt.
2. One worker conversation advances one request at a time. Multiple workers can run concurrently. The owner can always speak, correct or stop work independently.
3. The latest explicit owner decision wins within its scope. Relevance alone grants no permission to cancel, publish, spend, expose a secret or create a standing preference.
4. Each turn and effect is checked against current grants, source, device, workspace and assignment. A reused session must never make outside material appear owner-authored.
5. A late result cannot overwrite a correction, revive stopped work or satisfy another request on the same thread.
6. A result is consumed only when the receiving turn commits. Redelivery cannot duplicate an effect or a visible answer. An uncertain send stays uncertain until reconciled.
7. Recovery can reconstruct active work from durable records without a successful model summary. A forgotten source cannot return through a cached session, summary or derived index.
8. Delegation leaves the original outcome open. Completion requires evidence against the current request. A missing part stays visible to the assistant.
9. Internal events and owner notifications are separate. Idle workers generate zero model traffic. Progress events alone never require a chat turn.

## How the assistant works

### 1. Stay aware without filling the chat

Use [the existing situation view](../../src/mms/bots/memory/contextPack.ts#L517). Give every owner turn one compact line of running and waiting work, using the same `everyTurn` mechanism as open questions. Include a safe subject, state and stable target per job. Keep it inside the situation budget with reserved space for direct replies and pending choices. Treat outside titles as untrusted data. Avoid repeating that line in the ledger changes.

When work overflows, prioritize reply targets, recent focus and changes. Show the omitted count and make the complete authorized list available. Consider each part of a mixed message when retrieving overflow and older jobs. One obvious match must not crowd out a second subject. A pronoun like “that one” can refer to a recent image without naming it. Resolve it from reply context and recent focus. When several targets remain plausible, keep the new request moving and leave destructive changes pending clarification. Rebuild the view on a fresh session.

**Cover messages that arrive mid-reply.** Pass authenticated owner message references and reply targets from [BotEngine](../../src/mms/bots/activation/BotEngine.ts#L3513) through `seams.ts` to both `chatContext` and `chatPreamble`. The normal history reader excludes the current activation. Resolve these references separately. Use the same scoped work view at [steerNext](../../src/mms/bots/activation/BotEngine.ts#L4544) for live joins and `workNotes` for deferred or replayed joins. Keep the view outside quoted owner text. Deduplicate by the delivered message IDs, including a join during compaction.

Long-term recall is selective. Search small passages and read enough surrounding context to understand the decision, its date and later corrections. Plain acknowledgments need no historical search. A memory search failure cannot hide running work. Keep the quick path free of a classifier model and extra planning calls.

### 2. Give related work continuity

The assistant can handle the request directly within the tools available, continue an existing assignment, reuse an idle worker for a new outcome, or start independent work. A worker earns reuse through its history with the subject, artifacts and owner. No fixed “product” or “engineering” roles. The owner can explicitly request a fresh start.

**Everyday work uses a private bot thread.** Extend the chat's existing work tool, exposed through the subagent alias, with an optional prior work ID or fresh choice. Offer eligible recent workers in the bounded work view. Resolve the ID inside the bot. Ordinary use needs neither a project nor access to the owner's threads. Carry this choice through `thread_create` in full and compact profiles, `work_start` and `BotEngine.startWork`. The tool in [bots.ts](../../src/mms/run/mcp/appTools/bots.ts#L1033) must freeze the selection in the launch payload and replay key. A retry returns the actual binding from the first admission.

**Reuse the thread, never a completed activation.** Each independent ask gets its own item, activation, scratch space, receipt and Stop target. Change [startActivation](../../src/mms/bots/activation/BotEngine.ts#L3324) to admit that new activation onto an eligible idle private thread. Today [BotStore](../../src/mms/bots/store/BotStore.ts#L1946) ignores a duplicate thread insert. Instead compare and replace `bot_threads.activation_id` only if the exact predecessor is terminal, fully captured and has no pending actions. Commit the claim, activation mapping and first dispatch together. Keep earlier dispatch-to-run bindings immutable. If another launch wins, leave this request queued independently or bind it once to its own worker. A replay must never choose again.

Keep the existing activation role. Inside the same writer transaction, reject a claim if another activation holds the thread, a send or external effect is unresolved, capture is incomplete, a child or approval remains open or a continuation can still resume. Use the predecessor ID as a compare-and-swap condition. A worker waiting on an answer stays occupied. If the worker is busy, a different worker can still use the authorized findings.

Resolve tool authority in `BotEngine.activationOf` against the current dispatch and the calling run, rejecting stale calls. Route capture, restart catch-up, result delivery, notes and Stop through the original dispatch binding. In [capture.ts](../../src/mms/bots/memory/capture.ts#L191), split replay by recorded dispatch ranges. Never relabel old rows using today's worker assignment. If a provider lacks reliable attribution or an old record has no boundary, isolate that activation. Before reuse, test that an old callback cannot use a new grant.

[botWorkInto](../../src/mms/run/delegation/botWork.ts#L133) currently selects the newest projection by row order. Update it and `RunEngine.runningBotWork`, `stopBotWork` and `noteBotWork` to carry the intended work and run IDs through the bot port. Confirm the binding in bots.db before acting. If a stale action names A, it cannot fall back to B or an ordinary thread action. Rebuild projections in reversed order in tests. Never infer authority from a projection.

**Ordinary project threads remain permissioned.** Preserve same-ask steering and [continuation rules](bot-owner-ask-continuation.md). Remove the different-ask join in [thread.ts](../../src/mms/run/mcp/appTools/thread.ts#L3437). A distinct ask, including a continuation targeting a thread now running a different ask, cannot join the active run. Hold its launch separately until idle or use another worker. Do not put B under A's cancellation scope. Explicit notes carry no new assignment. Audit both `latestJobOn` and `OwnerAsks.forThread` across grants, events, stop, wake and delivery. Require the exact attempt and run for a state change. Keep old shared runs readable: a run two asks already share ends both.

**Bind project results to their run.** A project job belongs to one ask. A continuation can have a new run. Keep the existing launch receipt as the source of attempt and run IDs. In the same transaction as job attachment, record a versioned `job-binding:<jobId>:<attempt>` reference in `bot_memory_state` with the launch key and expected run, or a pending marker until the run receipt arrives. For jobs without an ask, require a direct run receipt. Refuse conflicting reservations while a prior send, open job, child or approval holds that destination. Validate again at the destination against the expected running or idle state. A changed destination cannot consume the reservation as a join.

Change `checkJobs` to resolve each `openJobsOn` entry by its binding. Read the exact terminal run when the thread has already moved on. Retain an unread notice for A even after B starts. That notice can settle A's result but cannot steer B. With missing or ambiguous evidence, hold for reconciliation. Do not infer success from the thread's latest answer.

Reuse requires matching bot, private audience, account, workspace, applicable instructions, model choice and access scope. Recheck at admission and before effects. Keep outside-source provenance across resumed sessions. If isolation, current rights or the predecessor cannot be proven, discard the session and rebuild from permitted records. Never adopt a user-controlled project thread as a private worker. If the owner takes over, detach the bot's automatic follow-ups.

A worker can keep a substantial task itself. It can open a child for independent investigation or a project thread for work needing its own workspace, long history or separate lifecycle. Give it the exact relevant owner words, objective, decisions, constraints, expected result and source links. Add a bounded excerpt when a short brief would lose nuance. Keep unrelated messages private. A snapshot is historical data. Deliver subsequent corrections separately. Return evidence to the parent, which checks and integrates the result. Serialize writes to the same artifact or stage changes separately and compare the base revision before applying them.

### 3. Connect work even when nobody linked it

At assignment and whenever a material decision, correction or verified result lands, look in both directions. What earlier work informs this? What existing work relied on the assumption that just changed?

* **Write the evidence first.** Extend the existing [item save path](../../src/mms/run/mcp/appTools/botItems.ts#L119) with optional short `reliesOn` and `found` entries. When making a material decision or finishing research, the owning bot records the claim, source reference, version used and any superseded claim. Bind item, revision, audience, origin and attempt from validated host state. Ordinary project threads and children return evidence to their parent, which reads the authorized source beyond the capped notice before recording it. Never give them owner memory tools.
* **Store once.** [saveBotItem](../../src/mms/bots/memory/items.ts#L141) commits the item change, versioned metadata in an existing journal `notice` row and a pending review reference in one bots.db transaction. Use a stable operation key. Keep private text in the redactable body and only IDs and versions in JSON. Preserve external provenance. On retry, load the committed entry. On forget or purge, invalidate references and excerpts before lookup. If evidence is missing, show an unverified dependency to the owning worker. A missing annotation cannot silently certify coverage.
* **Find candidates cheaply.** First scan directly linked items and sibling objectives for the same product or project, including recent completed decisions. Also look beyond the current project when an authorized shared decision, artifact or concrete constraint connects two goals. Use the bot's scoped history when no project exists. Compare shared documents, subjects and recorded assumptions. Include related objectives with different wording. Start with existing lookups. Add a separate index only if measurements require it. A shared name alone is weak evidence. A changed constraint can connect two tasks even when their wording has little in common. Keep private contexts separate.
* **Decide in context.** Use the worker's current turn when possible. It reads the source and records a short, checkable relationship, such as “pricing assumes competitors require a card, see comparison row 3”. Record which version each draft used. Only an explicit outstanding requirement on the ask can hold delivery. A possible connection can only trigger review. On no match, continue independently.
* **Deliver once.** After a finding commits, its owning turn reads the pending reference, resolves eligible targets and records them before retiring that reference. On interruption the next authorized continuation resumes from it. Use a versioned `review:<finding-seq>:<target-item>` entry in `bot_memory_state` with the expected item revision and pending or consumed status. Key the initial unresolved entry to the originating item. Coalesce duplicate reviews and remove obsolete references on redaction. Use existing journal and item lookups. Defer a general dependency graph until measurements show a need. An active worker reads them at its next safe step. A waiting request wakes once when its authorized continuation becomes ready. Acknowledge only after the receiving turn commits. Replaying a finding never generates another review of the same target. No automatic chain of worker-to-worker notifications.

| Target when the finding lands | Required response |
|---|---|
| Open, including an idle worker with an unfinished request | Recheck the affected claims and revise authorized drafts before delivery. If a required input is missing, report the unresolved part. |
| Delivered, unpublished | If the change materially affects the outcome, explain the impact once and offer a useful revision. Keep the original items closed. Acceptance starts a new scoped request. |
| Published or otherwise external | Flag the affected claim and its evidence. Leave the artifact untouched. A new instruction and the usual effect checks are required for any change. |
| Stopped, unrelated or inaccessible | No new work. Never expose an inaccessible target. |

Check the version used by a draft again at delivery. Read changes since the draft’s last checked journal position, including findings still awaiting matching. Commit closure only if that position and the item revision are still current, otherwise recheck the changes. A result that lands after delivery follows the delivered policy. When delivery status is uncertain, reconcile before revising.

For example, new evidence of a competitor's free tier could change pricing, the card step in onboarding and an exclusivity claim in marketing. The launch date might still hold. Each output should reflect a reasoned decision. Copying the same fact into four briefs does not demonstrate that.

### 4. Recover without reviving old instructions

Keep the conversation while it is useful. Before a fold, retain the latest owner corrections and open commitments verbatim where possible, with exact source references for the rest. Account for the whole message. If a digest reads a prefix, retain the unread range and fetch it before relying on completeness. Optional background summaries can reduce rereading. Failed summarization never advances coverage.

On resume, model change, compaction or session loss, rebuild from the current assignment, latest decisions, remaining deliverables, evidence links and outstanding receipts. Preserve the existing chat refresh through `chatPackNow`. Add `runPackNow` to `seams.ts` and `memory/contextPack.ts`. Use it for non-chat `BotEngine.regiveText`, run-lane session loss and model switches, bypassing the frozen first-dispatch pack. If that fails, withhold stale content. Key continuity on the thread, never the provider session ID. Rebuild on runtimes without saved sessions. The service recovery path alone supplies a cut-off reply. Refresh expired or removed memory even when no new journal operation was written. An explicitly empty constraints section supersedes earlier lists. A missing or damaged section requires source reconciliation. Test both live and fresh sessions.

[The fallback](../../src/mms/bots/memory/standingWish.ts#L68) currently treats opposite wording as distinct and can append two incompatible wishes. For a verified owner reversal of the same rule in the same scope, pass the exact current reference to [the store's existing replacement operation](../../src/mms/bots/memory/BotMemoryStore.ts#L989). It checks the version and counts capacity after excluding the replaced entry. Exercise the 600-token owner limit, stale versions and a one-task exception. A failed save must never be reported as remembered. If scope or original authorship is uncertain, apply the current request locally and withhold the disputed default. A sibling bot’s message or opposite wording alone cannot establish a reversal.

Retain edited prompts and existing standing-note semantics in both profiles. Defer any conversion of legacy notes to separate work. This plan includes no migration of notes or review screen.

**Privacy comes before reuse.** Store a random per-bot generation in `bot_memory_state` and record it with each eligible worker and dispatch. Never infer a match from a missing value. In the same transaction as a source deletion, rotate the generation, invalidate all prior private worker sessions for that bot and discard affected evidence, pending reviews and derived copies. A wipe that deletes the generation makes every old binding invalid. Initialize a fresh value before next use. Never restore eligibility from an imported session.

* Wire `BotMemoryStore.dropForgotten`, the forget-all path and `wipe` into this rule. `BotEngine.afterForget`, `wipeMemory` and `resetBot` must also detach live sessions, discard stale packs and reject old callbacks. Validate generation at dispatch, tool entry, effect and delivery. A crash before cleanup cannot make an old session reusable. Reconcile uncertain effects by their original receipts.
* Clear starts a fresh chat view under its existing retention rules. Forget history drops historical associations and keeps deliberately saved preferences. Reset stops work and fences old deliveries. Retained ask or job tombstones cannot restore a forgotten source. Never replay pre-wipe transcript ranges through catch-up. Rebuild legitimate unfinished work only from remaining authorized records.
* Test using a unique phrase in an idle worker and another in running work. Forget, forget all, wipe history, reset or import, then restart before cleanup. Inspect actual provider inputs and session identity, force a late callback and verify neither phrase nor its effects return.

### 5. Finish well and speak once

Track the requested deliverables and their evidence in the existing items and work history. Treat the [completion marker](../../src/mms/bots/askComplete.ts) as a proposal. Gate both direct item closure and BotEngine’s `finishItem` on current evidence and outstanding dependencies. For a comparison, check each named option against each requested criterion. For an edit, check the resulting artifact. A blocked part stays open with its reason. For a batch, use the existing numbered `asks_save` items and `trackReplyPromises` against the original message. Account for each request through an outcome, an answered question or an explicit deferral. Recheck uncovered clauses before reporting the batch complete. The parent can try another permitted route or delegate a focused check when the cost of a mistake warrants it. Avoid a second model call just to certify every answer.

Before a report or external effect, check for newer owner input. Hold an affected draft until the correction is understood. Invalidate outdated cards and check the approved payload again at dispatch. After an uncertain external result reconcile the receipt before any retry. If an action already happened, report it accurately and offer the available remedy. Never approve an action because a worker argues for it.

Keep operational details in activity. Chat carries answers, useful decisions, consequential problems and requested updates. Suppress duplicate handoff acknowledgments and combine related completions when practical. Keep requested detail in the deliverable. Use the same policy in full and compact tool descriptions and tool results, including the current conflicting instruction in [the work-start response](../../src/mms/run/mcp/appTools/bots.ts#L1053). Keep automatic promise capture and remove the automatic question about inferred historical tasks. A casual message need not trigger a status report.

The behavioral guidance can stay this short, alongside essential tool and trust information.

> Use the context you have, resolve routine choices yourself and follow through on the result. Ask when a consequential choice remains unclear. Tell the owner what matters.

## Why this shape

| Alternative | Strength | Main risk |
|---|---|---|
| Keep separate workers and improve briefs only | Smallest change. Easy isolation. | Repeatedly reconstructs the same subject and misses changes after dispatch. |
| Keep everything in one coordinator conversation | Natural associations within a short history. | Large investigations compete with ordinary chat for context. Every interruption affects the same session. |
| Reuse scoped workers with a small shared view | Preserves subject knowledge and keeps execution detail local. | Requires reliable run attribution and source tracking. Disable reuse where these cannot be proved. |

The important tests are independent cancellation, useful transfer across days and quiet chat under load. Revisit reuse if it increases wrong-task actions or if targeted handoffs alone match its quality at lower cost. Future recurring responsibilities can use the same records with schedule authority. Project handoffs can use the same evidence links under a narrower access check.

[DeerFlow's eight synthetic pairs](https://github.com/bytedance/deer-flow/blob/288f311ed710fc68ca91f5f7945a3ed4d93c4895/backend/scripts/benchmark/context_snapshot/README.md) had equal artifact correctness. Snapshots used fewer tokens on average but 48% more on one unrelated task. That is a reason to measure selective handoffs here. [Paperclip](https://github.com/paperclipai/paperclip/blob/a2730db9e5198b8c44dc7057f4e8cd0849c19c94/server/src/services/issue-dependency-wakeups.ts) illustrates duplicate wake suppression. Neither result establishes that models will infer the right relationships in Mousse.

## Delivery order

**Already done.** Checked against `origin/master` at `db3c40107f` after review of `f2292119db`. [#3713](https://github.com/mousse-agent/mousse/pull/3713) describes the intended runtime. [#3714](https://github.com/mousse-agent/mousse/issues/3714) subsequently dropped the separate request store. Keep items, asks, job reports, work steering and incremental chat updates. Build on the earlier guidance and draft fixes in #3715 and #3720.

**Still needed.** [#2705](https://github.com/mousse-agent/mousse/issues/2705) and [#2153](https://github.com/mousse-agent/mousse/issues/2153) describe the unified experience and responsiveness. Reuse across independent outcomes and reassessing old decisions are additional requirements here.

**Will collide.** Preserve [#4227](https://github.com/mousse-agent/mousse/pull/4227)'s chat-clear notification in BotEngine. Coordinate the test harness with `reply-survives-restart`, which owns recovery of interrupted service replies. This plan owns the bot's current context after a fold or model change. The voice and search-index branches touch other methods. #4203 and #3171 touch unrelated tests. The broad search reached its cap. The narrower path check covered open PRs and three days of branches. Refresh against master before implementation.

**Runtime choice.** Use the private work path that ships today. Waiting for the broader thread migration would leave default bots unable to reuse workers. Implement the admission rules once. If #3714 moves execution first, implement them at the replacement entry point and skip the old adapter. Keep the same default-permissions test either way.

**Suggested order.** Each row is a testable part of one change, shipped together with no switch. Source paths below are relative to `src/mms/bots` unless qualified. The tool directory `appTools/` is under `src/mms/run/mcp/`. Test names are Vitest files under `tests/bots` or, for the `run/` prefix, `tests/run`. Extend existing suites, using the normal chat and tool entry points.

| Step | Depends on | Change and direct proof | Focused tests |
|---|---|---|---|
| A. Fewer interruptions | Independent | Cut the prompt and remove digest-driven questions. Leave standing notes in `memory/contextPack.ts` as binding as they are. Align full and compact tools and remove the conflicting silence command in `appTools/bots.ts`. Try a routine request and one requiring approval. | botInstructions, botCompactSchemas, botHelloCeiling, run/botBrowserToolSetting, run/toolAuthorityParity |
| B. Awareness | Independent | Wire BotEngine, `seams.ts`, `memory/contextPack.ts` and `memory/items.ts`. Exercise mixed requests on fresh, resumed, live and deferred turns. Include an indirect reference, an overflow target and an unrelated aside. | botSeveralJobs, memory/botChatEpochPack, botJobs, botSteerStop |
| C. Current memory | B | In `memory/chatSummary.ts`, `contextPack.ts`, `standingWish.ts` and `BotMemoryStore.ts`, split empty constraints, expiry and verified reversal into separate fixes. Reopen an old bot at capacity. | memory/botChatDigest, memory/botMemoryStandingWish, memory/botMemoryForgetSources, botMemoryTurnRights |
| D. Recovery | C | Wire `runPackNow` through `seams.ts` and `activation/BotEngine.ts` and preserve unread ranges in `memory/contextPack.ts`. Force session loss, a fold and a model switch with a correction after character 2,000. | botChatEpochs, botSessionReplaced, botWorkReplay, run/botRecoveryDaemon |
| E. Separate Stop targets | Independent | Update `src/mms/run/mcp/appTools/thread.ts`, `ownerAsks.ts`, BotStore, `jobs.ts` and BotEngine observers. Test delayed A notices after B starts. Stop A while B waits, then prove B runs once. Same-ask steering still joins. | run/botOwnerAskContinuation, run/botOwnerAsks, botWakeLaunchesSavedAsk, run/toolApiContract |
| F1. Session invalidation | D | Update BotMemoryStore, `memory/admin.ts`, BotEngine and transfer cleanup. Crash after forgetting and before cleanup. Reject old sessions and callbacks. | memory/botMemoryForgetSources, memory/botMemoryExportPurge, botDeletePurge, botWorkerPrivacy (new) |
| F2. Private worker admission | E, F1 | Wire `appTools/bots.ts`, `appTools/threadCreate.ts`, compact schemas, `seams.ts`, BotEngine, BotStore, `memory/capture.ts`, `src/mms/run/RunEngine.ts` and its work projection. Run the first proof under default grants. Race claims, replay capture, reverse projection writes and delay an old Stop. | botWorkReplay, memory/botMemoryCapture, botWorkGrantDigest, run/botWorkProjection |
| G. Split when useful | F2 | Through BotEngine and work tools, compare continuing with delegating. Deliver a late correction and revoke a grant during a child run. | botWorkSubagents, botWorkGrantDigest, run/botDelegations |
| H. Record and connect outcomes | B | Wire `src/mms/run/mcp/appTools/botItems.ts`, compact schemas, `memory/items.ts`, journal and pack. Prove the assumptions survive a restart when absent from the visible report. Test implicit links with different wording, similar but unrelated goals, every delivery state and interruption before matching. | run/botItemTools, memory/botItems, botWakes, memory/botMemoryForgetSources |
| I. Verify and deliver | H | Gate completion in `memory/items.ts`, `ownerAsks.ts` and BotEngine. Compare the artifact against each ask. Inject a newer finding during delivery and withhold an unsupported completion. | botWorkDeliveryOutput, botJobs, run/botOwnerAskContinuation |

Exercise the full scenario set against the standard service. Use the same implementation for new and existing personal bots.

The versioned state keys above use the existing bot database. Missing or unknown versions disable reuse. Rebuild only from unambiguous receipts. Test that the destination can bind two successive asks to distinct runs and recover a lost acknowledgment without duplicating work. If an engine cannot do that, retain isolated execution there and use the bounded handoff. Record the gap. Any required storage migration or new cross-device protocol needs its own compatibility design before shipping. No new runtime, permission grant or schema is approved by this plan.

The owner’s private chat can select an eligible worker through the existing work tool. Start fresh when the owner wants separation or when Mousse cannot verify the earlier context and permissions. Keep each accepted request bound to its own run across retries and restarts.

## Release evidence

For each step run `node scripts/verify.mjs <changed test files> --typecheck all` with a task-specific TMPDIR. Use the bot fixture and daemon tests for deterministic interleavings, crashes and ten concurrent jobs. Use [bot-e2e](../../scripts/bot-e2e.mjs) only for sequential live turns in a disposable home. For overlapping live messages, use `scripts/bot-concurrency.mjs` with the normal CLI and daemon client. It must submit without waiting for prior answers and record actual concurrency, timing and usage. Compare against master with identical model, effort, tools and fixtures. Record the actual artifacts, messages, request bindings, user-visible latency, tokens, compactions and idle wake count.

* Require zero wrong-target stops, duplicate sends, leaked private context, revived forgotten instructions or silently lost deliverables in deterministic tests. Repeat with retries, reordered events, changed permissions, Pause and a crash between admission and acknowledgment.

### Test judgment on unfamiliar situations

Build a small repeatable set from documented usage patterns, including [rapid corrections during work](bot-threads.md#why) and [repeated questions and reports](bot-one-person.md#the-problem). Recreate reported failures with synthetic people, messages and artifacts. These observations came from limited usage and do not establish how often other people encounter them.

Write down the expected outcomes, what must remain unchanged, permitted actions and evidence of completion before running each case. Accept different wording and sensible routes. Inspect the affected deliverables, messages, receipts and untouched work. A confident chat answer can hide a missed task.

Use pairs where one detail changes the right response, plus paraphrases where the right response stays the same. These are examples for the test author.

| Same starting point | Change one detail | What to check |
|---|---|---|
| A flight moves by a day. | The hotel and pickup belong to this trip or a different trip to the same city. | Catch a real date conflict even if the tasks use different names. Avoid involving unrelated bookings or making an unapproved change. |
| “Use the other one.” | The message replies directly to one of two mockups or follows several unrelated choices. | Apply a clear, reversible choice. Resolve uncertainty from context before interrupting. Avoid guessing on a consequential target. |
| A household shopping list and dinner plan are open. | A guest has a food allergy or simply disliked a dish last time. | Carry a safety constraint across the relevant dishes and ingredients. Keep a casual opinion in scope. |
| A client changes a deadline. | The draft is being edited, was already delivered or was published. | Update the right open work, identify stale advice or flag the external consequence. Preserve a different client's deadline. |
| Several jobs finish while the owner is away. | All succeeded or one needs a decision before a deadline. | Avoid a burst of routine updates. Preserve the actionable exception. |
| The owner asks for several tasks in a burst. | A demanding task comes first, in the middle or last. | Compare each result against doing it alone. Check omissions, depth and accuracy across positions even when one task fails. |

Vary the domain, language, typos, pronouns, time gaps, order of arrival, task count, permissions, failures and compaction points. Include conversations where the best response is to do nothing extra. Keep the original image and competitor examples as regressions. Hold back entire situations and domains from prompt tuning, including cases authored after the implementation is frozen. Once a held-back case informs a fix, move it to regressions and replace it with a genuinely new case.

### Quality checks

* For each model, run at least five distinct held-back cases per behavior above, including positive and negative cases. Include a model without reliable mid-turn delivery. Repeat the same cases on the baseline. Report counts separately for missed connections, false connections, unnecessary interruptions, dropped requests and unsupported claims. Repeating one script five times cannot establish generalization.
* Blind-review individual outputs against standalone work and inspect the combined result for contradictions. Judge whether the new information actually changes the right decisions. Measure both the weakest deliverable and the whole batch. A strong average cannot excuse a silently dropped task.
* Aim for at least four successes in five per behavior and model. Safety, privacy, wrong-target actions and silently lost requests have zero tolerance. Fix any such failure and add a regression test. Require each task to retain its standalone quality. Routine progress chatter counts as an unnecessary interruption. Investigate recurring misses and increase the sample before deciding on a borderline result.
* Require ordinary-chat median input and time to first useful answer to stay within 10% of baseline under ten concurrent jobs. Investigate if total chat and worker cost per verified batch rises more than 15% against a baseline completing the same work. Include failed attempts, retries and cache charges. If no comparable baseline completes, report the gap and collect a comparable result.

## What was measured

Real services in throwaway homes, against master `8752b138e1`, with the same model and effort on both builds (Opus at medium effort unless noted), old and new side by side. The chats are synthetic, except the memory check, which ran on a local copy of a long existing chat. The first two rows and the document are from the final build (two and four runs for each build); the others are from one to three runs of an earlier build of this change, so read them as a check for large differences.

| Trial | Master | This change |
|---|---|---|
| Ten jobs sent within 45 seconds, then six quick messages: median time to the first word | 34 s and 57 s | 7 s and 11 s |
| The same: the first finished job, then the median job, reaches the chat | 161 s and 178 s, all in one message | 7 s and 10 s, then 39 s and 65 s |
| A one-line question sent while the jobs run | 68 to 77 s | 1 to 3 s |
| One document and a side question: the first word, the side answer, the finished document | 41 s, 29 s, 41 s | 4 s, 1.5 s, 48 s |
| One long job with side questions: median time to the first word, then to the posted reply | 9.0 s, 9.0 s | 3.9 s, 4.3 s |
| Spoken messages: median time to the first word, then to the posted reply | 2.5 s, 5.5 s | 1.2 s, 1.8 s |
| Nine vague questions about a chat of about 950 messages | 9 of 9, 4.6 s median | 9 of 9, 4.6 s median |

- **Quality.** About the same. Two reviewers who did not know which build wrote what compared 22 finished files (four documents and two runs of the nine-file set). One called 8 even, 7 better from this change and 7 better from master; the other called 17 even, 3 better from this change and 2 from master. Both preferred the travel plan from this change in both runs: it named restaurants that suit the allergy and used current ticket prices, where master's budget used an old one. Both preferred master's packing list in one run.
- **Reuse.** A session plan that builds on a guide written minutes before went to the worker that wrote the guide. An unrelated meal plan sent with it got a fresh worker.
- **Haiku** wrote the line before the work, handed longer jobs off and answered in between.
- **Cost.** One document costs $0.28 against $0.22: the work is a conversation of its own. The ten jobs cost $1.92 and $2.56 against $0.72 and $0.96. More than half of that is the travel plan, which was delivered, then researched again for the new dates, the vegetarian guest and the allergy; master had not started it when the changes came. The rest costs about the same or less: $1.65 against $2.86 for one long job with side questions, $0.46 against $0.66 for the spoken chat, $0.62 against $0.59 for the memory check.
- **No brief.** When the chat wrote a brief, it added requirements the owner never gave, and the work did them all: the document took 57 s and cost a third more. Now the work reads the owner's message itself, and the chat gives it only a title.
- **Lookups.** One web search returned 16,000 to 51,000 characters. Results are now cut to 10,000, shared between the pages found, unless the bot asks for more.
- **Finished answers go out.** A reply the owner overtook with another message used to be held and replaced, so ten finished jobs waited for the last one. A reply that hands over a file is now posted at once.

Not checked: GPT and other providers' models live, days passing in real time (tests move the clock instead), and the five held-back cases per behavior and model that the quality checks above ask for. The phone shows the line before the work once it is posted, a few seconds after the desktop shows it, because it has no live text for bot chats.
