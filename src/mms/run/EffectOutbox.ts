import { fail } from './db/RunStoreError'
import { stableStringify } from './json'
import { eventsPass, rowsPass, runForgetPasses, type Blank, type ForgetRun } from './forgetInBatches'
import type { RunStore } from './RunStore'
import { str, type Row } from './db/rows'
import {
  DEFAULT_EFFECT_MAX_ATTEMPTS,
  EFFECT_KIND_SPEC,
  effectLaneClass,
  type EffectClass,
  type EffectKind,
  type EffectKindSpec,
  type EffectLaneClass,
  type EffectRecord,
  type EffectStatus
} from './types'

/** Extra lease time beyond the execution deadline (SPEC §12.3). */
export const EFFECT_LEASE_GRACE_MS = 15_000
const BACKOFF_BASE_MS = 100
const BACKOFF_MAX_MS = 30_000

export type EffectSettlement =
  { settled: true; effect: EffectRecord } | { settled: false; status: EffectStatus | null }

export interface EffectOutboxOptions {
  /** Test-only override of the §12.2 table (e.g. a short timeout). Merged over the defaults. */
  kindSpec?: Partial<Record<EffectKind, EffectKindSpec>>
  now?: () => string
  /** Test-only: lets reserved kinds (SPEC §12.2, no producer yet) be enqueued to exercise lanes. */
  allowReservedKinds?: boolean
}

/** Newest effects `runs.effects` returns per page. */
export const EFFECT_PAGE_MAX = 200

/** `min(30 s, 100 ms·2^(attempts−1))` (SPEC §12.3). */
export function effectBackoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1))
}

export function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
}

/**
 * Durable effect outbox (SPEC §12.1-§12.3) over the run database. Synchronous; every mutation
 * joins the caller's transaction or opens its own and appends an `effect.status` thread event
 * carrying the full record. Settlement is compare-and-set on `(status='running', lease_owner)`.
 */
export class EffectOutbox {
  readonly kindSpec: Readonly<Record<EffectKind, EffectKindSpec>>
  private readonly now: () => string
  private readonly allowReservedKinds: boolean
  private readonly listeners = new Set<() => void>()
  private readonly claimSql: string
  /** Claim statements restricted to a set of lane classes, keyed by the sorted class list. */
  private readonly claimSqlByLanes = new Map<string, string>()

  constructor(
    readonly store: RunStore,
    options: EffectOutboxOptions = {}
  ) {
    this.kindSpec = { ...EFFECT_KIND_SPEC, ...(options.kindSpec ?? {}) }
    this.now = options.now ?? (() => new Date(store.db.clock()).toISOString())
    this.allowReservedKinds = options.allowReservedKinds === true
    const lanes = (['title', 'control', 'resume'] as const)
      .map((lane) => ({
        lane,
        kinds: (Object.keys(this.kindSpec) as EffectKind[])
          .filter((kind) => this.kindSpec[kind].lane === lane)
          .map((kind) => `'${kind}'`)
      }))
      .filter(({ kinds }) => kinds.length)
    const laneOf = (alias: string): string =>
      `(CASE ${lanes
        .map(({ lane, kinds }) => `WHEN ${alias}.kind IN (${kinds.join(',')}) THEN '${lane}' `)
        .join('')}ELSE 'thread' END)`
    // A candidate is claimable only when nothing else in its lane is live: no running row with an
    // unexpired lease, and no earlier pending row, even one waiting out a backoff or a deferral
    // (SPEC §12.3: a lane is FIFO). Each thread has four lanes: the thread lane (turns and
    // replay-safe work), the control lane (interrupt, steer and answers, which must reach a live
    // turn), the title lane and the resume lane (a `run.resume` timer waiting for a usage limit).
    // The oldest claimable row comes first.
    this.claimSql = `UPDATE effects SET status = 'running', attempts = attempts + 1,
        lease_owner = :owner, updated_at = :now,
        lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', :now,
          '+' || ((timeout_ms + ${EFFECT_LEASE_GRACE_MS}) / 1000.0) || ' seconds')
      WHERE effect_id = (
        SELECT c.effect_id FROM effects c
        WHERE c.status = 'pending' AND c.available_at <= :now /*lanes*/
          AND NOT EXISTS (
            SELECT 1 FROM effects o
            WHERE o.thread_id = c.thread_id AND o.rowid <> c.rowid
              AND ${laneOf('o')} = ${laneOf('c')}
              AND ((o.status = 'running' AND o.lease_expires_at > :now)
                OR (o.status = 'pending' AND o.rowid < c.rowid)))
        ORDER BY c.available_at, c.rowid LIMIT 1)
      RETURNING *`
  }

