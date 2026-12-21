import { promises as dns } from 'node:dns'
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

/** The addresses a name resolves to on this computer. */
export type HostLookup = (host: string) => Promise<string[]>

const LOOKUP_TIMEOUT_MS = 2_000

/**
 * A resolver whose answers count only within `timeoutMs`. A lookup cannot be cancelled, so one name has at most one
 * lookup running, and it holds only the checks still waiting for it: a check that times out leaves it, and once the
 * lookup is older than `timeoutMs` every check of that name answers "no addresses" at once, waiting on nothing. One
 * still unsettled after `retryAfterMs` is given up and the name looked up again, at most that often. `resolve` is the
 * system resolver; tests pass their own.
 */
export function createSystemLookup(opts: {
  resolve?: (host: string) => Promise<string[]>
  timeoutMs?: number
  retryAfterMs?: number
  now?: () => number
} = {}): HostLookup & { running(): number; waiting(): number } {
  const resolve = opts.resolve ?? (async (host: string) =>
    (await dns.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address))
  const timeoutMs = opts.timeoutMs ?? LOOKUP_TIMEOUT_MS
  const retryAfterMs = opts.retryAfterMs ?? 30 * timeoutMs
  const now = opts.now ?? (() => Date.now())
  const running = new Map<string, { startedAt: number; waiters: Set<(addresses: string[]) => void> }>()
  const start = (host: string) => {
    const entry = { startedAt: now(), waiters: new Set<(addresses: string[]) => void>() }
    running.set(host, entry)
    void Promise.resolve()
      .then(() => resolve(host))
      .catch(() => [] as string[])
      .then((addresses) => {
        if (running.get(host) === entry) running.delete(host)
        for (const settle of [...entry.waiters]) settle(addresses)
      })
    return entry
  }
  const lookup = (host: string): Promise<string[]> => {
    let entry = running.get(host)
    if (!entry || now() - entry.startedAt >= retryAfterMs) entry = start(host)
    else if (now() - entry.startedAt >= timeoutMs) return Promise.resolve([])
    const current = entry
    return new Promise<string[]>((settle) => {
      const done = (addresses: string[]): void => {
        clearTimeout(timer)
        current.waiters.delete(done)
        settle(addresses)
      }
      current.waiters.add(done)
      const timer = setTimeout(() => done([]), Math.max(0, current.startedAt + timeoutMs - now()))
      timer.unref?.()
    })
  }
  return Object.assign(lookup, {
    running: () => running.size,
    waiting: () => [...running.values()].reduce((sum, entry) => sum + entry.waiters.size, 0)
  })
}

/** The system resolver (the one the helper's connection used), bounded as `createSystemLookup` says. */
export const systemLookup: HostLookup = createSystemLookup()

/** Whether `host` (a bare name) resolves only to public addresses. Nothing, a mix, or an error is no. */
async function resolvesOnlyPublic(host: string, lookup: HostLookup): Promise<boolean> {
  let addresses: string[]
  try {
    addresses = await lookup(host)
  } catch {
    return false
  }
  return addresses.length > 0 && addresses.every((address) => isIP(address) !== 0 && classifyIp(address) === 'public')
}

/**
 * Whether a connection that succeeded to `hostOrEndpoint` reached a public address, whatever named it: a literal
 * public IP, or a name every address of which, as this computer resolves it, is public. The name alone is never
 * evidence: one that resolves to a LAN, tailnet or reserved address (split-horizon DNS, `relay.home.arpa.`), to a mix,
 * or to nothing, does not count.
 */
export async function reachedPublicAddress(hostOrEndpoint: string | undefined, lookup: HostLookup): Promise<boolean> {
  return anyReachedPublicAddress(hostOrEndpoint ? [hostOrEndpoint] : [], lookup)
}

/**
 * Whether any of `endpoints` reached a public address (`reachedPublicAddress`). IP literals decide first, without a
 * lookup; names are resolved together, and the first that resolves only to public addresses decides.
 */
export async function anyReachedPublicAddress(endpoints: Iterable<string>, lookup: HostLookup): Promise<boolean> {
  const hosts = new Set<string>()
  for (const endpoint of endpoints) {
    const host = bareHost(endpoint)
    if (host) hosts.add(host)
  }
  const names: string[] = []
  for (const host of hosts) {
    if (!isIP(host)) names.push(host)
    else if (classifyIp(host) === 'public') return true
  }
  if (names.length === 0) return false
  return new Promise<boolean>((resolve) => {
    let left = names.length
    for (const name of names) {
      void resolvesOnlyPublic(name, lookup).then((reached) => {
        if (reached) resolve(true)
        else if (--left === 0) resolve(false)
      })
    }
  })
}

type TimerHandle = ReturnType<typeof setTimeout>

/**
 * Owns the daemon's structured macOS Local Network privacy state (`NetEngineStatus.lanAccess`).
 *
 * Declares `local_network_denied` only when all three hold:
 * 1. At least one real non-tunnel LAN interface reported a send failure (`frontMdns.eligibleLinks`).
 * 2. The failure code is `EHOSTUNREACH` (macOS privacy rejection, not `ENETUNREACH` / no route).
 * 3. Mousse already has real off-LAN reachability: a connection that succeeded to a public address, whatever named it
 *    (`reachedPublicAddress`), connected Mousse Plus, or a Mousse relay. No third-party probe is sent.
 *
 * The state is always derived from the latest inputs. Checks are single-flight and rate-limited by `cooldownMs`; the
 * latest report or recheck arriving during a check or the cooldown always runs once it may, and a check whose inputs
 * were replaced meanwhile (a reset, a replacement front) is dropped. New evidence, gained or lost, checks the same
 * blocked links again (`recheck`): the front reports a set of links only when it changes, so the last one is kept until
 * the links recover or the front closes.
 */
