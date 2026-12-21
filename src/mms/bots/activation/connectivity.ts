import { connect, type LookupFunction, type Socket } from 'node:net'

/** How one host's probe ended: `ok`, `timeout`, or the connection's error code (`ENOTFOUND`, `ECONNREFUSED`, `error`). */
export type BotProbeOutcome = string

/** One host's probe in a round. */
export interface BotProbe {
  host: string
  outcome: BotProbeOutcome
}

/** Hosts that are up whenever the internet is. */
export const GENERIC_PROBE_HOSTS: readonly string[] = ['www.google.com', 'cloudflare.com']

/** How long one host's lookup and connection may take. */
const PROBE_TIMEOUT_MS = 4_000

/** A provider's API host, `'local'` for one that runs on this computer (never probed), or undefined when not known. */
export type BotApiHost = string | 'local' | undefined

/** The API host of a provider entry from its driver and, for Pi, its provider id. */
export function botApiHost(driver: string | undefined, provider?: string): BotApiHost {
  if (driver === 'claude') return 'api.anthropic.com'
  if (driver === 'codex') return 'chatgpt.com'
  // Antigravity's agent (`agy`) calls Google's Cloud Code API, its built-in endpoint when none is set; Mousse sets none.
  if (driver === 'antigravity') return 'cloudcode-pa.googleapis.com'
  if (driver !== 'pi' || !provider) return undefined
  const id = provider.toLowerCase()
  if (/^(?:ollama|lmstudio|lm-studio|llamacpp|llama-cpp|local|vllm)/.test(id)) return 'local'
  const known: Record<string, string> = {
    anthropic: 'api.anthropic.com',
    openai: 'api.openai.com',
    'openai-codex': 'chatgpt.com',
    openrouter: 'openrouter.ai',
    google: 'generativelanguage.googleapis.com',
    gemini: 'generativelanguage.googleapis.com',
    xai: 'api.x.ai',
    mistral: 'api.mistral.ai',
    groq: 'api.groq.com',
    deepseek: 'api.deepseek.com',
    cerebras: 'api.cerebras.ai'
  }
  return known[id]
}

/**
 * One host: its name resolves and a TCP connection to port 443 opens, within the timeout. Every
 * address the name resolves to is tried, IPv6 and IPv4 interleaved (Happy Eyeballs), so a
 * computer whose IPv6 has no route still counts as online over IPv4.
 */
export async function probeHost(host: string, timeoutMs = PROBE_TIMEOUT_MS, options: { port?: number; lookup?: LookupFunction } = {}): Promise<boolean> {
  return (await probeHostOutcome(host, timeoutMs, options)) === 'ok'
}

/** `probeHost`, saying how it ended (`BotProbeOutcome`). */
export function probeHostOutcome(host: string, timeoutMs = PROBE_TIMEOUT_MS, options: { port?: number; lookup?: LookupFunction } = {}): Promise<BotProbeOutcome> {
  return new Promise<BotProbeOutcome>((resolve) => {
    let socket: Socket | undefined
    let settled = false
    const done = (outcome: BotProbeOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket?.removeAllListeners()
      socket?.on('error', () => {})
      socket?.destroy()
      resolve(outcome)
    }
    const timer = setTimeout(() => done('timeout'), timeoutMs)
    try {
      socket = connect({ host, port: options.port ?? 443, autoSelectFamily: true, ...(options.lookup ? { lookup: options.lookup } : {}) })
      socket.once('connect', () => done('ok'))
      socket.once('error', (error: NodeJS.ErrnoException) => done(errorCode(error)))
    } catch (error) {
      done(errorCode(error))
    }
  })
}

/** A short code for a failed connection: its errno code (`ENOTFOUND`), else `error`. */
function errorCode(error: unknown): BotProbeOutcome {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error'
}

/**
 * Nothing from a provider over the internet got through for this long: one condition for the internet to count as gone
 * (docs/bots.md, "No internet").
 */
