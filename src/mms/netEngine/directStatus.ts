import type { NetEngineDirectMiss, NetEngineTransport } from '../../shared/netEngine/local'
import type { EngineRoute } from './session/transport'

/** How long a measured round trip is shown before it is measured again. */
export const RTT_FRESH_MS = 30_000
/** The longest a `conn.rtt` may take: three pings within the helper's wake ping wait each. */
export const RTT_REQUEST_MS = 10_000
/** How long a direct try's result is shown without a newer one: the helper tries again well within it. */
export const MISS_FRESH_MS = 10 * 60_000

/**
 * What the helper said about leaving a relay, and how quick each connection in use is (helper feature
 * `direct-status`). A host this computer reaches through a relay is tried on its own routes and over Direct QUIC in
 * the background; each try that does not move it raises `path.direct`, kept here per host and kind until a direct
 * path comes up, the relayed connection it was about closes, the network changes (`net.changed`), or it is older
 * than `MISS_FRESH_MS`. Only the results about the relayed connection in use are shown. Round trips (`conn.rtt`) are measured when a status is built and the last one is older than
 * `RTT_FRESH_MS`, one at a time per connection.
 */
export class DirectStatus {
  private readonly misses = new Map<string, Map<NetEngineDirectMiss['kind'], NetEngineDirectMiss>>()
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
      if (!miss) return
      let kinds = this.misses.get(identity)
      if (!kinds) this.misses.set(identity, (kinds = new Map()))
      kinds.set(miss.kind, miss)
      return
    }
    if (event.ev === 'conn.up' && event.dir === 'out') {
      const route = event.route as { kind?: unknown } | undefined
      if (route && route.kind !== 'relay') this.misses.delete(identity)
    }
  }

  /** Why the host `identity`, on the relayed connection `conn` now, is not on a direct path, newest first. */
  missesOf(identity: string, conn: number): NetEngineDirectMiss[] {
    const kinds = this.misses.get(identity.toLowerCase())
    const now = this.now()
    return kinds
      ? [...kinds.values()]
          .filter((miss) => miss.conn === conn && now - miss.at < MISS_FRESH_MS)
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
    for (const [identity, kinds] of this.misses) {
      for (const [kind, miss] of kinds) if (miss.conn === conn) kinds.delete(kind)
      if (kinds.size === 0) this.misses.delete(identity)
    }
  }

  /** The helper went: nothing it said holds. */
  clear(): void {
    this.misses.clear()
    this.rtts.clear()
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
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
