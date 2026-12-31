import { join } from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import type { ExecutionBinding } from '../../shared/harness/types'
import { ONLY_HERE, type StarterAccess } from '../access/AccessGate'
import { commonStarter, readStarter, type Starter } from '../../shared/access'
import { ProfileDatabase } from './db/ProfileDatabase'
import { RUN_MIGRATIONS } from './db/migrations'
import { json, str, type Row } from './db/rows'
import { RunStoreError, fail, isProfileRefused } from './db/RunStoreError'
import { settleWaitingDelegations } from './delegation/hold'
import { isAgentAccessLevel, narrowAgentAccess, type AgentAccessLevel } from '../../shared/settings'
import { payloadText, storePayload } from './eventPayload'
import { stableStringify } from './json'
import { currentStopGeneration } from './stopGeneration'
import {
  TERMINAL_RUN_STATUSES,
  attemptId as makeAttemptId,
  runId as makeRunId,
  type AttemptReason,
  type AttemptRecord,
  type AttemptStatus,
  type ProviderRef,
  type ReceiptRecord,
  type RestartCause,
  type RunOutcome,
  type RunRecord,
  type RunStatus,
  type ThreadEvent
} from './types'

export type RunPatch = Partial<
  Pick<RunRecord, 'startedAt' | 'completedAt' | 'outcome' | 'activeAttemptId' | 'userMessageId'>
>

const TERMINAL_LIST = [...TERMINAL_RUN_STATUSES]
// SQL literals (not `?` parameters) so SQLite matches the partial index `runs_non_terminal` at prepare time.
const TERMINAL_SQL = TERMINAL_LIST.map((status) => `'${status}'`).join(',')

/**
 * Opens a profile's run.db. Whatever stops it (locked, damaged, no permission, from a newer version) refuses the profile
 * with that reason (`isProfileRefused`), with nothing left open, so a later try works once the cause is gone.
 */
export function openRunStore(profileHome: string): RunStore {
  let db: ProfileDatabase | undefined
  try {
    db = new ProfileDatabase({ profileHome, migrations: RUN_MIGRATIONS })
    return new RunStore(db)
  } catch (error) {
    db?.close()
    if (isProfileRefused(error)) throw error
    const path = join(profileHome, 'run', 'run.db')
    const reason = error instanceof Error ? error.message : String(error)
    throw new RunStoreError('storage_unreadable', `Mousse did not open this profile because it could not open ${path}: ${reason}`, { cause: error })
  }
}

/**
 * Typed, synchronous data access for runs, attempts, receipts and thread events.
 * Every mutation is transactional: it joins the caller's `db.transaction` or opens its own.
 */
export class RunStore {
  /**
   * Why a restart cut off the runs ended with `interruptedBy: 'daemon_restart'` now (`writeTerminalRun` records it on
   * each): the previous daemon's cause from boot, and this daemon's own once its shutdown starts. Unset before boot.
   */
  restartCause: RestartCause | undefined
  private readonly eventListeners = new Set<(event: ThreadEvent) => void>()
  /** Threads whose waiting tasks `settleHold` still has to look at, and whether it is looking now. */
  private readonly settleQueue = new Set<string>()
  private settling = false
  private providerBackground: ((threadId: string) => boolean) | null = null
  private threadBackground: ((threadId: string) => boolean) | null = null
  private unreadSteers: ((threadId: string) => boolean) | null = null

  /** What the gate says of a starter now (`setStarterAccess`). Absent: no other device reaches this computer. */
  private access: Pick<StarterAccess, 'mayStart' | 'sameStarter' | 'covers'> = ONLY_HERE

  constructor(readonly db: ProfileDatabase) {
    db.migrate(RUN_MIGRATIONS)
  }

  setStarterAccess(access: Pick<StarterAccess, 'mayStart' | 'sameStarter' | 'covers'>): void {
    this.access = access
  }

  /** Whether work of `starter` may begin here now (`AccessGate.mayStart`). */
  mayStart(starter: Starter): boolean {
    return this.access.mayStart(starter)
  }

  /** Whether two pieces of work came from the same devices. */
  sameStarter(a: Starter, b: Starter): boolean {
    return this.access.sameStarter(a, b)
  }

  /** Whether a turn of `run` takes in what came from `starter` and is still from the devices it was (`AccessGate.covers`). */
  covers(run: Starter, starter: Starter): boolean {
    return this.access.covers(run, starter)
  }