export const INTERNET_QUIET_MS = 60_000
/** Failed check rounds in a row, the other condition. */
export const INTERNET_FAILED_ROUNDS = 2
/** The wait between check rounds while the monitor decides. */
export const INTERNET_ROUND_GAP_MS = 10_000
/** While the internet is gone: the wait before the next round, doubling up to the maximum. */
export const INTERNET_POLL_MS = 15_000
export const INTERNET_POLL_MAX_MS = 60_000
/** How long an instance's API host is kept before it is looked up again. */
const HOST_KEPT_MS = 60_000
/** Provider hosts a round checks besides the well-known ones: the ones last seen. */
const PROVIDER_HOSTS_CHECKED = 3

/**
 * The one internet monitor of the bot service (docs/bots.md, "No internet"). It decides for every bot turn, chat and
 * work alike; no turn checks the internet itself. Online while any bot turn gets data from a provider over the internet,
 * or once a check round succeeds. Gone only when nothing from such a provider got through for a minute and two check
 * rounds in a row failed: a busy computer, whose checks time out while its turns stream, never counts as offline.
 * Data from a provider on this computer or its network (`'local'` hosts) never counts.
 */
export interface BotInternet {
  /** Whether `instanceId`'s provider is reached over the internet (not one on this computer or its network). */
  remote(instanceId: string | undefined): boolean
  /** A bot turn on `instanceId` got data from its provider (model text, thinking or a tool call). Cheap: called per event. */
  heard(instanceId: string | undefined): void
  /** A bot turn on `instanceId` waits for the internet: its provider's host is checked in the rounds from now on. */
  waiting(instanceId: string | undefined): void
  /** Whether the monitor found the internet gone and has not seen it back since. */
  offline(): boolean
  /**
   * Something suggests the internet may be gone (a run could not reach its provider, a turn made no progress): true once
   * new data from a remote provider arrives or a round succeeds, false once it counts as gone (at once while it does).
   * Callers share one decision. Rounds include `instanceId`'s provider host.
   */
  check(instanceId?: string): Promise<boolean>
  /** Calls `listener` each time the internet is back after the monitor found it gone. Returns the unsubscribe. */
  onBack(listener: () => void): () => void
  /** Stops its rounds; a decision still pending never resolves. */
  close(): void
}

/**
 * The daemon's monitor. `apiHost` names an instance's provider host; `probe` checks one host (`probeHostOutcome`;
 * injectable, as are the monotonic clock and the timer, for tests).
 */
