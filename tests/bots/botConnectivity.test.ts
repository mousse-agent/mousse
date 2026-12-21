/**
 * The bot service's one internet monitor (docs/bots.md, "No internet"): online while bot turns get data from a provider
 * over the internet, or once a check round succeeds; gone only when nothing from such a provider got through for a
 * minute and two rounds in a row failed. Which run errors ask it. One host's probe.
 *
 * Inputs: data from a provider (over the internet, on this computer, unknown), when it came (during a round, before the
 * question, more or less than a minute before), each round's outcome (a host answers, all time out, all refused), and
 * the state asked in (online, deciding, gone). The clock and the timer are passed in; no real time passes.
 */
import { createServer, type AddressInfo, type LookupFunction } from 'node:net'
import { describe, expect, it } from 'vitest'
import { couldBeOffline, createBotInternet, GENERIC_PROBE_HOSTS, INTERNET_POLL_MS, INTERNET_QUIET_MS, INTERNET_ROUND_GAP_MS, probeHost, type BotApiHost, type BotProbeOutcome } from '../../src/mms/bots/activation/connectivity'

const HOSTS: Record<string, BotApiHost> = { claude: 'api.anthropic.com', ollama: 'local', custom: undefined }

/** A monitor on a clock and timers the test moves; each probe waits for `round` to answer it. */
function monitor() {
  const clock = { now: 1_000_000 }
  const timers: Array<{ fn: () => void; at: number; cleared: boolean }> = []
  const asked: string[] = []
  const pending: Array<(outcome: BotProbeOutcome) => void> = []
  const internet = createBotInternet({
    apiHost: (instanceId) => HOSTS[instanceId],
    probe: (host) => {
      asked.push(host)
      return new Promise((resolve) => { pending.push(resolve) })
    },
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, at: clock.now + ms, cleared: false }
      timers.push(timer)
      return { clear: () => { timer.cleared = true } }
    }
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  return {
    internet,
    clock,
    asked,
    /** Moves the clock on by `ms`, starting each round that comes due on the way. */
    async wait(ms: number): Promise<void> {
      const until = clock.now + ms
      for (;;) {
        const next = timers.filter((timer) => !timer.cleared && timer.at <= until).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        next.cleared = true
        clock.now = next.at
        next.fn()
        await settle()
      }
      clock.now = until
    },
    /** Answers every probe of the round in flight with `outcome` (`ok` for one host only when `host` is given). */
    async round(outcome: BotProbeOutcome, host?: string): Promise<void> {
      expect(pending.length).toBeGreaterThan(0)
      const hosts = asked.slice(-pending.length)
      for (const [index, resolve] of pending.splice(0).entries()) resolve(host && hosts[index] !== host ? 'timeout' : outcome)
      await settle()
      await settle()
    }
  }
}