  /** Registers a callback run after any commit that may make an effect claimable. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  specFor(kind: EffectKind): EffectKindSpec {
    const spec = this.kindSpec[kind] as EffectKindSpec | undefined
    if (!spec) fail('bad_request', `Unknown effect kind ${String(kind)}.`)
    return spec
  }

  /**
   * Inserts a pending effect. The default id is deterministic,
   * `effect:<runId|threadId>:<kind>:<n>` with n = existing effects of that kind for the run (or
   * run-less thread) + 1. An existing id is left untouched and returned (no event). A reserved kind
   * (SPEC §12.2: no producer and no executor yet) is refused with `bad_request`.
   */
  enqueue(input: {
    effectId?: string
    threadId: string
    runId?: string | null
    kind: EffectKind
    payload?: unknown
    availableAt?: string
  }): EffectRecord {
    const spec = this.specFor(input.kind)
    if (spec.reserved && !this.allowReservedKinds) fail('bad_request', 'reserved effect kind')
    return this.db.transaction(() => {
      const runId = input.runId ?? null
      const effectId = input.effectId ?? this.nextEffectId(input.threadId, runId, input.kind)
      const now = this.now()
      const inserted = this.db
        .statement(
          `INSERT INTO effects(effect_id, thread_id, run_id, kind, class, status, payload, attempts,
             max_attempts, timeout_ms, available_at, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?, ?)
           ON CONFLICT(effect_id) DO NOTHING RETURNING *`
        )
        .get(
          effectId,
          input.threadId,
          runId,
          input.kind,
          spec.class,
          stableStringify(input.payload ?? null),
          spec.maxAttempts ?? DEFAULT_EFFECT_MAX_ATTEMPTS,
          spec.timeoutMs,
          input.availableAt ?? now,
          now,
          now
        )
      if (!inserted) return this.get(effectId)!
      return this.recorded(toEffect(inserted))
    })
  }

  /**
   * Records an effect that has already happened outside the worker (a notice handed over with a tool's
   * result): inserted and `succeeded` in one transaction, so no executor ever claims it. Same ids and
   * events as `enqueue`.
   */
  recordDone(input: { threadId: string; runId: string; kind: EffectKind; payload?: unknown }): EffectRecord {
    return this.db.transaction(() => {
      const pending = this.enqueue(input)
      if (pending.status !== 'pending') return pending
      const now = this.now()
      return this.write(pending, { status: 'succeeded', attempts: 1, updatedAt: now, completedAt: now })
    })
  }

  /**
   * Claims the next claimable effect for `owner`, or null. One `UPDATE … RETURNING`; the oldest
   * comes first. `lanes` restricts the claim to effect kinds of those lane classes (the worker's turn
   * claimer or a fibre group, SPEC §12.3); without it any kind may be claimed.
   */
  /**
   * Claims the next due effect. With `interactiveSince`, a person's new message (`INTERACTIVE_TURN_SQL`, its run
   * requested at or after that time) is claimed ahead of every other due effect. With `enqueuedSince` too, only such a
   * message or an effect enqueued at or after `enqueuedSince` is claimed (the worker's turn limit holds the rest).
   */
  claimNext(
    owner: string,
    now: string,
    options: { lanes?: readonly EffectLaneClass[]; interactiveSince?: string; enqueuedSince?: string } = {}
  ): EffectRecord | null {
    const since = options.interactiveSince
    const enqueuedSince = since === undefined ? undefined : options.enqueuedSince
    const order = since === undefined ? 'fifo' : enqueuedSince !== undefined ? 'interactiveOrNew' : 'interactiveFirst'
    const sql = options.lanes || order !== 'fifo' ? this.claimSqlFor(options.lanes, order) : this.claimSql
    if (sql === null) return null
    const params: Record<string, string> = { owner, now }
    if (since !== undefined) params.since = since
    if (enqueuedSince !== undefined) params.enqueuedSince = enqueuedSince
    return this.db.transaction(() => {
      const row = this.db.statement(sql).get(params)
      return row ? this.recorded(toEffect(row), false) : null
    })
  }

