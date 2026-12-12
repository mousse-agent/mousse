import type { NetEngineDirectMiss, NetEngineTransport } from '../../shared/netEngine/local'
import type { EngineRoute } from './session/transport'

/** How long a measured round trip is shown before it is measured again. */
export const RTT_FRESH_MS = 30_000
/** The longest a `conn.rtt` may take: three pings within the helper's wake ping wait each. */
export const RTT_REQUEST_MS = 10_000
/** How long a direct try's result is shown without a newer one: the helper tries again well within it. */
export const MISS_FRESH_MS = 10 * 60_000
/** Relayed connections a host's results are kept for (a relay that reconnects gets a new one). */
export const MISS_CONNS_PER_HOST = 4
/** Hosts results are kept for. */
export const MISS_HOSTS = 256
/** Closed connections remembered, so a result that arrives after its connection closed is dropped. */
const CLOSED_REMEMBERED = 64

/**
 * What the helper said about leaving a relay, and how quick each connection in use is (helper feature
 * `direct-status`). A host this computer reaches through a relay is tried on its own routes and over Direct QUIC in
 * the background; each try that does not move it raises `path.direct`, kept here per host and kind until a direct
 * path comes up, the relayed connection it was about closes, the network changes (`net.changed`), or it is older
 * than `MISS_FRESH_MS`. Results are kept per relayed connection, so a late one about an older connection never
 * replaces what was said about the one in use; only the latter is shown. A result without a connection, or about one
 * already closed, is dropped. Storage is bounded (`MISS_CONNS_PER_HOST`, `MISS_HOSTS`), oldest first. Round trips
 * (`conn.rtt`) are measured when a status is built and the last one is older than `RTT_FRESH_MS`, one at a time per
 * connection.
 */
export class DirectStatus {
  /** Per host, per relayed connection, the newest result of each kind. */
  private readonly misses = new Map<
    string,
    Map<number, Map<NetEngineDirectMiss['kind'], NetEngineDirectMiss>>
  >()
  private readonly closedConns: number[] = []
  private readonly rtts = new Map<string, { ms?: number; at: number; measuring: boolean }>()

  constructor(
    private readonly options: {
      /** Measures the connection's round trip; undefined when it did not answer. */
      measure: (conn: number) => Promise<number | undefined>
      /** A round trip came in: the status is built again. */
      changed: () => void
      now?: () => number
    }
  ) {}

  /** A helper event: `path.direct` is kept; a `conn.up` on a path that is not relayed ends the host's misses. */
  heard(event: Record<string, unknown>): void {
    // What earlier tries found says nothing about the network now.
    if (event.ev === 'net.changed') return void this.misses.clear()
    const identity = typeof event.identity === 'string' ? event.identity.toLowerCase() : undefined
    if (!identity) return
    if (event.ev === 'path.direct') {
      const miss = readMiss(event, this.now())
      // Checked before anything is stored: a result about no connection, or a closed one, changes nothing.
      if (!miss || miss.conn === undefined || this.closedConns.includes(miss.conn)) return
      const conns: Map<
        number,
        Map<NetEngineDirectMiss['kind'], NetEngineDirectMiss>
      > = this.misses.get(identity) ?? new Map()
      this.misses.set(identity, conns)
      const kinds: Map<NetEngineDirectMiss['kind'], NetEngineDirectMiss> =
        conns.get(miss.conn) ?? new Map()
      conns.set(miss.conn, kinds)
      kinds.set(miss.kind, miss)
      // Bounded: the connection, then the host, whose newest result is oldest goes first.
      dropOldest(conns, MISS_CONNS_PER_HOST, newestOf)
      dropOldest(this.misses, MISS_HOSTS, (held) => newest([...held.values()].map(newestOf)))
      return
    }
    if (event.ev === 'conn.up' && event.dir === 'out') {
      const route = event.route as { kind?: unknown } | undefined
      if (route && route.kind !== 'relay') this.misses.delete(identity)
    }
  }