export function createBotInternet(options: {
  apiHost(instanceId: string): BotApiHost
  probe?: (host: string) => Promise<BotProbeOutcome>
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => { clear(): void }
}): BotInternet {
  const probe = options.probe ?? ((host: string) => probeHostOutcome(host))
  const now = options.now ?? (() => performance.now())
  const setTimer = options.setTimer ?? unrefTimer
  const hosts = new Map<string, { host: BotApiHost; at: number }>()
  const providerHosts: string[] = []
  const listeners = new Set<() => void>()
  let lastRemote = Number.NEGATIVE_INFINITY
  let gone = false
  let failed = 0
  let polls = 0
  let deciding: { promise: Promise<boolean>; resolve(online: boolean): void } | undefined
  let timer: { clear(): void } | undefined
  // Rounds of an earlier decision are ignored once something decided it.
  let generation = 0
  let closed = false

  const hostOf = (instanceId: string | undefined): BotApiHost => {
    if (!instanceId) return undefined
    const kept = hosts.get(instanceId)
    if (kept && now() - kept.at < HOST_KEPT_MS) return kept.host
    let host: BotApiHost
    try {
      host = options.apiHost(instanceId)
    } catch {
      host = undefined
    }
    hosts.set(instanceId, { host, at: now() })
    return host
  }
  const remember = (host: BotApiHost): void => {
    if (!host || host === 'local' || providerHosts.at(-1) === host) return
    const at = providerHosts.indexOf(host)
    if (at >= 0) providerHosts.splice(at, 1)
    providerHosts.push(host)
    if (providerHosts.length > PROVIDER_HOSTS_CHECKED) providerHosts.shift()
  }
  const schedule = (ms: number): void => {
    timer?.clear()
    const round = generation
    timer = setTimer(() => {
      timer = undefined
      void checkRound(round)
    }, ms)
  }
  const online = (): void => {
    generation += 1
    timer?.clear()
    timer = undefined
    failed = 0
    polls = 0
    const wasGone = gone
    gone = false
    const asked = deciding
    deciding = undefined
    asked?.resolve(true)
    if (!wasGone) return
    console.info('bots: the internet is back')
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        console.warn('a bot could not carry on after the internet came back', { error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  const checkRound = async (round: number): Promise<void> => {
    if (closed || round !== generation) return
    const probes: BotProbe[] = []
    const ok = await anyAnswers([...new Set([...providerHosts, ...GENERIC_PROBE_HOSTS])], probe, probes)
    // Data that got through meanwhile decided it already (`heard`): this round's timeouts never count.
    if (closed || round !== generation) return
    if (ok) return online()
    failed += 1
    if (gone) {
      polls += 1
      return schedule(Math.min(INTERNET_POLL_MAX_MS, INTERNET_POLL_MS * 2 ** polls))
    }
    if (failed < INTERNET_FAILED_ROUNDS || now() - lastRemote < INTERNET_QUIET_MS) return schedule(INTERNET_ROUND_GAP_MS)
    gone = true
    console.warn('bots wait for the internet: nothing came from a provider for a minute and two checks failed', { probes })
    const asked = deciding
    deciding = undefined
    asked?.resolve(false)
    schedule(INTERNET_POLL_MS)
  }

  return {
    remote: (instanceId) => hostOf(instanceId) !== 'local',
    heard: (instanceId) => {
      if (closed) return
      const host = hostOf(instanceId)
      // Only a known host over the internet proves it: an unknown provider may be on this computer.
      if (!host || host === 'local') return
      lastRemote = now()
      remember(host)
      // Got through while the monitor decides or finds it gone: online now, whatever the rounds in flight say.
      if (gone || deciding) online()
    },
    offline: () => gone,
    waiting: (instanceId) => {
      if (!closed) remember(hostOf(instanceId))
    },
    check: (instanceId) => {
      if (closed) return Promise.resolve(true)
      remember(hostOf(instanceId))
      if (gone) return Promise.resolve(false)
      if (!deciding) {
        let resolve!: (online: boolean) => void
        const promise = new Promise<boolean>((done) => { resolve = done })
        deciding = { promise, resolve }
        failed = 0
        schedule(0)
      }
      return deciding.promise
    },
    onBack: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close: () => {
      closed = true
      timer?.clear()
      timer = undefined
      listeners.clear()
    }
  }
}

/** True as soon as one host answers; false when every one failed. Each host's outcome is added to `probes`. */
function anyAnswers(names: readonly string[], probe: (host: string) => Promise<BotProbeOutcome>, probes: BotProbe[]): Promise<boolean> {
  return new Promise((resolve) => {
    let left = names.length
    if (!left) return resolve(false)
    for (const host of names) {
      void probe(host).catch(() => 'error').then((outcome) => {
        probes.push({ host, outcome })
        if (outcome === 'ok') resolve(true)
        else if (--left === 0) resolve(false)
      })
    }
  })
}

function unrefTimer(fn: () => void, ms: number): { clear(): void } {
  const handle = setTimeout(fn, ms)
  handle.unref?.()
  return { clear: () => clearTimeout(handle) }
}

/**
 * Whether a run's error could mean the internet is gone: its provider could not be reached or did not answer in time,
 * as the orchestrator records it (`[provider_unavailable] …`, `[provider_timeout] …`) or as a runtime reports it. It
 * never decides it: such a run asks the monitor (`BotInternet.check`), and with the internet there the failure is the
 * provider's own.
 */
export function couldBeOffline(error: unknown): boolean {
  if (typeof error !== 'string' || !error) return false
  return /^\[provider_(?:unavailable|timeout)\]|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ENETDOWN)\b|connection error|fetch failed|network error|socket hang up|unable to connect|getaddrinfo/i.test(error)
}