  /** The claim statement limited to the kinds of `lanes` and ordered by `order`; null when no kind belongs to them. */
  private claimSqlFor(
    lanes: readonly EffectLaneClass[] | undefined,
    order: 'fifo' | 'interactiveFirst' | 'interactiveOrNew'
  ): string | null {
    const key = `${lanes ? [...new Set(lanes)].sort().join(',') : '*'}|${order}`
    const cached = this.claimSqlByLanes.get(key)
    if (cached !== undefined) return cached
    let sql = this.claimSql
    if (lanes) {
      const kinds = (Object.keys(this.kindSpec) as EffectKind[]).filter((kind) =>
        lanes.includes(effectLaneClass(kind))
      )
      if (!kinds.length) return null
      sql = sql.replace('/*lanes*/', `AND c.kind IN (${kinds.map((kind) => `'${kind}'`).join(',')})`)
    }
    if (order === 'interactiveOrNew')
      sql = sql.replace('ORDER BY c.available_at', `AND (c.created_at >= :enqueuedSince OR ${INTERACTIVE_TURN_SQL}) ORDER BY c.available_at`)
    if (order !== 'fifo')
      sql = sql.replace('ORDER BY c.available_at', `ORDER BY CASE WHEN ${INTERACTIVE_TURN_SQL} THEN 0 ELSE 1 END, c.available_at`)
    this.claimSqlByLanes.set(key, sql)
    return sql
  }

  /** Extends the lease while `owner` still holds a running effect. */
  renewLease(effectId: string, owner: string, now: string): boolean {
    return this.db.transaction(() => {
      const effect = this.get(effectId)
      if (!effect || effect.status !== 'running' || effect.leaseOwner !== owner) return false
      const result = this.db
        .statement(
          `UPDATE effects SET lease_expires_at = ?, updated_at = ?
           WHERE effect_id = ? AND status = 'running' AND lease_owner = ?`
        )
        .run(addMs(now, effect.timeoutMs + EFFECT_LEASE_GRACE_MS), now, effectId, owner)
      return Number(result.changes) === 1
    })
  }

  succeed(effectId: string, owner: string, now: string): EffectSettlement {
    return this.db.transaction(() => {
      const current = this.get(effectId)
      if (!current || current.status !== 'running' || current.leaseOwner !== owner)
        return { settled: false, status: current?.status ?? null }
      return {
        settled: true,
        effect: this.write(current, {
          status: 'succeeded',
          leaseExpiresAt: null,
          updatedAt: now,
          completedAt: now
        })
      }
    })
  }

  /** `failed` when attempts are exhausted, else `pending` after the backoff. */
  fail(effectId: string, owner: string, now: string, error: string): EffectSettlement {
    return this.db.transaction(() => {
      const current = this.get(effectId)
      if (!current || current.status !== 'running' || current.leaseOwner !== owner)
        return { settled: false, status: current?.status ?? null }
      return { settled: true, effect: this.retryOrFail(current, now, error) }
    })
  }

  /**
   * A running effect its executor could not run yet (the thread is busy): `pending` again at
   * `availableAt`, lease released, the attempt not counted. Settlement CAS like `succeed`.
   */
  defer(effectId: string, owner: string, now: string, availableAt: string, reason: string): EffectSettlement {
    return this.db.transaction(() => {
      const current = this.get(effectId)
      if (!current || current.status !== 'running' || current.leaseOwner !== owner)
        return { settled: false, status: current?.status ?? null }
      return {
        settled: true,
        effect: this.write(current, {
          status: 'pending',
          attempts: Math.max(0, current.attempts - 1),
          availableAt,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: reason,
          updatedAt: now
        })
      }
    })
  }

  /**
   * The thread's `turn.start` effects deferred because the thread was busy (`defer`, reason `thread_busy`) become due
   * now: the turn that kept them waiting has settled. Returns how many.
   */
  bringForwardDeferred(threadId: string, now: string): number {
    return this.db.transaction(() => {
      let moved = 0
      for (const effect of this.listForThread(threadId, { status: 'pending' })) {
        if (effect.kind !== 'turn.start' || effect.lastError !== 'thread_busy' || effect.availableAt <= now) continue
        this.write(effect, { availableAt: now, updatedAt: now })
        moved += 1
      }
      return moved
    })
  }