export class LanAccessMonitor {
  private current: LanAccessState = { state: 'ok' }
  /** Generation of the inputs: every reset and every check takes a new one, and only the latest check's answer counts. */
  private seq = 0
  /** The generation of the check in flight, if any. */
  private running: number | undefined
  /** The latest blocked links waiting for a check; a newer report or recheck replaces it. */
  private pending: readonly BlockedLanLink[] | undefined
  /** The links last reported blocked, kept while they stay blocked: the front does not report the same set again. */
  private lastDenied: readonly BlockedLanLink[] | undefined
  private cooldownTimer: TimerHandle | undefined
  private lastCheckAt: number | undefined
  /** The evidence the latest check started from (`evidence`). */
  private checkedEvidence: string | undefined
  private readonly platform: NodeJS.Platform
  private readonly offLanReachable: () => boolean | Promise<boolean>
  private readonly evidence: () => string
  private readonly changed: () => void
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly schedule: (fn: () => void, ms: number) => TimerHandle
  private readonly cancel: (handle: TimerHandle) => void

  constructor(options: {
    platform?: NodeJS.Platform
    offLanReachable?: () => boolean | Promise<boolean>
    /**
     * What `offLanReachable` reads, as a key that changes whenever it does (Plus, registered relays, live routes). A
     * check's answer counts only while the evidence is still the one it started from.
     */
    evidence?: () => string
    changed: () => void
    now?: () => number
    cooldownMs?: number
    schedule?: (fn: () => void, ms: number) => TimerHandle
    cancel?: (handle: TimerHandle) => void
  }) {
    this.platform = options.platform ?? process.platform
    this.offLanReachable = options.offLanReachable ?? (() => false)
    this.evidence = options.evidence ?? (() => '')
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

  /** The front closed or was replaced: nothing it reported stands, and a check still running is dropped. */
  reset(): void {
    this.seq += 1
    this.running = undefined
    this.pending = undefined
    this.lastDenied = undefined
    this.checkedEvidence = undefined
    this.clearCooldownTimer()
    this.lastCheckAt = undefined
    this.set({ state: 'ok' })
  }

  /** The front's blocked links (it reports a set when it changes). */
  update(blockedLinks: readonly BlockedLanLink[]): void {
    const denied = blockedLinks.filter((entry) => entry.code === 'EHOSTUNREACH')
    if (this.platform !== 'darwin' || denied.length === 0) {
      this.reset()
      return
    }
    this.lastDenied = denied
    this.request(denied)
  }

  /**
   * Off-LAN evidence may have changed (Mousse Plus connected or went away, a relay registered, a connection came up or
   * dropped): links still blocked are checked again, shown or not, with the same single flight and cooldown as a report.
   * Evidence the latest check already started from needs no new check.
   */
  recheck(): void {
    if (!this.lastDenied?.length) return
    if (this.running === undefined && !this.pending && this.evidence() === this.checkedEvidence) return
    this.request(this.lastDenied)
  }

  private request(denied: readonly BlockedLanLink[]): void {
    this.pending = denied
    this.pump()
  }

  /** Runs the latest pending check once nothing is in flight and the cooldown has passed. */
  private pump(): void {
    if (this.running !== undefined || !this.pending) return
    const now = this.now()
    if (this.lastCheckAt !== undefined && now - this.lastCheckAt < this.cooldownMs) {
      this.ensureCooldownTimer(this.cooldownMs - (now - this.lastCheckAt))
      return
    }
    this.clearCooldownTimer()
    const denied = this.pending
    this.pending = undefined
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
    this.cooldownTimer = this.schedule(() => {
      this.cooldownTimer = undefined
      this.pump()
    }, Math.max(0, delayMs))
  }

  private runCheck(denied: readonly BlockedLanLink[], startedAt: number): void {
    const interfaces = [...new Set(denied.map((entry) => entry.link))].sort()
    const run = ++this.seq
    this.running = run
    this.lastCheckAt = startedAt
    const evidence = this.evidence()
    this.checkedEvidence = evidence
    let outcome: Promise<boolean>
    try {
      outcome = Promise.resolve(this.offLanReachable())
    } catch {
      outcome = Promise.resolve(false)
    }
    void outcome
      .catch(() => false)
      .then((reachable) => {
        if (this.running === run) this.running = undefined
        // A reset or a newer check since: this answer is about inputs that no longer stand.
        if (run === this.seq) {
          if (this.evidence() === evidence) {
            this.set(reachable
              ? { state: 'blocked', reason: 'local_network_denied', interfaces, errno: 'EHOSTUNREACH' }
              : { state: 'ok' })
          } else if (this.lastDenied?.length) {
            // The evidence changed while this check ran (Plus came back during a lookup): its answer is dropped, and the
            // links are checked again from the evidence as it is now.
            this.pending ??= this.lastDenied
          }
        }
        this.pump()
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
