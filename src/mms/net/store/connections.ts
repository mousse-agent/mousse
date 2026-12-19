import { NetError, isId } from '../../../shared/net'
import type { NodeId } from '../../../shared/net'
import type { Clock } from '../contracts'
import type { NetDatabase } from './database'

/**
 * Whether another device of this user's own list is connected here, on this computer alone. `none`: no record, so
 * not connected and open to the automatic rules (an invitation). `connected` and `disconnected` are
 * records a person or a rule wrote; a disconnected device stays so until someone connects it again. `held`: it came
 * in by a connect link (made here, or pasted here to join), so it is not connected until someone answers Allow here.
 * A stored state this build does not know reads as `other`: not connected, and still a record the automatic rules
 * leave alone.
 */
export type ConnectionState = 'none' | 'connected' | 'disconnected' | 'held' | 'other'
/**
 * What writes a record: a person here, Allow for a held device, an invitation, or a connect link.
 */
export type ConnectionSource = 'person' | 'allow' | 'invite' | 'join' | 'link'
type Written = 'connected' | 'disconnected' | 'held'

export interface ConnectionEvent {
  node: NodeId
  before: ConnectionState
  after: ConnectionState
}

const KNOWN = new Set(['connected', 'disconnected', 'held'])

/** `net_connections`, in the Net database. Read on every call and record push, so answered from memory. */
export class SqliteConnections {
  private readonly listeners = new Set<(events: readonly ConnectionEvent[]) => void>()
  private readonly states = new Map<string, ConnectionState>()
  constructor(
    private readonly db: NetDatabase,
    private readonly clock: Clock
  ) {
    for (const row of this.db.database.prepare('SELECT node,state FROM net_connections').all())
      this.states.set(String(row.node), read(String(row.state)))
  }

  state(node: NodeId): ConnectionState {
    return this.states.get(node) ?? 'none'
  }
  connected(node: NodeId): boolean {
    return this.states.get(node) === 'connected'
  }
  /** What wrote the device's record, or undefined with none. */
  source(node: NodeId): string | undefined {
    const row = this.db.database.prepare('SELECT source FROM net_connections WHERE node=?').get(node)
    return row ? String(row.source) : undefined
  }
  set(node: NodeId, state: Written, source: ConnectionSource): void {
    if (!isId('node', node) || !KNOWN.has(state)) throw new NetError('bad_request')
    this.write([node], state, source, false)
  }
  /** Connects the devices that have no record yet; a device that was disconnected stays so. */
  connectUnrecorded(nodes: readonly NodeId[], source: ConnectionSource): void {
    const fresh = nodes.filter((node) => isId('node', node) && !this.states.has(node))
    if (fresh.length) this.write(fresh, 'connected', source, true)
  }
  onChange(listener: (events: readonly ConnectionEvent[]) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private write(
    nodes: readonly NodeId[],
    state: Written,
    source: ConnectionSource,
    onlyUnrecorded: boolean
  ): void {
    const now = this.clock.now(),
      written: NodeId[] = []
    this.db.transaction(() => {
      for (const node of new Set(nodes)) {
        const held = this.db.database
          .prepare('SELECT state FROM net_connections WHERE node=?')
          .get(node)
        if (held && (onlyUnrecorded || String(held.state) === state)) continue
        this.db.charge(1)
        this.db.database
          .prepare(
            'INSERT INTO net_connections(node,state,source,at) VALUES(?,?,?,?) ' +
              'ON CONFLICT(node) DO UPDATE SET state=excluded.state,source=excluded.source,at=excluded.at'
          )
          .run(node, state, source, now)
        written.push(node)
      }
      // Listeners end live work, so they run only once the record is durable.
      this.db.afterCommit(() => {
        const events: ConnectionEvent[] = []
        for (const node of written) {
          const before = this.state(node)
          this.states.set(node, state)
          if (before !== state) events.push({ node, before, after: state })
        }
        if (events.length) this.notify(events)
      })
    })
  }
  private notify(events: readonly ConnectionEvent[]): void {
    for (const listener of this.listeners) {
      try {
        listener(events)
      } catch {
        // One listener failing cannot keep a disconnect from taking effect in the others.
      }
    }
  }
}

function read(value: string): ConnectionState {
  return KNOWN.has(value) ? (value as Written) : 'other'
}
