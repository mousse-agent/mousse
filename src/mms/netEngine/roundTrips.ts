import type { NetEngineTransport } from '../../shared/netEngine/local'
import type { EngineRoute } from './session/transport'

/** How long a measured round trip is shown before it is measured again. */
export const RTT_FRESH_MS = 30_000
/** The longest a `conn.rtt` may take: three pings within the helper's wake ping wait each. */
export const RTT_REQUEST_MS = 10_000

/**
 * How quick each connection in use is (`conn.rtt`): measured when a status is built and the last one is older than
 * `RTT_FRESH_MS`, one at a time per connection.
 */
export class RoundTrips {
  private readonly rtts = new Map<number, { ms?: number; at: number; measuring: boolean }>()

  constructor(
    private readonly options: {
      /** Measures the connection's round trip; undefined when it did not answer. */
      measure: (conn: number) => Promise<number | undefined>
      /** A round trip came in: the status is built again. */
      changed: () => void
    }
  ) {}

  /** The last round trip of helper connection `conn`, measuring it again when stale. */
  of(conn: number): number | undefined {
    const now = Date.now()
    const known = this.rtts.get(conn)
    if (!known || (!known.measuring && now - known.at >= RTT_FRESH_MS)) {
      const entry = { ms: known?.ms, at: now, measuring: true }
      this.rtts.set(conn, entry)
      void this.options.measure(conn).then(
        (ms) => {
          if (this.rtts.get(conn) !== entry) return
          entry.measuring = false
          entry.at = Date.now()
          const before = entry.ms
          entry.ms = ms
          if (before !== ms) this.options.changed()
        },
        () => {
          if (this.rtts.get(conn) === entry) entry.measuring = false
        }
      )
    }
    return this.rtts.get(conn)?.ms
  }

  /** The helper connection `conn` closed. */
  closed(conn: number): void {
    this.rtts.delete(conn)
  }

  /** The helper went: its connections are gone. */
  clear(): void {
    this.rtts.clear()
  }
}

/** How a connection on `route` carries its bytes, as a device's row names it. */
export function transportOf(route: EngineRoute | undefined): NetEngineTransport | undefined {
  if (!route) return undefined
  return route.kind
}