  /**
   * Cancels a pending or running effect. Without `owner` there is no lease check (a Stop or
   * boot); with it the cancel is a settlement CAS like `succeed`.
   */
  cancel(effectId: string, now: string, reason: string, owner?: string): EffectSettlement {
    return this.db.transaction(() => {
      const current = this.get(effectId)
      if (!current || (current.status !== 'pending' && current.status !== 'running'))
        return { settled: false, status: current?.status ?? null }
      if (owner !== undefined && (current.status !== 'running' || current.leaseOwner !== owner))
        return { settled: false, status: current.status }
      return { settled: true, effect: this.cancelRecord(current, now, reason) }
    })
  }

  get(effectId: string): EffectRecord | null {
    const row = this.db.statement('SELECT * FROM effects WHERE effect_id = ?').get(effectId)
    return row ? toEffect(row) : null
  }

  /** Oldest first. */
  listForThread(threadId: string, options: { status?: EffectStatus } = {}): EffectRecord[] {
    const rows = options.status
      ? this.db
          .statement('SELECT * FROM effects WHERE thread_id = ? AND status = ? ORDER BY rowid')
          .all(threadId, options.status)
      : this.db.statement('SELECT * FROM effects WHERE thread_id = ? ORDER BY rowid').all(threadId)
    return rows.map(toEffect)
  }

  /**
   * One page of the thread's effects, oldest first: the newest `limit` (at most `EFFECT_PAGE_MAX`)
   * with a cursor below `before`. `cursor` is the oldest returned row's position; pass it as
   * `before` for the previous page. `hasMore` says whether older rows exist.
   */
  pageForThread(
    threadId: string,
    options: { limit?: number; before?: number } = {}
  ): { effects: EffectRecord[]; cursor: number | null; hasMore: boolean } {
    const limit = Math.max(1, Math.min(EFFECT_PAGE_MAX, Math.floor(options.limit ?? EFFECT_PAGE_MAX)))
    const rows = this.db
      .statement(
        `SELECT rowid AS cursor, * FROM effects WHERE thread_id = ? AND rowid < ?
         ORDER BY rowid DESC LIMIT ?`
      )
      .all(threadId, options.before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit).reverse()
    return {
      effects: page.map(toEffect),
      cursor: page.length ? Number(page[0].cursor) : null,
      hasMore
    }
  }

  /**
   * Blanks what the thread's effects carry (a message's text, a steer, an answer, a title's prompt), in their rows and then
   * in the `effect.status` events that repeat them: the thread was deleted for good. The ids a run's records are read by
   * stay (`forgottenPayload`). A later write of one of them copies the blank, since every write reads the row first. It
   * goes in small batches with a turn for the rest of the service between them (`runForgetPasses`). Again is harmless;
   * resolves to how many rows changed.
   */
  async forgetThread(threadId: string, run: ForgetRun = {}): Promise<number> {
    const ids = this.db.statement('SELECT effect_id FROM effects WHERE thread_id = ? ORDER BY rowid').all(threadId).map((row) => String(row.effect_id))
    const blank: Blank = (payload) => (isForgotten(payload) ? undefined : forgottenPayload(payload))
    return runForgetPasses(this.db, [
      rowsPass(this.db, 'effects', 'effect_id', 'payload', ids, blank),
      // An event that cannot be read keeps its place in the log, with nothing in it.
      eventsPass(this.db, threadId, 'effect.status', 'payload', blank, { unreadable: 'blank' })
    ], run)
  }

  /** Oldest first. */
  listForRun(runId: string): EffectRecord[] {
    return this.db
      .statement('SELECT * FROM effects WHERE run_id = ? ORDER BY rowid')
      .all(runId)
      .map(toEffect)
  }

  listRunning(): EffectRecord[] {
    return this.db
      .statement(`SELECT * FROM effects WHERE status = 'running' ORDER BY rowid`)
      .all()
      .map(toEffect)
  }

  listPending(limit = 100): EffectRecord[] {
    return this.db
      .statement(
        `SELECT * FROM effects WHERE status = 'pending' ORDER BY available_at, rowid LIMIT ?`
      )
      .all(limit)
      .map(toEffect)
  }

