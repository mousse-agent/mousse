import { isGivenAccess, isLevel, isProjectScope, NO_ACCESS, type Access, type GivenAccess } from '../../../shared/access'
import { NetError, isId, type NodeId } from '../../../shared/net'
import type { NetDatabase } from './database'

/** What some pairings could do before and can do now. */
export interface AccessMoved {
  before: Access
  /** null: they have none any more, as after the pairing went. */
  after: Access | null
  nodes: readonly NodeId[]
}

function toScope(projects: unknown): Access['projects'] {
  if (projects === null) return null
  // A list this build can't read shows nothing, never everything.
  const list: unknown = JSON.parse(String(projects))
  return isProjectScope(list) ? list : []
}
const toAccess = (row: Record<string, unknown>): Access => ({ level: isLevel(row.level) ? row.level : 'off', projects: toScope(row.projects) })

export const sameAccess = (a: Access, b: Access): boolean => a.level === b.level && JSON.stringify(a.projects) === JSON.stringify(b.projects)

/**
 * What each paired device may do here (`net_device_access`). One pairing is one node, on either network; one without a
 * row is Off, as nobody has picked a mode for it. Asked for every call and every push to a live view, so it answers from
 * memory; what is in memory is read again after each write is on disk, whoever wrote it, and the listeners hear what
 * became different.
 */
export class SqliteDeviceAccess {
  private byNode = new Map<string, Access>()
  private readonly listeners = new Set<(moved: AccessMoved) => void>()
  constructor(private readonly db: NetDatabase) {
    this.byNode = this.read()
  }

  /** Read through to disk so a revoke followed by a new grant cannot revive an old confirmation. */
  fullAccessPeriod(node: NodeId): string | undefined {
    const period = this.db.database.prepare("SELECT full_period FROM net_device_access WHERE node=? AND level='full'").get(node)?.full_period
    return typeof period === 'string' && /^[a-f0-9]{32}$/.test(period) ? period : undefined
  }

  of(node: NodeId): Access {
    return this.byNode.get(node) ?? NO_ACCESS
  }
  /** Whether anybody has picked a mode for `node`. */
  has(node: NodeId): boolean {
    return this.byNode.has(node)
  }
  /** The projects ticked for `node` when it was last Read-only; undefined when it had all of them, or never was. */
  ticked(node: NodeId): Access['projects'] | undefined {
    const row = this.db.database.prepare('SELECT projects FROM net_device_ticks WHERE node=?').get(node)
    return row && toScope(row.projects)
  }
  nodes(): NodeId[] {
    return [...this.byNode.keys()] as NodeId[]
  }

  /** `nodes` (the pairings of one device) may do this from now on. */
  set(nodes: readonly NodeId[], access: GivenAccess): void {
    if (!nodes.length || !nodes.every((node) => isId('node', node)) || !isGivenAccess(access)) throw new NetError('bad_request')
    this.write(() => {
      for (const node of nodes) give(this.db, node, { level: access.level, projects: access.projects ?? null })
    })
  }

  forget(nodes: readonly NodeId[]): void {
    this.write(() => {
      for (const node of nodes) forgetAccess(this.db, node)
    })
  }

  onChange(listener: (moved: AccessMoved) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Reads the table again, after a write of this class or one inside another store's transaction (`accessWritten`). */
  reread(): void {
    const was = this.byNode
    this.byNode = this.read()
    const moves = new Map<string, { before: Access; after: Access | null; nodes: NodeId[] }>()
    for (const node of new Set([...was.keys(), ...this.byNode.keys()]) as Set<NodeId>) {
      const before = was.get(node) ?? NO_ACCESS
      const after = this.byNode.get(node) ?? null
      if (after && was.has(node) && sameAccess(before, after)) continue
      const key = JSON.stringify([before, after])
      const moved = moves.get(key) ?? { before, after, nodes: [] }
      moved.nodes.push(node)
      moves.set(key, moved)
    }
    for (const moved of moves.values())
      for (const listener of this.listeners) {
        try {
          listener(moved)
        } catch {
          // One listener failing cannot keep a lowered level from taking effect in the others.
        }
      }
  }

  private read(): Map<string, Access> {
    return new Map(this.db.database.prepare('SELECT node,level,projects FROM net_device_access').all().map((row) => [String(row.node), toAccess(row)]))
  }
  private write(work: () => void): void {
    this.db.transaction(() => {
      this.db.charge(4)
      work()
      this.db.afterCommit(() => this.reread())
    })
  }
}

// ---- For another store's own transaction. It has `SqliteDeviceAccess.reread` called once that is on disk.

/** What `node` may do, read from the table; undefined when nobody has picked a mode for it. */
export function accessIn(db: NetDatabase, node: NodeId): Access | undefined {
  const row = db.database.prepare('SELECT level,projects FROM net_device_access WHERE node=?').get(node)
  return row && toAccess(row)
}
export function give(db: NetDatabase, node: NodeId, { level, projects }: Access): void {
  if (level !== 'read') {
    // What was ticked outlives the mode it belongs to, so going back to Read-only never shows more than before.
    const was = accessIn(db, node)
    if (was?.level === 'read') {
      if (was.projects) keepTicks(db, node, JSON.stringify(was.projects))
      else dropTicks(db, node)
    }
  }
  db.database
    .prepare(`INSERT INTO net_device_access(node,level,projects,full_period)
      VALUES(?,?,?,CASE WHEN ?='full' THEN lower(hex(randomblob(16))) END)
      ON CONFLICT(node) DO UPDATE SET level=excluded.level,projects=excluded.projects,
        full_period=CASE WHEN excluded.level='full' AND net_device_access.level='full'
          THEN coalesce(net_device_access.full_period,excluded.full_period) ELSE excluded.full_period END`)
    .run(node, level, level === 'read' && projects ? JSON.stringify(projects) : null, level)
}
/** `to` may do what `from` may, and remembers what was ticked for it. */
export function giveSame(db: NetDatabase, from: NodeId, to: NodeId, access: Access): void {
  give(db, to, access)
  const ticks = db.database.prepare('SELECT projects FROM net_device_ticks WHERE node=?').get(from)
  if (ticks) keepTicks(db, to, String(ticks.projects))
  else dropTicks(db, to)
}
const keepTicks = (db: NetDatabase, node: NodeId, projects: string): void =>
  void db.database.prepare('INSERT INTO net_device_ticks(node,projects) VALUES(?,?) ON CONFLICT(node) DO UPDATE SET projects=excluded.projects').run(node, projects)
const dropTicks = (db: NetDatabase, node: NodeId): void => void db.database.prepare('DELETE FROM net_device_ticks WHERE node=?').run(node)
export function forgetAccess(db: NetDatabase, node: NodeId): boolean {
  dropTicks(db, node)
  return Number(db.database.prepare('DELETE FROM net_device_access WHERE node=?').run(node).changes) === 1
}