/** Where a promise stands now. */
async function state(promise: Promise<boolean>): Promise<boolean | 'pending'> {
  return Promise.race([promise, new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending')))])
}

describe('the internet monitor', () => {
  it('a busy computer: checks time out while another turn streams, and the internet counts as there', async () => {
    const m = monitor()
    const answer = m.internet.check('claude')
    await m.wait(0)
    m.clock.now += 3_000
    m.internet.heard('claude')
    await m.round('timeout')
    expect(await state(answer)).toBe(true)
    expect(m.internet.offline()).toBe(false)
  })

  it('a timeout counts as a failure only when nothing got through: two such rounds after a quiet minute are offline', async () => {
    const m = monitor()
    const answer = m.internet.check('claude')
    await m.wait(0)
    // The asking turn's provider is checked with the well-known hosts.
    expect(m.asked).toEqual(['api.anthropic.com', ...GENERIC_PROBE_HOSTS])
    await m.round('timeout')
    expect(await state(answer)).toBe('pending')
    await m.wait(INTERNET_ROUND_GAP_MS)
    await m.round('ENOTFOUND')
    expect(await state(answer)).toBe(false)
    expect(m.internet.offline()).toBe(true)
    // While gone it answers at once, with no new round.
    const asked = m.asked.length
    expect(await m.internet.check()).toBe(false)
    expect(m.asked).toHaveLength(asked)
  })

  it('a turn got data 30 seconds ago: failed rounds are not enough until a minute has passed since', async () => {
    const m = monitor()
    m.internet.heard('claude')
    m.clock.now += 30_000
    const answer = m.internet.check('claude')
    for (const at of [0, INTERNET_ROUND_GAP_MS, INTERNET_ROUND_GAP_MS]) {
      await m.wait(at)
      await m.round('ENETUNREACH')
      expect(await state(answer)).toBe('pending')
    }
    // Rounds at 30, 40 and 50 seconds; the one at 60 seconds is after a quiet minute.
    await m.wait(INTERNET_QUIET_MS - 50_000)
    await m.round('ENETUNREACH')
    expect(await state(answer)).toBe(false)
  })

  it.each(['ollama', 'custom'])('data from a provider that is not known to be over the internet (%s) never counts', async (instanceId) => {
    const m = monitor()
    const answer = m.internet.check()
    await m.wait(0)
    m.internet.heard(instanceId)
    await m.round('timeout')
    await m.wait(INTERNET_ROUND_GAP_MS)
    m.internet.heard(instanceId)
    await m.round('timeout')
    expect(await state(answer)).toBe(false)
    expect(m.internet.remote(instanceId)).toBe(instanceId !== 'ollama')
  })

  it('a waiting turn\'s provider is checked too: it answering is online while the well-known hosts are not reached', async () => {
    const m = monitor()
    m.internet.waiting('claude')
    const answer = m.internet.check()
    await m.wait(0)
    expect(m.asked).toEqual(['api.anthropic.com', ...GENERIC_PROBE_HOSTS])
    await m.round('ok', 'api.anthropic.com')
    expect(await state(answer)).toBe(true)
  })

  it('one host answering in a round is online', async () => {
    const m = monitor()
    const answer = m.internet.check()
    await m.wait(0)
    await m.round('timeout')
    await m.wait(INTERNET_ROUND_GAP_MS)
    await m.round('ok', 'cloudflare.com')
    expect(await state(answer)).toBe(true)
    expect(m.internet.offline()).toBe(false)
  })

  it.each([
    ['a round succeeds', async (m: ReturnType<typeof monitor>) => { await m.wait(2 * INTERNET_POLL_MS); await m.round('ok') }],
    ['a provider over the internet sends data', async (m: ReturnType<typeof monitor>) => { m.internet.heard('claude') }]
  ])('back once %s: everything waiting hears it once', async (_name, comeBack) => {
    const m = monitor()
    const answer = m.internet.check()
    await m.wait(0)
    await m.round('ENOTFOUND')
    await m.wait(INTERNET_ROUND_GAP_MS)
    await m.round('ENOTFOUND')
    expect(await answer).toBe(false)
    let backs = 0
    m.internet.onBack(() => { backs += 1 })
    // While gone it keeps checking on its own: a failed round changes nothing.
    await m.wait(INTERNET_POLL_MS)
    await m.round('ENOTFOUND')
    expect(backs).toBe(0)
    await comeBack(m)
    expect(backs).toBe(1)
    expect(m.internet.offline()).toBe(false)
    m.internet.heard('claude')
    expect(backs).toBe(1)
  })
})

describe('one host\'s probe', () => {
  /** A name that resolves to an IPv6 address with no route first (100::/64 discards), then to this computer. */
  const ipv6First: LookupFunction = (_hostname, _options, callback) => {
    (callback as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [
      { address: '100::1', family: 6 },
      { address: '127.0.0.1', family: 4 }
    ])
  }

  it('is online over IPv4 when the first address the name resolves to is IPv6 that does not route', async () => {
    const server = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      expect(await probeHost('api.example.test', 4_000, { port, lookup: ipv6First })).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('run errors that ask the monitor', () => {
  it('are the provider being unreachable or not answering in time, not its other errors', () => {
    for (const error of ['[provider_unavailable] The provider is temporarily unavailable. Please try again.', '[provider_timeout] The provider response timed out. Please try again.', 'getaddrinfo ENOTFOUND api.anthropic.com', 'API Error: Connection error.', 'connect ECONNREFUSED 1.2.3.4:443', 'fetch failed'])
      expect(couldBeOffline(error)).toBe(true)
    for (const error of ['[provider_auth_invalid] Sign in again.', '[provider_rate_limited] Slow down.', 'provider_usage_limit', '', undefined])
      expect(couldBeOffline(error)).toBe(false)
  })
})
