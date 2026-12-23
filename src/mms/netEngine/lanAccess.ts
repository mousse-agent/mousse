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

/**
 * The addresses a name resolves to on this computer. `order`, when given, says which names to ask first when a check
 * has several: a lookup with a limit on what it runs at once puts first the names it has not answered yet.
 */
export type HostLookup = ((host: string) => Promise<string[]>) & { order?: (names: readonly string[]) => string[] }

const LOOKUP_TIMEOUT_MS = 2_000

/**
 * A resolver whose answers count only within `timeoutMs`. A lookup cannot be cancelled, so there is never more than one
 * outstanding lookup per name: a check of a name whose lookup is still outstanding past `timeoutMs` answers "no
 * addresses" at once, starts nothing and waits on nothing, until that lookup settles. At most `maxNames` names have a
 * lookup outstanding; a check of another name answers "no addresses" until one settles. So that the limit never keeps
 * one name out for good, a check asks first for the names that have not been answered yet (`order`), then for those
 * answered longest ago. A lookup holds only the checks still waiting for it. `resolve` is the system resolver; tests
 * pass their own.
 */
export function createSystemLookup(opts: {
  resolve?: (host: string) => Promise<string[]>
  timeoutMs?: number
  maxNames?: number
  now?: () => number
} = {}): HostLookup & { order: (names: readonly string[]) => string[]; running(): number; waiting(): number } {
  const resolve = opts.resolve ?? (async (host: string) =>
    (await dns.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address))
  const timeoutMs = opts.timeoutMs ?? LOOKUP_TIMEOUT_MS
  const maxNames = opts.maxNames ?? 64
  const now = opts.now ?? (() => Date.now())
  const outstanding = new Map<string, { startedAt: number; waiters: Set<(addresses: string[]) => void> }>()
  /** When each name was last answered, oldest first; bounded like the names themselves. */
  const answered = new Map<string, number>()
  const start = (host: string) => {
    const entry = { startedAt: now(), waiters: new Set<(addresses: string[]) => void>() }
    outstanding.set(host, entry)
    void Promise.resolve()
      .then(() => resolve(host))
      .catch(() => [] as string[])
      .then((addresses) => {
        outstanding.delete(host)
        answered.delete(host)
        answered.set(host, now())
        if (answered.size > 4 * maxNames) answered.delete(answered.keys().next().value as string)
        for (const settle of [...entry.waiters]) settle(addresses)
      })
    return entry
  }
  const lookup = (host: string): Promise<string[]> => {
    let entry = outstanding.get(host)
    if (entry) {
      if (now() - entry.startedAt >= timeoutMs) return Promise.resolve([])
    } else {
      if (outstanding.size >= maxNames) return Promise.resolve([])
      entry = start(host)
    }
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
  const order = (names: readonly string[]): string[] =>
    [...names].sort((a, b) => (answered.get(a) ?? -1) - (answered.get(b) ?? -1))
  return Object.assign(lookup, {
    order,
    running: () => outstanding.size,
    waiting: () => [...outstanding.values()].reduce((sum, entry) => sum + entry.waiters.size, 0)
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
  const ordered = lookup.order ? lookup.order(names) : names
  return new Promise<boolean>((resolve) => {
    let left = ordered.length
    for (const name of ordered) {
      void resolvesOnlyPublic(name, lookup).then((reached) => {
        if (reached) resolve(true)
        else if (--left === 0) resolve(false)
      })
    }
  })
}

type TimerHandle = ReturnType<typeof setTimeout>

/** While links stay blocked, how often they are checked again with no event at all (a name's DNS recovering). */
export const LAN_ACCESS_REFRESH_MS = 60_000

/**
 * Owns the daemon's structured macOS Local Network privacy state (`NetEngineStatus.lanAccess`).
 *
 * Declares `local_network_denied` only when all three hold:
 * 1. At least one real non-tunnel LAN interface reported a send failure (`frontMdns.eligibleLinks`).
 * 2. The failure code is `EHOSTUNREACH` (macOS privacy rejection, not `ENETUNREACH` / no route).
 * 3. Mousse already has real off-LAN reachability: a connection that succeeded to a public address, whatever named it
 *    (`reachedPublicAddress`), connected Mousse Plus, or a Mousse relay. No third-party probe is sent.
 *
 * One rule decides when a check runs and whether its answer counts:
 * - at most one check runs, with at most one queued after it (a report, a recheck or the refresh queues one);
 * - checks start at least `cooldownMs` apart;
 * - an answer is published only if no newer check has started, and the front was not reset, since it began;
 * - while links stay blocked (the state is `blocked`, or not yet known to be), they are checked again every
 *   `refreshMs`, so evidence that changes without an event (DNS recovering for the same name) is seen.
 * The front reports a set of blocked links only when it changes, so the last set is kept until the links recover or
 * the front closes.
 */
export class LanAccessMonitor {
  private current: LanAccessState = { state: 'ok' }
  /** Every check start and every reset takes the next number; only the latest check's answer is published. */
  private seq = 0
  /** The number of the check in flight, if any. */
  private running: number | undefined
  /** A check is queued after the running one (or after the cooldown). */
  private queued = false
  /** The links last reported blocked, kept while they stay blocked. */
  private lastDenied: readonly BlockedLanLink[] | undefined
  private lastStartAt: number | undefined
  private cooldownTimer: TimerHandle | undefined
  private refreshTimer: TimerHandle | undefined
  private readonly platform: NodeJS.Platform
  private readonly offLanReachable: () => boolean | Promise<boolean>
  private readonly changed: () => void
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly refreshMs: number
  private readonly schedule: (fn: () => void, ms: number) => TimerHandle
  private readonly cancel: (handle: TimerHandle) => void

  constructor(options: {
    platform?: NodeJS.Platform
    offLanReachable?: () => boolean | Promise<boolean>
    changed: () => void
    now?: () => number
    cooldownMs?: number
    refreshMs?: number
    schedule?: (fn: () => void, ms: number) => TimerHandle
    cancel?: (handle: TimerHandle) => void
  }) {
    this.platform = options.platform ?? process.platform
    this.offLanReachable = options.offLanReachable ?? (() => false)
    this.changed = options.changed
    this.now = options.now ?? (() => Date.now())
    this.cooldownMs = options.cooldownMs ?? LAN_ACCESS_COOLDOWN_MS
    this.refreshMs = options.refreshMs ?? LAN_ACCESS_REFRESH_MS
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

  /** The front closed or was replaced: nothing it reported stands, and a check still running is not published. */
  reset(): void {
    this.seq += 1
    this.running = undefined
    this.queued = false
    this.lastDenied = undefined
    this.lastStartAt = undefined
    this.cooldownTimer = this.clearTimer(this.cooldownTimer)
    this.refreshTimer = this.clearTimer(this.refreshTimer)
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
    this.request()
  }

  /** Off-LAN evidence may have changed (an engine status change): blocked links are checked again. */
  recheck(): void {
    this.request()
  }

  private request(): void {
    if (!this.lastDenied?.length) return
    this.queued = true
    this.pump()
  }

  /** Starts the queued check once none runs and the cooldown since the last start has passed. */
  private pump(): void {
    if (this.running !== undefined || !this.queued || !this.lastDenied?.length) return
    const now = this.now()
    const wait = this.lastStartAt === undefined ? 0 : this.cooldownMs - (now - this.lastStartAt)
    if (wait > 0) {
      this.cooldownTimer ??= this.schedule(() => {
        this.cooldownTimer = undefined
        this.pump()
      }, wait)
      return
    }
    this.cooldownTimer = this.clearTimer(this.cooldownTimer)
    this.queued = false
    this.runCheck(this.lastDenied, now)
  }

  private runCheck(denied: readonly BlockedLanLink[], startedAt: number): void {
    const interfaces = [...new Set(denied.map((entry) => entry.link))].sort()
    const run = ++this.seq
    this.running = run
    this.lastStartAt = startedAt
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
        if (run !== this.seq) return
        this.set(reachable
          ? { state: 'blocked', reason: 'local_network_denied', interfaces, errno: 'EHOSTUNREACH' }
          : { state: 'ok' })
        this.refreshTimer = this.clearTimer(this.refreshTimer)
        if (this.lastDenied?.length) {
          this.refreshTimer = this.schedule(() => {
            this.refreshTimer = undefined
            this.request()
          }, this.refreshMs)
        }
        this.pump()
      })
  }

  private clearTimer(handle: TimerHandle | undefined): undefined {
    if (handle !== undefined) this.cancel(handle)
    return undefined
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