  /** Why the host `identity`, on the relayed connection `conn` now, is not on a direct path, newest first. */
  missesOf(identity: string, conn: number): NetEngineDirectMiss[] {
    const kinds = this.misses.get(identity.toLowerCase())?.get(conn)
    const now = this.now()
    return kinds
      ? [...kinds.values()]
          .filter((miss) => now - miss.at < MISS_FRESH_MS)
          .sort((a, b) => b.at - a.at)
      : []
  }

  /** The last round trip of helper connection `conn`, measuring it again when stale. */
  rtt(conn: number): number | undefined {
    const key = String(conn)
    const now = this.now()
    const known = this.rtts.get(key)
    if (!known || (!known.measuring && now - known.at >= RTT_FRESH_MS)) {
      const entry = { ms: known?.ms, at: now, measuring: true }
      this.rtts.set(key, entry)
      void this.options.measure(conn).then(
        (ms) => {
          if (this.rtts.get(key) !== entry) return
          entry.measuring = false
          entry.at = this.now()
          const before = entry.ms
          entry.ms = ms
          if (before !== ms) this.options.changed()
        },
        () => {
          if (this.rtts.get(key) === entry) entry.measuring = false
        }
      )
    }
    return this.rtts.get(key)?.ms
  }

  /** The helper connection `conn` closed: its round trip goes, and what was said about leaving it if it was a relay. */
  closed(conn: number): void {
    this.rtts.delete(String(conn))
    if (!this.closedConns.includes(conn)) {
      this.closedConns.push(conn)
      if (this.closedConns.length > CLOSED_REMEMBERED) this.closedConns.shift()
    }
    for (const [identity, conns] of this.misses) {
      conns.delete(conn)
      if (conns.size === 0) this.misses.delete(identity)
    }
  }

  /** The helper went: nothing it said holds. */
  clear(): void {
    this.misses.clear()
    this.rtts.clear()
    this.closedConns.length = 0
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

function newestOf(kinds: Map<string, NetEngineDirectMiss>): number {
  return newest([...kinds.values()].map((miss) => miss.at))
}

function newest(times: number[]): number {
  return times.length ? Math.max(...times) : 0
}

/** Drops the entries `map` holds past `max`, the one whose newest result is oldest first. */
function dropOldest<K, V>(map: Map<K, V>, max: number, newestAt: (value: V) => number): void {
  while (map.size > max) {
    let oldest: K | undefined
    let oldestAt = Infinity
    for (const [key, value] of map) {
      const at = newestAt(value)
      if (at < oldestAt) [oldest, oldestAt] = [key, at]
    }
    if (oldest === undefined) return
    map.delete(oldest)
  }
}

function readMiss(event: Record<string, unknown>, at: number): NetEngineDirectMiss | undefined {
  const kind = event.kind === 'direct' || event.kind === 'quic' ? event.kind : undefined
  const why = typeof event.why === 'string' && event.why ? event.why.slice(0, 64) : undefined
  if (!kind || !why) return undefined
  const ms = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : undefined
  const directMs = ms(event.direct_ms)
  const relayMs = ms(event.relay_ms)
  const route = event.route as { class?: unknown; address?: unknown } | undefined
  const routeClass =
    route && typeof route.class === 'string' && route.class ? route.class.slice(0, 32) : undefined
  const routeAddress =
    route && typeof route.address === 'string' && route.address && route.address.length <= 512
      ? route.address
      : undefined
  const conn =
    typeof event.conn === 'number' && Number.isInteger(event.conn) ? event.conn : undefined
  return {
    kind,
    why,
    ...(typeof event.reason === 'string' && event.reason
      ? { reason: event.reason.slice(0, 300) }
      : {}),
    ...(directMs !== undefined ? { directMs } : {}),
    ...(relayMs !== undefined ? { relayMs } : {}),
    ...(routeClass ? { routeClass } : {}),
    ...(routeAddress ? { routeAddress } : {}),
    ...(conn !== undefined ? { conn } : {}),
    at
  }
}

/** How a connection on `route` carries its bytes, as a device's row names it. */
export function transportOf(route: EngineRoute | undefined): NetEngineTransport | undefined {
  if (!route) return undefined
  return route.kind
}
