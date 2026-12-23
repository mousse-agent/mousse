import { heartbeatToleranceMs } from './CommandPolicy'
import type { Row } from './db/rows'
import { RunStoreError } from './db/RunStoreError'
import { wakeThreads, type AwaitsAnswer, type CapabilitiesFor, type WakeReport } from './delegation/wake'
import type { EffectOutbox } from './EffectOutbox'
import type { RunStore } from './RunStore'
import { isRunAdmissionStale } from './stopGeneration'
import { strandedQueuedRuns } from './strandedRuns'
import { writeTerminalRun } from './terminal'
import type { ToolInvocations } from './ToolInvocations'
import {
  LOCAL_ACTION_SOURCES,
  TERMINAL_EFFECT_STATUSES,
  TERMINAL_RUN_STATUSES,
  type RunRecord
} from './types'

export const DEFAULT_HEARTBEAT_MS = 10_000
export const DEFAULT_RECONCILE_INTERVAL_MS = 5_000
/** Rule 3: how long a terminal `turn.interrupt` may leave a stopped run non-terminal. */
export const FORCED_INTERRUPT_AFTER_MS = 10_000
/** Rule 5: the error of a stranded queued run whose send cannot be recovered. */
export const NO_TURN_PAYLOAD_ERROR = 'no turn payload after restart'
/** The thread id of reconciler events that belong to no thread (`reconcile.rule_failed`). */
export const RECONCILER_THREAD_ID = '__reconciler__'

export interface RepairReport {
  /** Rule 1: effects whose expired lease was reclaimed. */
  expiredLeases: string[]
  /** Rule 2: runs interrupted for having no live effect and no heartbeat. */
  staleRuns: string[]
  /** Rule 3: stopped runs forced to `interrupted`. */
  forcedInterrupts: string[]
  /** Bot subagent ends the bot port recorded, by inbox id (absent without bots). */
  botResults?: string[]
  /** Rule 4: threads woken (wake runs, steers) for pending inbox rows, and wakes cancelled. */
  wakes: WakeReport
  /** Rule 5: queued runs whose dead `turn.start` was enqueued again from its stored send. */
  queuedStarts: string[]
  /** Rule 5: stranded queued runs with no send to recover, ended `cancelled`. */
  strandedCancelled: string[]
  /** Rule 6: `started` tool invocations of terminal runs marked `outcome_unknown`. */
  outcomeUnknownTools: string[]
  /** Phase 5: expired Mousse MCP credentials deleted this pass (absent without a credential store). */
  prunedCredentials?: number
}

/**
 * Keeps stored state and reality in agreement (SPEC §12.4). Each rule reads stored state and
 * repairs it through the outbox, the tool ledger or a run CAS on the stored epoch (when nothing
 * else is live the reconciler is the authority). Every repair appends a `reconcile.<rule>`
 * event. The reconciler never calls a provider.
 *
 * Rules 1-6 (rule 4, pending inbox rows waking their thread, lives in `delegation/wake.ts`; rule
 * 5's candidates come from `strandedRuns.ts`).
 */
export class Reconciler {
  private readonly store: RunStore
  private readonly outbox: EffectOutbox
  private readonly tools: ToolInvocations
  private readonly now: () => string
  private readonly heartbeatMs: number
  private readonly capabilitiesFor: CapabilitiesFor | undefined
  private readonly awaitsAnswer: AwaitsAnswer | undefined
  private readonly credentials: { pruneExpired(): number } | undefined
  private readonly botResults: (() => string[]) | undefined
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(options: {
    store: RunStore
    outbox: EffectOutbox
    tools: ToolInvocations
    now?: () => string
    heartbeatMs?: number
    /** Rule 4: capabilities of the adapter serving a thread (steer delivery for wakes). */
    capabilitiesFor?: CapabilitiesFor
    /** Rule 4: whether a thread waits on a person's answer (agent notes wait for it). */
    awaitsAnswer?: AwaitsAnswer
    /** Phase 5: Mousse MCP credentials, pruned once per pass (SPEC §15.1, 24 h idle expiry). */
    credentials?: { pruneExpired(): number }
    /** Bot subagent ends, handed to the bot port before rule 4 (`RunEngine.deliverBotResults`). */
    botResults?: () => string[]
  }) {
    this.store = options.store
    this.outbox = options.outbox
    this.tools = options.tools
    this.now = options.now ?? (() => new Date(options.store.db.clock()).toISOString())
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    this.capabilitiesFor = options.capabilitiesFor
    this.awaitsAnswer = options.awaitsAnswer
    this.credentials = options.credentials
    this.botResults = options.botResults
  }

