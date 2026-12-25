import type { Person, PersonId } from '../../../shared/accessByPerson'
import type { NodeId } from '../../../shared/net'
import type { Clock } from '../contracts'
import type { NetDatabase } from './database'

/**
 * `change`: a routed call that changed something here, or may have (`uncertain`).
 * `refused`: something this computer did not let the device open or do (the gate, a thread that was gone, a limit...).
 */
export type BridgeAuditKind = 'change' | 'refused'

/** One call another computer made on this one, as the Devices screen shows it. */
export interface BridgeAuditEntry {
  at: number
  node: NodeId
  /** The protocol method (`files.write`), not the Net method. */
  method: string
  thread?: string
  project?: string
  /** `ok`, `uncertain`, or the reason the call was refused here (`thread_not_found`, ...). */
  outcome: string
  kind: BridgeAuditKind
  /** Whose the device was then; absent while nobody was asked. */
  person?: PersonId
  /** How often it came: more than 1 only for a refusal that came again. */
  count?: number
  /** `agent`: the call was marked as an agent's on the device (`ROUTED_AGENT_KEY`); absent for a person's. */
  actor?: 'agent'
}

/** What a computer read from this one in one hour: how many calls and how many bytes of results. */
export interface BridgeReadTotal {
  node: NodeId
  hour: number
  calls: number
  bytes: number
}

/**
 * What a device did is kept per device and per kind, so the device cannot push its own record out:
 * - A change row is deleted only when it is older than this AND beyond the newest `CHANGE_ROWS_PER_NODE`
 *   rows of that device. A flood of refusals never touches it, and replacing it takes that many real changes.
 * - Refusals have a small budget of their own, newest first.
 * - What the gate, a tunnel or an editor's connection refuses is a row once per `REFUSED_AGAIN_MS` and kind; the ones
 *   after it are counted in that row, so a device cannot make rows for free.
 */
export const BRIDGE_AUDIT_CHANGE_ROWS_PER_NODE = 20_000
export const BRIDGE_AUDIT_CHANGE_KEEP_MS = 30 * 24 * 60 * 60 * 1000
export const BRIDGE_AUDIT_REFUSED_ROWS_PER_NODE = 1_000
/** Hourly read totals are kept this long. */
export const BRIDGE_READ_TOTALS_KEEP_MS = 30 * 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const PRUNE_EVERY = 50
/** How long a refusal of the same kind is only counted after its row. */
export const REFUSED_AGAIN_MS = HOUR_MS

/**
 * What other computers did on this one (`bridge_audit`), and how much they read (`bridge_audit_reads`).
 * Kept in the Net database on this computer only. Changes and refusals are rows; reads are only
 * counted per computer and hour, because stealing data is read volume, not a list of file names.
 * Best effort: a write that fails never decides whether a call runs.
 */
export class SqliteBridgeAudit {
  private inserts = 0
  /** The row each kind of refusal of each device last became, and when. */
  private readonly refusals = new Map<string, { at: number; id: number }>()
  constructor(
    private readonly db: NetDatabase,
    private readonly clock: Clock,
    private readonly personOf?: (node: NodeId) => Person
  ) {}

  /** Answers the row's id, or undefined when it could not be written. */
  record(entry: Omit<BridgeAuditEntry, 'at' | 'person' | 'count'>): number | undefined {
    try {
      return this.db.transaction(() => {
        const person = this.personOf?.(entry.node).id
        this.db.charge(1, 192)
        const { lastInsertRowid } = this.db.database
          .prepare(
            'INSERT INTO bridge_audit(at,node,kind,method,thread,project,outcome,actor,person) VALUES(?,?,?,?,?,?,?,?,?)'
          )
          .run(
            this.clock.now(),
            entry.node,
            entry.kind,
            entry.method.slice(0, 96),
            entry.thread?.slice(0, 256) ?? null,
            entry.project?.slice(0, 256) ?? null,
            entry.outcome.slice(0, 96),
            entry.actor === 'agent' ? 'agent' : null,
            // One nobody was asked about stands for itself (`SqlitePeople`).
            person === undefined || person === entry.node ? null : person
          )
        if (++this.inserts % PRUNE_EVERY === 0) this.prune(entry.node)
        return Number(lastInsertRowid)
      })
    } catch {
      // The audit never decides whether a call runs.
      return undefined
    }
  }

  /** `node` was refused `method`, for `outcome`: a row the first time, then counted in it for a while. */
  refused(node: NodeId, method: string, outcome: string): void {
    const now = this.clock.now()
    const key = `${node}\n${method}\n${outcome}`
    const recent = (row: { at: number } | undefined): boolean => !!row && Math.abs(now - row.at) < REFUSED_AGAIN_MS
    const row = this.refusals.get(key)
    if (row && recent(row)) return this.again(row.id)
    if (this.refusals.size >= 512) for (const [kind, held] of this.refusals) if (!recent(held)) this.refusals.delete(kind)
    const id = this.record({ node, method, outcome, kind: 'refused' })
    if (id !== undefined) this.refusals.set(key, { at: now, id })
  }
  private again(id: number): void {
    try {
      this.db.transaction(() => {
        this.db.charge(1, 32)
        this.db.database.prepare('UPDATE bridge_audit SET count=count+1 WHERE id=?').run(id)
      })
    } catch {
      // Counting is best effort too.
    }
  }

  /** Whether this computer has a change row of `method` for `node` (the first terminal a device opens is told apart by it). */
  has(node: NodeId, method: string): boolean {
    try {
      return (
        this.db.database
          .prepare("SELECT 1 FROM bridge_audit WHERE node=? AND kind='change' AND method=? LIMIT 1")
          .get(node, method) !== undefined
      )
    } catch {
      // Unknown means a notice that may repeat, never one that is lost.
      return false
    }
  }