  /** Whether text from `starter` may join run `runId`: only when it is known where both came from. */
  sharesRun(runId: string | null, starter: Starter): boolean {
    const own = this.starterOf(runId)
    return own === starter || (own !== 'unknown' && starter !== 'unknown')
  }

  /** Run `runId` is about to read what `starter` wrote: from then on it came from there too, and so does the work it makes. */
  takeIn(runId: string, starter: Starter): void {
    const own = this.starterOf(runId)
    const both = commonStarter([own, starter])
    if (both !== own) this.db.statement('UPDATE runs SET starter = ? WHERE run_id = ?').run(both, runId)
  }

  /**
   * Input (4) of the hold predicate (`childBusy`): whether the provider still runs background work
   * for a thread after its runs ended. The host supplies it; it must be synchronous and in memory,
   * because the predicate reads it inside transactions. Absent means no thread has any.
   */
  setProviderBackgroundWork(read: ((threadId: string) => boolean) | null): void {
    this.providerBackground = read
  }

  /** Never throws: a provider that cannot answer has no background work to wait for. */
  providerBackgroundWork(threadId: string): boolean {
    try {
      return this.providerBackground?.(threadId) === true
    } catch {
      return false
    }
  }

  /**
   * Input (6) of the hold predicate (`childBusy`): whether the thread's agent left work running that will tell it when
   * it ends (a monitor, a background command or a `keep_working` hold). Synchronous and in memory, like
   * `setProviderBackgroundWork`. Absent means no thread has any.
   */
  setThreadBackgroundWork(read: ((threadId: string) => boolean) | null): void {
    this.threadBackground = read
  }

  /** Never throws: a host that cannot answer has no background work to wait for. */
  threadBackgroundWork(threadId: string): boolean {
    try {
      return this.threadBackground?.(threadId) === true
    } catch {
      return false
    }
  }

  /**
   * Input (5) of the hold predicate (`childBusy`): whether the thread's live turn holds steers it has
   * not read yet. A person's plain-text steer lives only in the turn's memory until the turn settles
   * and queues it as a follow-up turn, which happens after the turn's terminal write; without this the
   * thread would look idle in between and its task would publish before the thread answered the steer.
   * Synchronous and in memory, like `setProviderBackgroundWork`. Absent means no thread has any.
   */
  setUnreadSteers(read: ((threadId: string) => boolean) | null): void {
    this.unreadSteers = read
  }

  /** Never throws: a host that cannot answer has no unread steers to wait for. */
  hasUnreadSteers(threadId: string): boolean {
    try {
      return this.unreadSteers?.(threadId) === true
    } catch {
      return false
    }
  }

  /**
   * Something `settleWaitingDelegations` reads for `threadId` changed: a run ended, an inbox row or
   * a delivery effect changed status, a delegation of the thread left `running`, a queue entry was
   * removed, the provider's or the thread's own background work changed. Publishes the tasks waiting on the thread that
   * are no longer held, inside the caller's transaction (or one of its own). A call made while a
   * settlement is running (publishing one task changes the next thread's inputs) is queued and
   * handled after the current thread is done, so no thread is judged on a half-written state.
   */
  settleHold(threadId: string): void {
    this.settleQueue.add(threadId)
    if (this.settling) return
    this.settling = true
    try {
      while (this.settleQueue.size) {
        const [next] = this.settleQueue
        this.settleQueue.delete(next)
        settleWaitingDelegations(this, next)
      }
    } finally {
      // A throw leaves the threads still queued for the next call: settling is idempotent, so a
      // thread whose turn did not come is judged then. (Inside a transaction the throw rolls back
      // what was written, and the next evaluation reads the committed state.)
      this.settling = false
    }
  }