  /**
   * One pass over every rule, in order. A rule that throws does not skip the rest: its report
   * entry is empty and a `reconcile.rule_failed` event (thread `RECONCILER_THREAD_ID`) names it.
   */
  runOnce(): RepairReport {
    const now = this.now()
    const credentials = this.credentials
    const botResults = this.botResults
    // Share the non-terminal runs snapshot across rules when earlier rules made no run changes.
    let nonTerminal: RunRecord[] | null = null
    const listNonTerminal = (): RunRecord[] => (nonTerminal ??= this.store.listNonTerminalRuns())
    const invalidateNonTerminal = (): void => {
      nonTerminal = null
    }
    // Rules run in SPEC order; object literal members evaluate left to right.
    const expiredLeases = this.rule('expired_leases', [], () => this.expiredLeases(now))
    const staleRuns = this.rule('stale_runs', [], () => {
      const repaired = this.staleRuns(now, listNonTerminal())
      if (repaired.length) invalidateNonTerminal()
      return repaired
    })
    const forcedInterrupts = this.rule('forced_interrupts', [], () => {
      const repaired = this.forcedInterrupts(now, listNonTerminal())
      if (repaired.length) invalidateNonTerminal()
      return repaired
    })
    const botDelivered = botResults ? this.rule('bot_results', [], botResults) : undefined
    const wakes = this.rule('wakes', { wakes: [], steers: [], cancelled: [], restored: [] }, () => {
      const report = wakeThreads(this.store, this.outbox, this.capabilitiesFor, now, this.awaitsAnswer)
      if (report.wakes.length || report.cancelled.length) invalidateNonTerminal()
      return report
    })
    const queued = this.rule('queued_starts', { queuedStarts: [], strandedCancelled: [] }, () =>
      this.queuedStarts(now, listNonTerminal())
    )
    const outcomeUnknownTools = this.rule('tools_on_terminal_runs', [], () => this.toolsOnTerminalRuns(now))
    const prunedCredentials = credentials
      ? this.rule('prune_credentials', 0, () => credentials.pruneExpired())
      : undefined
    return {
      expiredLeases,
      staleRuns,
      forcedInterrupts,
      ...(botResults ? { botResults: botDelivered } : {}),
      wakes,
      ...queued,
      outcomeUnknownTools,
      ...(credentials ? { prunedCredentials } : {})
    }
  }