  /**
   * The earliest `available_at` after `now` among pending effects: the next moment something that is
   * waiting out a delay (a deferral, a backoff) can be claimed. A row that is already due but blocked by an
   * earlier one in its lane does not count: it cannot be claimed before that one is.
   */
  nextFutureAvailableAt(now: string): string | null {
    const row = this.db
      .statement(`SELECT MIN(available_at) AS next FROM effects WHERE status = 'pending' AND available_at > ?`)
      .get(now)
    return typeof row?.next === 'string' ? row.next : null
  }

  /** SPEC §12.4 rule 1: expired running leases go back to pending (or failed) without an owner check. */
  reclaimExpired(now: string, onReclaimed?: (effect: EffectRecord) => void): string[] {
    // Check outside a write transaction so an idle reconciler pass never takes BEGIN IMMEDIATE.
    if (
      !this.db.inTransaction &&
      this.db
        .statement(`SELECT 1 FROM effects WHERE status = 'running' AND lease_expires_at <= ? LIMIT 1`)
        .get(now) === undefined
    )
      return []
    return this.db.transaction(() => {
      const expired = this.db
        .statement(
          `SELECT * FROM effects WHERE status = 'running' AND lease_expires_at <= ? ORDER BY rowid`
        )
        .all(now)
        .map(toEffect)
      for (const effect of expired) {
        const next = this.retryOrFail(effect, now, 'lease expired')
        onReclaimed?.(next)
      }
      return expired.map((effect) => effect.effectId)
    })
  }

  /** Boot step 2 (SPEC §12.5): process-bound effects died with the previous daemon. */
  cancelProcessBound(reason: string, now: string = this.now()): EffectRecord[] {
    return this.db.transaction(() =>
      this.listByClass('process_bound', ['pending', 'running']).map((effect) =>
        this.cancelRecord(effect, now, reason)
      )
    )
  }

  /** Boot step 3 (SPEC §12.5): running replay-safe effects become pending again, available now. */
  requeueRunningReplaySafe(now: string): EffectRecord[] {
    return this.db.transaction(() =>
      this.listByClass('replay_safe', ['running']).map((effect) =>
        this.write(effect, {
          status: 'pending',
          availableAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now
        })
      )
    )
  }

  private get db() {
    return this.store.db
  }

  private listByClass(effectClass: EffectClass, statuses: EffectStatus[]): EffectRecord[] {
    return this.db
      .statement(
        `SELECT * FROM effects WHERE class = ? AND status IN (${statuses.map(() => '?').join(',')})
         ORDER BY rowid`
      )
      .all(effectClass, ...statuses)
      .map(toEffect)
  }

  private nextEffectId(threadId: string, runId: string | null, kind: EffectKind): string {
    const row = runId
      ? this.db
          .statement('SELECT COUNT(*) AS n FROM effects WHERE run_id = ? AND kind = ?')
          .get(runId, kind)!
      : this.db
          .statement(
            'SELECT COUNT(*) AS n FROM effects WHERE thread_id = ? AND run_id IS NULL AND kind = ?'
          )
          .get(threadId, kind)!
    return `effect:${runId ?? threadId}:${kind}:${Number(row.n) + 1}`
  }

  private retryOrFail(current: EffectRecord, now: string, error: string): EffectRecord {
    if (current.attempts >= current.maxAttempts)
      return this.write(current, {
        status: 'failed',
        lastError: error,
        leaseExpiresAt: null,
        updatedAt: now,
        completedAt: now
      })
    return this.write(current, {
      status: 'pending',
      lastError: error,
      availableAt: addMs(now, effectBackoffMs(current.attempts)),
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: now
    })
  }

  private cancelRecord(current: EffectRecord, now: string, reason: string): EffectRecord {
    return this.write(current, {
      status: 'cancelled',
      lastError: reason,
      leaseExpiresAt: null,
      updatedAt: now,
      completedAt: now
    })
  }

