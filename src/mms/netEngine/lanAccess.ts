import { isIP } from 'node:net'
import type { LanAccessState } from '../../shared/netEngine/local'
import { classifyIp } from '../../shared/netEngine/routes'

export interface BlockedLanLink {
  link: string
  code: string
}

export const LAN_ACCESS_COOLDOWN_MS = 10_000

const LOCAL_HOST_SUFFIX = /\.(?:local|internal|lan|home\.arpa|ts\.net)$/iu

/** Strips an optional URL scheme, path, IPv6 brackets, and port from a relay/route host or endpoint. */
function bareHost(value: string): string | undefined {
  let text = value.trim()
  if (!text) return undefined
  if (text.includes('://')) {
    try {
      return new URL(text).hostname.replace(/^\[|\]$/g, '').toLowerCase() || undefined
    } catch {
      return undefined
    }
  }
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 1 ? text.slice(1, end).toLowerCase() : undefined
  }
  const colon = text.lastIndexOf(':')
  if (colon > 0 && text.indexOf(':') === colon) text = text.slice(0, colon)
  return text.toLowerCase() || undefined
}

/**
 * True only when `hostOrEndpoint` points off the local network and off Tailscale/VPN ranges:
 * - IP literals must classify as `public` (never `lan`, `tailnet`, or `forbidden`).
 * - Hostnames must not be `localhost` or local/mesh suffixes (`*.local`, `*.internal`, `*.lan`, `*.home.arpa`, `*.ts.net`).
 */
export function isOffLanHost(hostOrEndpoint: string | undefined): boolean {
  if (!hostOrEndpoint) return false
  const host = bareHost(hostOrEndpoint)
  if (!host) return false
  if (host === 'localhost' || LOCAL_HOST_SUFFIX.test(host)) return false
  if (isIP(host)) return classifyIp(host) === 'public'
  return true
}

/**
 * Owns the daemon's structured macOS Local Network privacy state (`NetEngineStatus.lanAccess`).
 *
 * Declares `local_network_denied` only when all three hold:
 * 1. At least one real non-tunnel LAN interface reported a send failure (`frontMdns.eligibleLinks`).
 * 2. The failure code is `EHOSTUNREACH` (macOS privacy rejection, not `ENETUNREACH` / no route).
 * 3. Mousse already has real off-LAN reachability (for example connected Mousse Plus, a registered public relay, or a
 *    connected peer over an off-LAN relay). No third-party probe is sent.
 *
 * Checks are single-flight and rate-limited by `cooldownMs` so rapid link flaps never fan out concurrent checks.
 */
export class LanAccessMonitor {
  private current: LanAccessState = { state: 'ok' }
  private seq = 0
  private inFlight = false
  private pending: readonly BlockedLanLink[] | undefined
  private lastCheckAt: number | undefined
  private readonly platform: NodeJS.Platform
  private readonly offLanReachable: () => boolean | Promise<boolean>
  private readonly changed: () => void
  private readonly now: () => number
  private readonly cooldownMs: number

  constructor(options: {
    platform?: NodeJS.Platform
    offLanReachable?: () => boolean | Promise<boolean>
    changed: () => void
    now?: () => number
    cooldownMs?: number
  }) {
    this.platform = options.platform ?? process.platform
    this.offLanReachable = options.offLanReachable ?? (() => false)
    this.changed = options.changed
    this.now = options.now ?? (() => Date.now())
    this.cooldownMs = options.cooldownMs ?? LAN_ACCESS_COOLDOWN_MS
  }

  state(): LanAccessState {
    return this.current
  }

  reset(): void {
    this.seq += 1
    this.pending = undefined
    this.lastCheckAt = undefined
    this.set({ state: 'ok' })
  }

  update(blockedLinks: readonly BlockedLanLink[]): void {
    const denied = blockedLinks.filter((entry) => entry.code === 'EHOSTUNREACH')
    if (this.platform !== 'darwin' || denied.length === 0) {
      this.reset()
      return
    }
    if (this.inFlight) {
      this.pending = denied
      return
    }
    const now = this.now()
    if (this.lastCheckAt !== undefined && now - this.lastCheckAt < this.cooldownMs) {
      return
    }
    this.runCheck(denied, now)
  }

  private runCheck(denied: readonly BlockedLanLink[], startedAt: number): void {
    const interfaces = [...new Set(denied.map((entry) => entry.link))].sort()
    const checkSeq = ++this.seq
    this.inFlight = true
    this.lastCheckAt = startedAt
    let outcome: Promise<boolean>
    try {
      outcome = Promise.resolve(this.offLanReachable())
    } catch {
      outcome = Promise.resolve(false)
    }
    void outcome
      .catch(() => false)
      .then((reachable) => {
        this.inFlight = false
        if (checkSeq === this.seq) {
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
        }
        const next = this.pending
        this.pending = undefined
        if (next && next.length > 0 && checkSeq === this.seq) {
          const now = this.now()
          if (this.lastCheckAt === undefined || now - this.lastCheckAt >= this.cooldownMs) {
            this.runCheck(next, now)
          }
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
