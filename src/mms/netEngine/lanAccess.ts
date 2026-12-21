import { isIP } from 'node:net'
import type { LanAccessState } from '../../shared/netEngine/local'
import { classifyIp } from '../../shared/netEngine/routes'

export interface BlockedLanLink {
  link: string
  code: string
}

export const LAN_ACCESS_COOLDOWN_MS = 10_000

/** Strips an optional URL scheme, path, IPv6 brackets, trailing DNS dots, and port from a relay/route endpoint. */
function bareHost(value: string): string | undefined {
  let text = value.trim()
  if (!text) return undefined
  if (text.includes('://')) {
    try {
      return new URL(text).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/g, '').toLowerCase() || undefined
    } catch {
      return undefined
    }
  }
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 1 ? text.slice(1, end).replace(/\.+$/g, '').toLowerCase() : undefined
  }
  const colon = text.lastIndexOf(':')
  if (colon > 0 && text.indexOf(':') === colon) text = text.slice(0, colon)
  return text.replace(/\.+$/g, '').toLowerCase() || undefined
}

/**
 * True only when `hostOrEndpoint` names a literal IP address that classifies as `public` (never `lan`, `tailnet`, or
 * `forbidden`). Hostnames (including local ones such as `relay.home.arpa.` or split-horizon DNS names) return false
 * because a hostname alone does not prove the reached address is off the local network.
 */
export function isOffLanHost(hostOrEndpoint: string | undefined): boolean {
  if (!hostOrEndpoint) return false
  const host = bareHost(hostOrEndpoint)
  if (!host || !isIP(host)) return false
  return classifyIp(host) === 'public'
}

type TimerHandle = ReturnType<typeof setTimeout>

/**
 * Owns the daemon's structured macOS Local Network privacy state (`NetEngineStatus.lanAccess`).
 *
 * Declares `local_network_denied` only when all three hold:
 * 1. At least one real non-tunnel LAN interface reported a send failure (`frontMdns.eligibleLinks`).
 * 2. The failure code is `EHOSTUNREACH` (macOS privacy rejection, not `ENETUNREACH` / no route).
 * 3. Mousse already has real off-LAN reachability (connected Mousse Plus, a registered own relay at a public IP, or a
 *    connected peer over a Mousse relay, public-IP relay, or public route). No third-party probe is sent.
 *
 * Checks are single-flight and rate-limited by `cooldownMs`. A changed set of blocked links arriving during flight or
 * cooldown is retained and re-evaluated automatically once the cooldown expires, so recovery of off-LAN reachability
 * cannot leave the monitor stuck at `ok`.
 */
export class LanAccessMonitor {
  private current: LanAccessState = { state: 'ok' }
  private seq = 0
  private inFlight = false
  private pending: readonly BlockedLanLink[] | undefined
  private cooldownTimer: TimerHandle | undefined
  private lastCheckAt: number | undefined
  private readonly platform: NodeJS.Platform
  private readonly offLanReachable: () => boolean | Promise<boolean>
  private readonly changed: () => void
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly schedule: (fn: () => void, ms: number) => TimerHandle
  private readonly cancel: (handle: TimerHandle) => void

  constructor(options: {
    platform?: NodeJS.Platform
    offLanReachable?: () => boolean | Promise<boolean>
    changed: () => void
    now?: () => number
    cooldownMs?: number
    schedule?: (fn: () => void, ms: number) => TimerHandle
    cancel?: (handle: TimerHandle) => void
  }) {
    this.platform = options.platform ?? process.platform
    this.offLanReachable = options.offLanReachable ?? (() => false)
    this.changed = options.changed
    this.now = options.now ?? (() => Date.now())
    this.cooldownMs = options.cooldownMs ?? LAN_ACCESS_COOLDOWN_MS
    this.schedule =
      options.schedule ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms)
        handle.unref?.()
        return handle
      })
    this.cancel = options.cancel ?? ((handle) => clearTimeout(handle))
  }

  state(): LanAccessState {
    return this.current
  }

  reset(): void {
    this.seq += 1
    this.pending = undefined
    this.clearCooldownTimer()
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
      this.pending = denied
      this.ensureCooldownTimer(this.cooldownMs - (now - this.lastCheckAt))
      return
    }
    this.clearCooldownTimer()
    this.runCheck(denied, now)
  }

  private clearCooldownTimer(): void {
    if (this.cooldownTimer !== undefined) {
      this.cancel(this.cooldownTimer)
      this.cooldownTimer = undefined
    }
  }

  private ensureCooldownTimer(delayMs: number): void {
    if (this.cooldownTimer !== undefined) return
    const wait = Math.max(0, delayMs)
    this.cooldownTimer = this.schedule(() => {
      this.cooldownTimer = undefined
      const next = this.pending
      if (!next || next.length === 0 || this.inFlight) return
      const now = this.now()
      if (this.lastCheckAt !== undefined && now - this.lastCheckAt < this.cooldownMs) {
        this.ensureCooldownTimer(this.cooldownMs - (now - this.lastCheckAt))
        return
      }
      this.pending = undefined
      this.runCheck(next, now)
    }, wait)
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
        if (next && next.length > 0 && checkSeq === this.seq) {
          const now = this.now()
          if (this.lastCheckAt === undefined || now - this.lastCheckAt >= this.cooldownMs) {
            this.pending = undefined
            this.runCheck(next, now)
          } else {
            this.ensureCooldownTimer(this.cooldownMs - (now - this.lastCheckAt))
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