  /** Writes a transition guarded on the status this caller read. */
  private write(
    current: EffectRecord,
    patch: Partial<
      Pick<
        EffectRecord,
        | 'status'
        | 'attempts'
        | 'availableAt'
        | 'leaseOwner'
        | 'leaseExpiresAt'
        | 'lastError'
        | 'updatedAt'
        | 'completedAt'
      >
    >
  ): EffectRecord {
    const next: EffectRecord = { ...current, ...patch }
    const result = this.db
      .statement(
        `UPDATE effects SET status = ?, attempts = ?, available_at = ?, lease_owner = ?,
           lease_expires_at = ?, last_error = ?, updated_at = ?, completed_at = ?
         WHERE effect_id = ? AND status = ? AND lease_owner IS ?`
      )
      .run(
        next.status,
        next.attempts,
        next.availableAt,
        next.leaseOwner,
        next.leaseExpiresAt,
        next.lastError,
        next.updatedAt,
        next.completedAt,
        current.effectId,
        current.status,
        current.leaseOwner
      )
    if (Number(result.changes) !== 1)
      fail('stale_write', `Effect ${current.effectId} changed while it was being settled.`)
    this.recorded(next)
    // Every status write except a claim goes through here (succeed, fail, cancel, defer, lease reclaim,
    // boot): a wake or steer for the thread that is no longer in flight stops holding its tasks. A
    // claim (`claimNext`, its own SQL) moves pending to running, which is still in flight, so the
    // hold has nothing to re-evaluate there.
    this.store.settleHold(next.threadId)
    return next
  }

  /** Appends `effect.status`; `notify` wakes subscribers after commit (a lane may have freed). */
  private recorded(effect: EffectRecord, notify = true): EffectRecord {
    this.store.appendEvent({
      threadId: effect.threadId,
      runId: effect.runId,
      type: 'effect.status',
      payload: effect
    })
    if (notify)
      this.db.afterCommit(() => {
        for (const listener of this.listeners) listener()
      })
    return effect
  }
}

/**
 * A `turn.start` for a person's new or queued message (SQL over the claim's row `c`, `:since` bound): its run was requested since
 * the worker started (a send recovered at boot gets a new effect for its old run, so it is not new) and not a turn Mousse or an agent started
 * on its own: no payload `kind` (a bot, wake, continuation or integration turn), no sending agent, no schedule, an
 * interactive origin and none of the sources of a delegated, scheduled, resumed, definition, settle-notice or goal turn.
 * Such a turn is never held by the worker's turn limit, so anything Mousse starts by itself must stay out of it.
 */
export const INTERACTIVE_TURN_SQL = `(c.kind = 'turn.start'
  AND EXISTS (SELECT 1 FROM runs r WHERE r.run_id = c.run_id AND r.requested_at >= :since) AND json_valid(c.payload)
  AND json_extract(c.payload, '$.kind') IS NULL AND json_extract(c.payload, '$.agent') IS NULL
  AND json_extract(c.payload, '$.schedule') IS NULL
  AND COALESCE(json_extract(c.payload, '$.origin'), 'interactive') = 'interactive'
  AND COALESCE(json_extract(c.payload, '$.source'), '') NOT IN
    ('delegation', 'schedule', 'resume', 'definition', 'provider-continuation', 'wake', 'bot', 'integration',
     'thread-notice', 'goal'))`

/**
 * The fields of an effect's payload a forgotten one keeps (`EffectOutbox.forgetThread`): ids that say which run, task,
 * queued message or notices it was for, never what anyone wrote. A wake's code reads `inboxIds` as a list.
 */
const FORGOTTEN_KEEPS = ['kind', 'runId', 'threadId', 'delegationId', 'queueItemId', 'inboxIds'] as const

function forgottenPayload(payload: unknown): Record<string, unknown> {
  const kept: Record<string, unknown> = { forgotten: true }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const key of FORGOTTEN_KEEPS) {
      const value = (payload as Record<string, unknown>)[key]
      if (typeof value === 'string' || (Array.isArray(value) && value.every((id) => typeof id === 'string'))) kept[key] = value
    }
  }
  return kept
}

const isForgotten = (payload: unknown): boolean =>
  Boolean(payload) && typeof payload === 'object' && (payload as { forgotten?: unknown }).forgotten === true
  && Object.keys(payload as object).every((key) => key === 'forgotten' || (FORGOTTEN_KEEPS as readonly string[]).includes(key))

export function toEffect
(row: Row): EffectRecord {
  return {
    effectId: String(row.effect_id),
    threadId: String(row.thread_id),
    runId: str(row.run_id),
    kind: row.kind as EffectKind,
    class: row.class as EffectClass,
    status: row.status as EffectStatus,
    payload: JSON.parse(String(row.payload)) as unknown,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    timeoutMs: Number(row.timeout_ms),
    availableAt: String(row.available_at),
    leaseOwner: str(row.lease_owner),
    leaseExpiresAt: str(row.lease_expires_at),
    lastError: str(row.last_error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: str(row.completed_at)
  }
}