  countRead(node: NodeId, bytes: number): void {
    try {
      const hour = Math.floor(this.clock.now() / HOUR_MS)
      this.db.transaction(() => {
        this.db.charge(1, 32)
        this.db.database
          .prepare(
            'INSERT INTO bridge_audit_reads(node,hour,calls,bytes) VALUES(?,?,1,?) ON CONFLICT(node,hour) DO UPDATE SET calls=calls+1,bytes=bytes+excluded.bytes'
          )
          .run(node, hour, Math.max(0, Math.floor(bytes)))
      })
    } catch {
      // Counting is best effort too.
    }
  }

  /** The newest rows of one `method` for `node` since `since`: a query by method and time, not a look at the last rows. */
  since(node: NodeId, method: string, since: number, limit = 50): BridgeAuditEntry[] {
    return this.rows('WHERE node=? AND method=? AND at>=? ORDER BY id DESC LIMIT ?', node, method, since, limit)
  }

  recent(limit = 100, node?: NodeId): BridgeAuditEntry[] {
    return node ? this.rows('WHERE node=? ORDER BY id DESC LIMIT ?', node, limit) : this.rows('ORDER BY id DESC LIMIT ?', limit)
  }

  /** What `person` did: from any of their devices then, and before there were people from `nodes`, theirs now. */
  ofPerson(person: PersonId, nodes: readonly NodeId[], limit = 100): BridgeAuditEntry[] {
    return this.rows(
      'WHERE person=? OR (person IS NULL AND node IN (SELECT value FROM json_each(?))) ORDER BY id DESC LIMIT ?',
      person,
      JSON.stringify(nodes),
      limit
    )
  }

  private rows(which: string, ...values: Array<string | number>): BridgeAuditEntry[] {
    return this.db.database
      .prepare(`SELECT at,node,kind,method,thread,project,outcome,actor,person,count FROM bridge_audit ${which}`)
      .all(...values)
      .map((row) => ({
        at: Number(row.at),
        node: row.node as NodeId,
        kind: row.kind as BridgeAuditKind,
        method: String(row.method),
        ...(row.thread === null ? {} : { thread: String(row.thread) }),
        ...(row.project === null ? {} : { project: String(row.project) }),
        outcome: String(row.outcome),
        ...(row.actor === 'agent' ? { actor: 'agent' as const } : {}),
        ...(row.person === null ? {} : { person: String(row.person) }),
        ...(row.count === 1 ? {} : { count: Number(row.count) })
      }))
  }

  /**
   * What some devices did since `since`, for the one-line summary: the changes that went through, counted per
   * method; the ones that may have happened; and the calls that were refused. Notice rows are included, so the
   * caller decides what to count.
   */
  summary(
    nodes: readonly NodeId[],
    since: number
  ): { counts: Array<{ method: string; count: number }>; uncertain: number; refused: number } {
    const rows = this.db.database
      .prepare(
        'SELECT method, kind, outcome = ? AS lost, SUM(count) AS n FROM bridge_audit WHERE node IN (SELECT value FROM json_each(?)) AND at>=? GROUP BY method, kind, lost'
      )
      .all('uncertain', JSON.stringify(nodes), since) as Array<{
      method: string
      kind: BridgeAuditKind
      lost: number
      n: number
    }>
    const counts = new Map<string, number>()
    let uncertain = 0
    let refused = 0
    for (const row of rows) {
      if (row.kind === 'refused') refused += row.n
      else if (row.lost) uncertain += row.n
      else counts.set(row.method, (counts.get(row.method) ?? 0) + row.n)
    }
    return {
      counts: [...counts.entries()].map(([method, count]) => ({ method, count })),
      uncertain,
      refused
    }
  }

  reads(node?: NodeId): BridgeReadTotal[] {
    const rows = (
      node
        ? this.db.database
            .prepare(
              'SELECT node,hour,calls,bytes FROM bridge_audit_reads WHERE node=? ORDER BY hour DESC'
            )
            .all(node)
        : this.db.database
            .prepare('SELECT node,hour,calls,bytes FROM bridge_audit_reads ORDER BY hour DESC')
            .all()
    ) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      node: row.node as NodeId,
      hour: Number(row.hour),
      calls: Number(row.calls),
      bytes: Number(row.bytes)
    }))
  }

  /** Applies both budgets to one device. Runs inside the insert that triggers it. */
  prune(node: NodeId): void {
    this.db.database
      .prepare(
        'DELETE FROM bridge_audit WHERE node=? AND kind=? AND id IN (SELECT id FROM bridge_audit WHERE node=? AND kind=? ORDER BY id DESC LIMIT -1 OFFSET ?)'
      )
      .run(node, 'refused', node, 'refused', BRIDGE_AUDIT_REFUSED_ROWS_PER_NODE)
    this.db.database
      .prepare(
        'DELETE FROM bridge_audit WHERE node=? AND kind=? AND at<? AND id IN (SELECT id FROM bridge_audit WHERE node=? AND kind=? ORDER BY id DESC LIMIT -1 OFFSET ?)'
      )
      .run(
        node,
        'change',
        this.clock.now() - BRIDGE_AUDIT_CHANGE_KEEP_MS,
        node,
        'change',
        BRIDGE_AUDIT_CHANGE_ROWS_PER_NODE
      )
    this.db.database
      .prepare('DELETE FROM bridge_audit_reads WHERE hour < ?')
      .run(Math.floor((this.clock.now() - BRIDGE_READ_TOTALS_KEEP_MS) / HOUR_MS))
  }
}
