import { connect } from 'node:net'
import type { LanAccessState } from '../../shared/netEngine/local'

export interface BlockedLanLink {
  link: string
  code: string
}

const PROBE_TIMEOUT_MS = 2_000

/**
 * Default non-LAN reachability check: one bounded TCP connect to a public endpoint (configured Plus origin or
 * 1.1.1.1:443). Sends no application bytes and closes on connect, so an offline machine returns false promptly.
 */
export function probeNonLanReachable(target?: { host: string; port: number }): Promise<boolean> {
  const host = target?.host || '1.1.1.1'
  const port = target?.port || 443
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const socket = connect({ host, port })
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS)
    timer.unref?.()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Owns the daemon's structured macOS Local Network privacy state (`NetEngineStatus.lanAccess`).
 *
 * Declares `local_network_denied` only when all three hold:
 * 1. At least one real non-tunnel LAN interface reported a send failure (`frontMdns.eligibleLinks`).
 * 2. The failure code is `EHOSTUNREACH` (macOS privacy rejection, not `ENETUNREACH` / no route).
 * 3. A non-LAN reachability check succeeds, so an offline machine never false-alarms.
 */
export class LanAccessMonitor {
  private current: LanAccessState = { state: 'ok' }
  private seq = 0
  private readonly platform: NodeJS.Platform
  private readonly nonLanReachable: () => Promise<boolean>
  private readonly changed: () => void

  constructor(options: {
    platform?: NodeJS.Platform
    nonLanReachable?: () => Promise<boolean>
    changed: () => void
  }) {
    this.platform = options.platform ?? process.platform
    this.nonLanReachable = options.nonLanReachable ?? (() => probeNonLanReachable())
    this.changed = options.changed
  }

  state(): LanAccessState {
    return this.current
  }

  reset(): void {
    this.seq += 1
    this.set({ state: 'ok' })
  }

  update(blockedLinks: readonly BlockedLanLink[]): void {
    const denied = blockedLinks.filter((entry) => entry.code === 'EHOSTUNREACH')
    if (this.platform !== 'darwin' || denied.length === 0) {
      this.reset()
      return
    }
    const interfaces = [...new Set(denied.map((entry) => entry.link))].sort()
    const checkSeq = ++this.seq
    void this.nonLanReachable()
      .catch(() => false)
      .then((reachable) => {
        if (checkSeq !== this.seq) return
        if (reachable) {
          this.set({
            state: 'blocked',
            reason: 'local_network_denied',
            interfaces,
            errno: 'EHOSTUNREACH'
          })
        } else {
          this.set({ state: 'ok' })
        }
      })
  }

  private set(next: LanAccessState): void {
    const same =
      this.current.state === next.state &&
      (next.state === 'ok' ||
        (this.current.state === 'blocked' &&
          this.current.reason === next.reason &&
          this.current.errno === next.errno &&
          this.current.interfaces.length === next.interfaces.length &&
          this.current.interfaces.every((name, idx) => name === next.interfaces[idx])))
    if (same) return
    this.current = next
    this.changed()
  }
}