  /**
   * Observes every appended thread event after its transaction commits, in `seq` order. Events
   * of a rolled-back transaction are never delivered. Covers appends from the engine, the outbox,
   * the tool ledger and the reconciler alike.
   */
  onEvent(listener: (event: ThreadEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  createRun(input: {
    threadId: string
    starter: Starter
    source: string
    clientRequestId?: string
    userMessageId?: string
    requestedAt?: string
    outcome?: RunOutcome
  }): RunRecord {
    return this.db.transaction(() => {
      const max = this.db
        .statement('SELECT COALESCE(MAX(ordinal), 0) AS max FROM runs WHERE thread_id = ?')
        .get(input.threadId)!
      const ordinal = Number(max.max) + 1
      const record: RunRecord = {
        runId: makeRunId(input.threadId, ordinal),
        starter: input.starter,
        threadId: input.threadId,
        ordinal,
        status: 'queued',
        epoch: 0,
        activeAttemptId: null,
        source: input.source,
        clientRequestId: input.clientRequestId ?? null,
        userMessageId: input.userMessageId ?? null,
        requestedAt: input.requestedAt ?? this.now(),
        startedAt: null,
        completedAt: null,
        outcome: input.outcome ?? null,
        heartbeatAt: null
      }
      this.db
        .statement(
          `INSERT INTO runs(run_id, thread_id, ordinal, status, epoch, active_attempt_id, source,
             client_request_id, user_message_id, requested_at, started_at, completed_at, outcome, stop_generation, starter)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(...runParams(record), currentStopGeneration(this, record.threadId), record.starter)
      this.appendEvent({
        threadId: record.threadId,
        runId: record.runId,
        type: 'run.created',
        payload: record
      })
      return record
    })
  }

  createAttempt(input: { runId: string; reason: AttemptReason }): AttemptRecord {
    return this.db.transaction(() => {
      const run = this.requireRun(input.runId)
      if (TERMINAL_RUN_STATUSES.has(run.status))
        fail('bad_request', `Cannot create an attempt for terminal run ${run.runId}.`)
      const max = this.db
        .statement('SELECT COALESCE(MAX(ordinal), 0) AS max FROM run_attempts WHERE run_id = ?')
        .get(run.runId)!
      const ordinal = Number(max.max) + 1
      const record: AttemptRecord = {
        attemptId: makeAttemptId(run.runId, ordinal),
        runId: run.runId,
        ordinal,
        reason: input.reason,
        status: 'pending',
        providerRef: null,
        startedAt: null,
        completedAt: null
      }
      this.db
        .statement(
          `INSERT INTO run_attempts(attempt_id, run_id, ordinal, reason, status, provider_ref,
             started_at, completed_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(...attemptParams(record))
      this.db
        .statement('UPDATE runs SET active_attempt_id = ? WHERE run_id = ?')
        .run(record.attemptId, run.runId)
      this.appendEvent({
        threadId: run.threadId,
        runId: run.runId,
        type: 'attempt.created',
        payload: record
      })
      return record
    })
  }

  /** Compare-and-set on `(run_id, epoch)`. Terminal statuses are final. */
  casRunStatus(input: {
    runId: string
    expectedEpoch: number
    status: RunStatus
    patch?: RunPatch
  }): RunRecord {
    return this.db.transaction(() => {
      const current = this.requireCasTarget(input.runId, input.expectedEpoch)
      const next: RunRecord = { ...current, status: input.status, epoch: current.epoch + 1 }
      const patch = input.patch ?? {}
      if (patch.startedAt !== undefined) next.startedAt = patch.startedAt
      if (patch.completedAt !== undefined) next.completedAt = patch.completedAt
      if (patch.outcome !== undefined) next.outcome = patch.outcome
      if (patch.activeAttemptId !== undefined) next.activeAttemptId = patch.activeAttemptId
      if (patch.userMessageId !== undefined) next.userMessageId = patch.userMessageId
      return this.writeCas(next, input.expectedEpoch)
    })
  }

  /**
   * Records the agent access level the run's turn was granted. It is a plain column, not a run status
   * write: no epoch moves and no event is appended. Only ever narrower: a second call keeps the narrower
   * level. Returns the level now recorded, or undefined for an unknown run.
   */
  setRunAccessGrant(runId: string, level: AgentAccessLevel): AgentAccessLevel | undefined {
    return this.db.transaction(() => {
      const row = this.db.statement('SELECT access_grant FROM runs WHERE run_id = ?').get(runId)
      if (!row) return undefined
      const next = narrowAgentAccess(isAgentAccessLevel(row.access_grant) ? row.access_grant : undefined, level) ?? 'lineage'
      if (row.access_grant !== next) this.db.statement('UPDATE runs SET access_grant = ? WHERE run_id = ?').run(next, runId)
      return next
    })
  }

  /** The devices run `runId` came from, for the work it makes; `unknown` for a run that is gone, or none. */
  starterOf(runId: string | null | undefined): Starter {
    return (runId ? this.getRun(runId)?.starter : undefined) ?? 'unknown'
  }

  /** The devices the thread's first run came from that got going, not one cancelled before it did; `unknown` for a thread with none. */
  firstStarterOf(threadId: string): Starter {
    const first = this.db.statement('SELECT run_id FROM runs WHERE thread_id = ? AND started_at IS NOT NULL ORDER BY ordinal LIMIT 1').get(threadId)
    return this.starterOf(first ? String(first.run_id) : undefined)
  }

  /** The waiting message run `runId` was made for was edited: the run comes from where the message does now. One that has started keeps its starter. */
  setQueuedRunStarter(runId: string, starter: Starter): void {
    this.db.statement("UPDATE runs SET starter = ? WHERE run_id = ? AND status = 'queued'").run(starter, runId)
  }

  /** Merges `outcomePatch` into the run outcome under the same CAS rule as `casRunStatus`. */
  casRunOutcome(input: {
    runId: string
    expectedEpoch: number
    outcomePatch: Partial<RunOutcome>
  }): RunRecord {
    return this.db.transaction(() => {
      const current = this.requireCasTarget(input.runId, input.expectedEpoch)
      const outcome = JSON.parse(
        stableStringify({ ...(current.outcome ?? {}), ...input.outcomePatch })
      ) as RunOutcome
      return this.writeCas({ ...current, epoch: current.epoch + 1, outcome }, input.expectedEpoch)
    })
  }

  /**
   * Records the attempt's execution binding once; a later call never replaces it (retries,
   * steering and forks of the attempt reuse the first binding). Returns the stored binding.
   */
  setAttemptBinding(attemptId: string, binding: ExecutionBinding): ExecutionBinding {
    return this.db.transaction(() => {
      const current = this.getAttempt(attemptId)
      if (!current) fail('bad_request', `Unknown attempt ${attemptId}.`)
      if (current.executionBinding) return current.executionBinding
      this.db.statement('UPDATE run_attempts SET execution_binding = ? WHERE attempt_id = ?').run(stableStringify(binding), attemptId)
      return binding
    })
  }

  setAttemptStatus(input: {
    attemptId: string
    status: AttemptStatus
    providerRef?: ProviderRef | null
    startedAt?: string | null
    completedAt?: string | null
  }): AttemptRecord {
    return this.db.transaction(() => {
      const current = this.getAttempt(input.attemptId)
      if (!current) fail('bad_request', `Unknown attempt ${input.attemptId}.`)
      const next: AttemptRecord = { ...current, status: input.status }
      if (input.providerRef !== undefined) next.providerRef = input.providerRef
      if (input.startedAt !== undefined) next.startedAt = input.startedAt
      if (input.completedAt !== undefined) next.completedAt = input.completedAt
      this.db
        .statement(
          `UPDATE run_attempts SET status = ?, provider_ref = ?, started_at = ?, completed_at = ?
           WHERE attempt_id = ?`
        )
        .run(
          next.status,
          jsonOrNull(next.providerRef),
          next.startedAt,
          next.completedAt,
          next.attemptId
        )
      const run = this.requireRun(next.runId)
      this.appendEvent({
        threadId: run.threadId,
        runId: run.runId,
        type: 'attempt.status',
        payload: next
      })
      return next
    })
  }

  /**
   * Records that the executing turn is alive (SPEC §12.4 rule 2). A liveness touch, not a status
   * write: no epoch bump and no event. Returns false for an unknown or terminal run.
   */
  touchHeartbeat(runId: string, now: string): boolean {
    return this.db.transaction(() => {
      const result = this.db
        .statement(
          `UPDATE runs SET heartbeat_at = ? WHERE run_id = ? AND status NOT IN (${TERMINAL_SQL})`
        )
        .run(now, runId)
      return Number(result.changes) === 1
    })
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.statement('SELECT * FROM runs WHERE run_id = ?').get(runId)
    return row ? toRun(row) : null
  }

  /**

   * The one run that currently owns the thread's execution (`starting|running|finalizing`).
   * Queued runs wait behind it and are listed by `listQueuedRuns`. More than one active run is
   * an invariant violation (SPEC §2.3) and raises `conflict`.
   */
  getActiveRun(threadId: string): RunRecord | null {
    const rows = this.db
      .statement(
        `SELECT * FROM runs WHERE thread_id = ? AND status IN ('starting','running','finalizing')
         ORDER BY ordinal LIMIT 2`
      )
      .all(threadId)
    if (rows.length > 1) fail('conflict', `Thread ${threadId} has more than one active run.`)
    return rows.length ? toRun(rows[0]) : null
  }

  /** Ids of every run that is working now (`starting|running|finalizing`), in every thread of the profile. */
  activeRunIds(): string[] {
    return this.db
      .statement(`SELECT run_id FROM runs WHERE status NOT IN (${TERMINAL_SQL}) AND status IN ('starting','running','finalizing')`)
      .all()
      .map((row) => String(row.run_id))
  }

  /**
   * The thread's `paused` run (SPEC §5), or null. A paused run is not active: the thread accepts a
   * person's message. At most one exists; more than one is an invariant violation and raises `conflict`.
   */
  getPausedRun(threadId: string): RunRecord | null {
    const rows = this.db
      .statement(`SELECT * FROM runs WHERE thread_id = ? AND status = 'paused' ORDER BY ordinal LIMIT 2`)
      .all(threadId)
    if (rows.length > 1) fail('conflict', `Thread ${threadId} has more than one paused run.`)
    return rows.length ? toRun(rows[0]) : null
  }

  /** Runs waiting to start on this thread, oldest first. */
  listQueuedRuns(threadId: string): RunRecord[] {
    return this.db
      .statement(`SELECT * FROM runs WHERE thread_id = ? AND status = 'queued' ORDER BY ordinal`)
      .all(threadId)
      .map(toRun)
  }

  /**
   * The binding of every attempt on the thread, but those of `exceptRunId`. Undefined when a run started without one:
   * what it ran on is not known.
   */
  threadBindings(threadId: string, exceptRunId?: string): ExecutionBinding[] | undefined {
    const rows = this.db.statement(`SELECT DISTINCT a.execution_binding AS binding
      FROM runs r LEFT JOIN run_attempts a ON a.run_id = r.run_id
      WHERE r.thread_id = ? AND r.run_id IS NOT ? AND (r.started_at IS NOT NULL OR a.started_at IS NOT NULL OR a.execution_binding IS NOT NULL)`).all(threadId, exceptRunId ?? null)
    const bindings = rows.map((row) => json<ExecutionBinding>(row.binding))
    return bindings.every((binding) => binding !== null) ? bindings as ExecutionBinding[] : undefined
  }

  /** Newest first. */
  listRuns(threadId: string, options: { limit?: number } = {}): RunRecord[] {
    return this.db
      .statement('SELECT * FROM runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?')
      .all(threadId, limit(options.limit))
      .map(toRun)
  }

  /** The thread's runs after `ordinal` that `sources` started, oldest first, without those whose message joined another run. */
  runsAfter(threadId: string, ordinal: number, sources: readonly string[]): RunRecord[] {
    return this.db
      .statement(`SELECT * FROM runs WHERE thread_id = ? AND ordinal > ? AND source IN (SELECT value FROM json_each(?)) AND (outcome IS NULL OR json_extract(outcome, '$.joinedRunId') IS NULL) ORDER BY ordinal`)
      .all(threadId, ordinal, JSON.stringify(sources))
      .map(toRun)
  }

  /**
   * The thread's newest run, leaving out one made for a message that joined another run (`RunOutcome.joinedRunId`): it
   * never started, and says nothing about how the thread's last work ended.
   */
  latestRun(threadId: string): RunRecord | undefined {
    const row = this.db
      .statement(`SELECT * FROM runs WHERE thread_id = ? AND (outcome IS NULL OR json_extract(outcome, '$.joinedRunId') IS NULL) ORDER BY ordinal DESC LIMIT 1`)
      .get(threadId)
    return row ? toRun(row) : undefined
  }

  /** Whether a message another thread's agent sent joined run `runId`, which read it (`RunOutcome.joinedRunId`). */
  agentMessageJoined(threadId: string, runId: string): boolean {
    return this.db
      .statement(`SELECT 1 FROM runs WHERE thread_id = ? AND json_extract(outcome, '$.joinedRunId') = ? AND json_extract(outcome, '$.sentByAgent') = 1 LIMIT 1`)
      .get(threadId, runId) !== undefined
  }

  /** Whether the thread has a run that has not ended (queued, active, waiting or paused). */
  hasNonTerminalRun(threadId: string): boolean {
    return this.db
      .statement(`SELECT 1 FROM runs WHERE thread_id = ? AND status NOT IN (${TERMINAL_SQL}) LIMIT 1`)
      .get(threadId) !== undefined
  }

  listNonTerminalRuns(): RunRecord[] {
    return this.db
      .statement(
        `SELECT * FROM runs WHERE status NOT IN (${TERMINAL_SQL})
         ORDER BY thread_id, ordinal`
      )
      .all()
      .map(toRun)
  }

  /**
   * The runs of `threadIds` that have not ended, as `listNonTerminalRuns` lists them (by thread, then ordinal), read
   * through the thread index: a lookup over a few threads never reads every run of the profile.
   */
  listNonTerminalRunsOf(threadIds: Iterable<string>): RunRecord[] {
    const ids = [...new Set(threadIds)]
    if (!ids.length) return []
    return this.db
      .statement(
        `SELECT * FROM runs WHERE thread_id IN (SELECT value FROM json_each(?)) AND status NOT IN (${TERMINAL_SQL})
         ORDER BY thread_id, ordinal`
      )
      .all(JSON.stringify(ids))
      .map(toRun)
  }

  getAttempt(attemptId: string): AttemptRecord | null {

    const row = this.db.statement('SELECT * FROM run_attempts WHERE attempt_id = ?').get(attemptId)
    return row ? toAttempt(row) : null
  }

  /** The thread that ran each of these agent sessions (a Claude Code session, a Codex thread), where one did. */
  threadsForSessions(sessionIds: readonly string[]): Map<string, string> {
    const found = new Map<string, string>()
    if (sessionIds.length === 0) return found
    const rows = this.db
      .statement(
        `SELECT DISTINCT json_extract(a.provider_ref, '$.sessionId') AS session_id, r.thread_id AS thread_id
           FROM run_attempts a JOIN runs r ON r.run_id = a.run_id
          WHERE json_extract(a.provider_ref, '$.sessionId') IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(sessionIds))
    for (const row of rows) found.set(String(row.session_id), String(row.thread_id))
    return found
  }

  listAttempts(runId: string): AttemptRecord[] {
    return this.db
      .statement('SELECT * FROM run_attempts WHERE run_id = ? ORDER BY ordinal')
      .all(runId)
      .map(toAttempt)
  }

  getReceipt(clientRequestId: string): ReceiptRecord | null {
    const row = this.db
      .statement('SELECT * FROM receipts WHERE client_request_id = ?')
      .get(clientRequestId)
    return row ? toReceipt(row) : null
  }

  /**
   * The `thread_create` receipts made since `sinceIso` whose thread has no completion marker (an `agent.action` event
   * `created_thread`), oldest first: what boot repair looks at, in one query that reads no event of a finished creation.
   */
  listUnfinishedThreadCreations(sinceIso: string): ReceiptRecord[] {
    return this.db
      .statement(
        `SELECT * FROM receipts r WHERE r.command_kind = 'thread_create' AND r.created_at >= ?
           AND NOT EXISTS (SELECT 1 FROM thread_events e WHERE e.thread_id = json_extract(r.result, '$.threadId')
             AND e.type = 'agent.action' AND json_extract(e.payload, '$.action') = 'created_thread')
         ORDER BY r.created_at, r.client_request_id`
      )
      .all(sinceIso)
      .map(toReceipt)
  }

  /**
   * The threads where a receipt of `commandKind` whose request id starts with `prefix` admitted a run that has not
   * started yet (queued, or starting), oldest first: where such a request's message may still wait in a queue.
   */
  receiptThreadsWithWaitingRuns(prefix: string, commandKind: string): string[] {
    return this.db
      .statement(
        `SELECT r.thread_id AS thread_id FROM receipts r JOIN runs u ON u.run_id = json_extract(r.result, '$.runId')
         WHERE r.client_request_id >= ? AND r.client_request_id < ? AND r.command_kind = ? AND u.status IN ('queued', 'starting')
         GROUP BY r.thread_id ORDER BY MIN(r.created_at)`
      )
      .all(prefix, `${prefix}￿`, commandKind)
      .map((row) => String((row as { thread_id: unknown }).thread_id))
  }

  /** The thread has an `agent.action` event of this action (the completion marker of a thread an agent created). */
  hasAgentAction(threadId: string, action: string): boolean {
    return Boolean(
      this.db
        .statement(`SELECT 1 AS found FROM thread_events WHERE thread_id = ? AND type = 'agent.action' AND json_extract(payload, '$.action') = ? LIMIT 1`)
        .get(threadId, action)
    )
  }

  putReceipt(record: ReceiptRecord): ReceiptRecord {
    return this.db.transaction(() => {
      if (this.getReceipt(record.clientRequestId))
        fail('conflict', `Receipt ${record.clientRequestId} already exists.`)
      this.db
        .statement(
          `INSERT INTO receipts(client_request_id, thread_id, command_kind, status, result, created_at)
           VALUES(?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.clientRequestId,
          record.threadId,
          record.commandKind,
          record.status,
          jsonOrNull(record.result),
          record.createdAt
        )
      return record
    })
  }

  /** Keeps why an agent's message did not join the running reply, decided after its send was stored: a repeat says the same. */
  recordNotJoined(threadId: string, requestId: string, reason: string): void {
    this.db.statement(
      `UPDATE receipts SET result = json_set(result, '$.notJoined', ?)
       WHERE client_request_id = ? AND thread_id = ? AND command_kind = 'send' AND status = 'accepted'
         AND json_extract(result, '$.notJoined') IS NULL`
    ).run(reason, requestId, threadId)
  }

  /** Records provider acceptance before dropping the queue row that identifies this send. */
  recordSteerDelivery(threadId: string, requestId: string, itemId: string, runId: string): void {
    this.db.statement(
      `UPDATE receipts SET result = json_set(result, '$.steerDeliveredRunId', ?)
       WHERE client_request_id = ? AND thread_id = ? AND command_kind = 'send' AND status = 'accepted'
         AND json_extract(result, '$.steerRunId') = ?
         AND (json_extract(result, '$.steerMessageId') = ? OR json_extract(result, '$.steerMessageId') IS NULL)
         AND json_extract(result, '$.steerDeliveredRunId') IS NULL`
    ).run(runId, requestId, threadId, runId, itemId)
  }

  /** Appends to the thread's event log and returns the new `seq`. */
  appendEvent(input: {
    threadId: string
    runId?: string | null
    type: string
    payload: unknown
  }): number {
    return this.db.transaction(() => {
      const payload = stableStringify(input.payload)
      const stored = storePayload(input.type, input.payload, payload)
      const createdAt = this.now()
      const result = this.db
        .statement(
          'INSERT INTO thread_events(thread_id, run_id, type, payload, created_at, packed) VALUES(?, ?, ?, ?, ?, ?)'
        )
        .run(input.threadId, input.runId ?? null, input.type, stored.payload, createdAt, stored.packed)
      const seq = Number(result.lastInsertRowid)
      if (this.eventListeners.size) {
        const event: ThreadEvent = {
          seq,
          threadId: input.threadId,
          runId: input.runId ?? null,
          type: input.type,
          payload: JSON.parse(payload) as unknown,
          createdAt
        }
        this.db.afterCommit(() => {
          for (const listener of this.eventListeners) {
            try {
              listener(event)
            } catch {
              /* A listener cannot undo a durable commit. */
            }
          }
        })
      }
      return seq
    })
  }

  /** Ascending by `seq`, strictly after `afterSeq`. */
  listEvents(threadId: string, options: { afterSeq?: number; limit?: number } = {}): ThreadEvent[] {
    const afterSeq = options.afterSeq ?? 0
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      fail('bad_request', 'afterSeq must be a nonnegative integer.')
    return this.db
      .statement('SELECT * FROM thread_events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?')
      .all(threadId, afterSeq, limit(options.limit))
      .map(toEvent)
  }

  maxSeq(threadId: string): number {
    const row = this.db
      .statement('SELECT COALESCE(MAX(seq), 0) AS max FROM thread_events WHERE thread_id = ?')
      .get(threadId)!
    return Number(row.max)
  }

  private now(): string {
    return new Date(this.db.clock()).toISOString()
  }

  private requireRun(runId: string): RunRecord {
    const run = this.getRun(runId)
    if (!run) fail('bad_request', `Unknown run ${runId}.`)
    return run
  }

  private requireCasTarget(runId: string, expectedEpoch: number): RunRecord {
    if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0)
      fail('bad_request', 'expectedEpoch must be a nonnegative integer.')
    const current = this.requireRun(runId)
    if (current.epoch !== expectedEpoch)
      fail('stale_write', `Run ${runId} is at epoch ${current.epoch}, not ${expectedEpoch}.`)
    if (TERMINAL_RUN_STATUSES.has(current.status))
      fail('bad_request', `Run ${runId} is ${current.status}; terminal states are final.`)
    return current
  }

  private writeCas(next: RunRecord, expectedEpoch: number): RunRecord {
    const result = this.db
      .statement(
        `UPDATE runs SET status = ?, epoch = epoch + 1, active_attempt_id = ?, user_message_id = ?,
           started_at = ?, completed_at = ?, outcome = ?
         WHERE run_id = ? AND epoch = ?`
      )
      .run(
        next.status,
        next.activeAttemptId,
        next.userMessageId,
        next.startedAt,
        next.completedAt,
        jsonOrNull(next.outcome),
        next.runId,
        expectedEpoch
      )
    if (Number(result.changes) !== 1)
      fail('stale_write', `Run ${next.runId} changed since epoch ${expectedEpoch}.`)
    this.appendEvent({
      threadId: next.threadId,
      runId: next.runId,
      type: 'run.status',
      payload: next
    })
    return next
  }
}

function limit(value: number | undefined): number {
  if (value === undefined) return -1
  if (!Number.isSafeInteger(value) || value < 1)
    fail('bad_request', 'limit must be a positive integer.')
  return value
}

function jsonOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : stableStringify(value)
}

function runParams(record: RunRecord): SQLInputValue[] {
  return [
    record.runId,
    record.threadId,
    record.ordinal,
    record.status,
    record.epoch,
    record.activeAttemptId,
    record.source,
    record.clientRequestId,
    record.userMessageId,
    record.requestedAt,
    record.startedAt,
    record.completedAt,
    jsonOrNull(record.outcome)
  ]
}

function attemptParams(record: AttemptRecord): SQLInputValue[] {
  return [
    record.attemptId,
    record.runId,
    record.ordinal,
    record.reason,
    record.status,
    jsonOrNull(record.providerRef),
    record.startedAt,
    record.completedAt
  ]
}

function toRun(row: Row): RunRecord {
  return {
    runId: String(row.run_id),
    starter: readStarter(row.starter),
    threadId: String(row.thread_id),
    ordinal: Number(row.ordinal),
    status: row.status as RunStatus,
    epoch: Number(row.epoch),
    activeAttemptId: str(row.active_attempt_id),
    source: String(row.source),
    clientRequestId: str(row.client_request_id),
    userMessageId: str(row.user_message_id),
    requestedAt: String(row.requested_at),
    startedAt: str(row.started_at),
    completedAt: str(row.completed_at),
    outcome: json<RunOutcome>(row.outcome),
    heartbeatAt: str(row.heartbeat_at),
    ...(isAgentAccessLevel(row.access_grant) ? { accessGrant: row.access_grant } : {})
  }
}

function toAttempt(row: Row): AttemptRecord {
  const binding = json<ExecutionBinding>(row.execution_binding)
  return {
    attemptId: String(row.attempt_id),
    runId: String(row.run_id),
    ordinal: Number(row.ordinal),
    reason: row.reason as AttemptReason,
    status: row.status as AttemptStatus,
    providerRef: json<ProviderRef>(row.provider_ref),
    startedAt: str(row.started_at),
    completedAt: str(row.completed_at),
    ...(binding ? { executionBinding: binding } : {})
  }
}

function toReceipt(row: Row): ReceiptRecord {
  return {
    clientRequestId: String(row.client_request_id),
    threadId: String(row.thread_id),
    commandKind: String(row.command_kind),
    status: row.status as ReceiptRecord['status'],
    result: json<unknown>(row.result),
    createdAt: String(row.created_at)
  }
}

function toEvent(row: Row): ThreadEvent {
  return {
    seq: Number(row.seq),
    threadId: String(row.thread_id),
    runId: str(row.run_id),
    type: String(row.type),
    payload: JSON.parse(payloadText(row)) as unknown,
    createdAt: String(row.created_at)
  }
}