  private rule<T>(name: string, empty: T, run: () => T): T {
    try {
      return run()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[reconciler] rule ${name} failed: ${message}`)
      try {
        this.store.appendEvent({
          threadId: RECONCILER_THREAD_ID,
          type: 'reconcile.rule_failed',
          payload: { rule: name, error: message }
        })
      } catch {
        /* The database itself is failing; the warning above is all we can leave. */
      }
      return empty
    }
  }

  start(intervalMs = DEFAULT_RECONCILE_INTERVAL_MS): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      try {
        this.runOnce()
      } catch (error) {
        console.warn(
          `[reconciler] pass failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Rule 1: an expired lease on a running effect → pending (or failed when exhausted). */
  private expiredLeases(now: string): string[] {
    return this.outbox.reclaimExpired(now, (effect) => {
      this.store.appendEvent({
        threadId: effect.threadId,
        runId: effect.runId,
        type: 'reconcile.expired_lease',
        payload: { effectId: effect.effectId, status: effect.status, attempts: effect.attempts }
      })
    })
  }

  /**
   * Rule 2: a `running|finalizing` run with no running effect whose heartbeat (or start) is older
   * than its silence window (`staleAfterMs`) → `interrupted` by `provider`, error
   * `no terminal event`.
   */
  private staleRuns(now: string, nonTerminal: readonly RunRecord[]): string[] {
    const nowMs = Date.parse(now)
    const repaired: string[] = []
    const candidates = nonTerminal.filter(
      (run) => run.status === 'running' || run.status === 'finalizing'
    )
    for (const run of candidates) {
      const lastSign = run.heartbeatAt ?? run.startedAt ?? run.requestedAt
      if (nowMs - Date.parse(lastSign) <= this.staleAfterMs(run)) continue
      if (this.outbox.listForRun(run.runId).some((effect) => effect.status === 'running')) continue
      const done = this.repairRun(run, 'reconcile.stale_run', { lastHeartbeatAt: lastSign }, () =>
        writeTerminalRun(
          this.store,
          run,
          run.epoch,
          'interrupted',
          { interruptedBy: 'provider', error: 'no terminal event' },
          now
        )
      )
      if (done) repaired.push(run.runId)
    }
    return repaired
  }

  /**
   * Rule 3: a run with `stopRequested` whose latest `turn.interrupt` effect is terminal (or that has
   * none) for more than 10 s while the run is still non-terminal → `interrupted` by `user`.
   */
  private forcedInterrupts(now: string, nonTerminal: readonly RunRecord[]): string[] {
    const repaired: string[] = []
    for (const run of nonTerminal) {
      if (!run.outcome?.stopRequested) continue
      const interrupt = this.outbox
        .listForRun(run.runId)
        .filter((effect) => effect.kind === 'turn.interrupt')
        .at(-1)
      let since: string | null
      if (interrupt) {
        if (!TERMINAL_EFFECT_STATUSES.has(interrupt.status)) continue
        since = interrupt.completedAt ?? interrupt.updatedAt
      } else since = this.stopRequestedAt(run)
      if (!since || Date.parse(now) - Date.parse(since) <= FORCED_INTERRUPT_AFTER_MS) continue
      const done = this.repairRun(
        run,
        'reconcile.forced_interrupt',
        {
          severity: 'warning',
          interruptEffectId: interrupt?.effectId ?? null,
          interruptStatus: interrupt?.status ?? null,
          since
        },
        () =>
          writeTerminalRun(
            this.store,
            run,
            run.epoch,
            'interrupted',
            { interruptedBy: 'user' },
            now
          )
      )
      if (done) repaired.push(run.runId)
    }
    return repaired
  }

  /**
   * Rule 2 window: 2× the heartbeat interval, scaled by `heartbeatToleranceMs` for the adapter that
   * serves the thread (sparse event streams 6×). A local action (undo, revert) runs no effect and no
   * provider: it is exempt while its own heartbeat (`RunEngine.runLocalAction`) is fresh, and
   * interrupted once that heartbeat is older than the base window (its daemon died mid-action).
   */
  private staleAfterMs(run: RunRecord): number {
    if (LOCAL_ACTION_SOURCES.has(run.source)) return 2 * this.heartbeatMs
    let caps: ReturnType<CapabilitiesFor> = null
    try {
      caps = this.capabilitiesFor?.(run.threadId) ?? null
    } catch {
      caps = null
    }
    return 2 * (caps ? heartbeatToleranceMs(caps, this.heartbeatMs) : this.heartbeatMs)
  }

  /**
   * Rule 5: a queued run whose `turn.start` died (boot cancelled it) and whose thread is idle. When
   * the dead effect stored the send, a fresh `turn.start` (next effect ordinal) is enqueued with that
   * payload (`reconcile.restarted_queued_run`; image data is not stored, so images arrive empty);
   * without one (a pre-Phase-2b run) the run ends `cancelled` with `NO_TURN_PAYLOAD_ERROR`
   * (`reconcile.cancelled_stranded_run`), and so does one a Stop came after, which ends without a restart too.
   * Queue items and wake runs are left to their own recovery (`strandedQueuedRuns`).
   */
  private queuedStarts(
    now: string,
    nonTerminal: readonly RunRecord[]
  ): { queuedStarts: string[]; strandedCancelled: string[] } {
    const queuedStarts: string[] = []
    const strandedCancelled: string[] = []
    for (const { run, effectId, payload } of strandedQueuedRuns(this.store, this.outbox, nonTerminal)) {
      const stopped = isRunAdmissionStale(this.store, run.runId)
      if (payload && !stopped) {
        try {
          this.store.db.transaction(() => {
            const effect = this.outbox.enqueue({
              threadId: run.threadId,
              runId: run.runId,
              kind: 'turn.start',
              payload
            })
            this.store.appendEvent({
              threadId: run.threadId,
              runId: run.runId,
              type: 'reconcile.restarted_queued_run',
              payload: { runId: run.runId, effectId: effect.effectId, previousEffectId: effectId }
            })
          })
          queuedStarts.push(run.runId)
        } catch (error) {
          if (!(error instanceof RunStoreError) || (error.code !== 'stale_write' && error.code !== 'conflict'))
            throw error
        }
        continue
      }
      const done = this.repairRun(run, 'reconcile.cancelled_stranded_run', { effectId }, () =>
        writeTerminalRun(this.store, run, run.epoch, 'cancelled', { error: stopped ? 'cancelled_before_start' : NO_TURN_PAYLOAD_ERROR }, now)
      )
      if (done) strandedCancelled.push(run.runId)
    }
    return { queuedStarts, strandedCancelled }
  }

  /** Rule 6: `started` tool invocations whose run is terminal → `outcome_unknown`. */
  private toolsOnTerminalRuns(now: string): string[] {
    const terminal = [...TERMINAL_RUN_STATUSES]
    const rows = this.store.db
      .statement(
        `SELECT t.invocation_id, r.thread_id, r.run_id, r.status AS run_status, t.tool
         FROM tool_invocations t JOIN runs r ON r.run_id = t.run_id
         WHERE t.status = 'started' AND r.status IN (${terminal.map(() => '?').join(',')})
         ORDER BY t.rowid`
      )
      .all(...terminal)
    const repaired: string[] = []
    for (const row of rows as Row[]) {
      const invocationId = String(row.invocation_id)
      const marked = this.store.db.transaction(() => {
        const record = this.tools.markOutcomeUnknown(invocationId, now)
        if (!record) return false
        this.store.appendEvent({
          threadId: String(row.thread_id),
          runId: record.runId,
          type: 'reconcile.tool_outcome_unknown',
          payload: { invocationId, tool: record.tool, runStatus: row.run_status }
        })
        return true
      })
      if (marked) repaired.push(invocationId)
    }
    return repaired
  }

  /** When the stop was recorded: the first `run.status` event carrying `stopRequested`. */
  private stopRequestedAt(run: RunRecord): string | null {
    const row = this.store.db
      .statement(
        `SELECT created_at FROM thread_events
         WHERE run_id = ? AND type = 'run.status' AND json_extract(payload, '$.outcome.stopRequested') = 1
         ORDER BY seq LIMIT 1`
      )
      .get(run.runId)
    return typeof row?.created_at === 'string' ? row.created_at : null
  }

  /** One run repair plus its `reconcile.*` event, atomically. A concurrent writer wins. */
  private repairRun(
    run: RunRecord,
    type: string,
    details: Record<string, unknown>,
    write: () => RunRecord
  ): boolean {
    try {
      this.store.db.transaction(() => {
        const next = write()
        this.store.appendEvent({
          threadId: run.threadId,
          runId: run.runId,
          type,
          payload: { ...details, runId: run.runId, fromStatus: run.status, status: next.status }
        })
      })
      return true
    } catch (error) {
      if (
        error instanceof RunStoreError &&
        (error.code === 'stale_write' || error.code === 'bad_request')
      )
        return false
      throw error
    }
  }
}
