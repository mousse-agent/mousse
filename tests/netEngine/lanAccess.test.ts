/**
 * macOS Local Network privacy denial detection: only declare `local_network_denied` when
 * (1) a real non-tunnel LAN interface failed, (2) the error is EHOSTUNREACH, and (3) Mousse already reached a public
 * address (no third-party probe; a name counts only by the addresses it resolves to). One check runs at a time with
 * one queued after it, starts are 10 s apart, only the latest check's answer is published, and blocked links are
 * checked again every minute.
 */
import { describe, expect, it, vi } from 'vitest'
import { anyReachedPublicAddress, createSystemLookup, LAN_ACCESS_COOLDOWN_MS, LAN_ACCESS_REFRESH_MS, LanAccessMonitor, reachedPublicAddress } from '../../src/mms/netEngine/lanAccess'

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

/** Time for a monitor: `advance` moves the clock and runs the timers that fall due, in order. */
function fakeClock(start = 5_000) {
  let now = start
  let next = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    schedule: (fn: () => void, ms: number) => {
      const id = next++
      timers.set(id, { at: now + ms, fn })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    cancel: (handle: ReturnType<typeof setTimeout>) => { timers.delete(handle as unknown as number) },
    advance: async (ms: number) => {
      const until = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort(([, a], [, b]) => a.at - b.at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].fn()
        await flush()
      }
      now = until
      await flush()
    }
  }
}

describe('whether a connection that succeeded reached a public address', () => {
  // As this computer's resolver answers: a public name, split-horizon and local names, and a name with both kinds.
  const resolver: Record<string, string[]> = {
    'relay.example.net': ['93.184.216.34'],
    'relay6.example.net': ['2606:2800:220:1:248:1893:25c8:1946'],
    'relay.home.arpa': ['192.168.0.50'],
    'relay.split.example': ['10.0.0.8'],
    'relay.mixed.example': ['93.184.216.34', '192.168.0.50'],
    'studio.local': ['192.168.0.9'],
    'mac.tailnet.ts.net': ['100.89.27.27']
  }
  const lookup = async (host: string): Promise<string[]> => {
    const found = resolver[host]
    if (!found) throw new Error(`ENOTFOUND ${host}`)
    return found
  }
  it.each([
    ['public IPv4 endpoint', '93.184.216.34:8443', true],
    ['public relay URI', 'relay://93.184.216.34:8443', true],
    ['public IPv6 relay URI', 'relay://[2606:2800:220:1:248:1893:25c8:1946]:443', true],
    ['self-hosted relay name that resolves to a public IP', 'relay://relay.example.net:8443', true],
    ['the same name as a bare endpoint, with a trailing dot', 'relay.example.net.:8443', true],
    ['a name that resolves to a public IPv6 address', 'relay6.example.net:443', true],
    ['local DNS name that resolves to a LAN address', 'relay://relay.home.arpa.:8443', false],
    ['split-horizon name that resolves to 10/8', 'relay.split.example:8443', false],
    ['a name that resolves to public and LAN addresses', 'relay.mixed.example:8443', false],
    ['a name that does not resolve', 'relay.mousse.work:443', false],
    ['mDNS local name', 'studio.local:8443', false],
    ['tailnet name', 'mac.tailnet.ts.net:443', false],
    ['RFC1918 192.168/16', 'relay://192.168.0.9:8443', false],
    ['RFC1918 10/8', '10.0.0.5:8443', false],
    ['RFC1918 172.16/12', '172.16.1.2:8443', false],
    ['Tailnet CGNAT 100.64/10', '100.89.27.27:8443', false],
    ['loopback', '127.0.0.1:8443', false],
    ['empty', '', false]
  ])('%s → %s', async (_label, input, expected) => {
    expect(await reachedPublicAddress(input, lookup)).toBe(expected)
  })
})

describe('several connections at once', () => {
  // A name whose lookup never answers, as a slow or stuck resolver.
  const stuck = (looked: string[]) => (host: string): Promise<string[]> => {
    looked.push(host)
    return host === 'relay.example.net' ? Promise.resolve(['93.184.216.34']) : new Promise<string[]>(() => undefined)
  }
  const settled = <T>(promise: Promise<T>) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(resolve, 1_000, 'still waiting'))])

  it('a public IP decides at once, before any name is looked up', async () => {
    const looked: string[] = []
    const endpoints = ['relay://slow-one.example:443', 'relay://slow-two.example:443', 'relay://93.184.216.34:8443']
    expect(await settled(anyReachedPublicAddress(endpoints, stuck(looked)))).toBe(true)
    expect(looked).toEqual([])
  })

  it('names are looked up together: a slow one does not hold back one that answers', async () => {
    const looked: string[] = []
    const endpoints = ['relay://slow-one.example:443', 'relay://relay.example.net:8443']
    expect(await settled(anyReachedPublicAddress(endpoints, stuck(looked)))).toBe(true)
    expect(looked.sort()).toEqual(['relay.example.net', 'slow-one.example'])
  })

  it('no evidence once every name has answered', async () => {
    const lookup = async (host: string) => (host === 'relay.home.arpa' ? ['192.168.0.50'] : [])
    expect(await anyReachedPublicAddress(['relay://relay.home.arpa:8443', 'relay://none.example:443', '10.0.0.5:8443'], lookup)).toBe(false)
  })
})

describe('the system lookup, with a resolver that never answers', () => {
  it('never has more than one lookup out per name, and answers at once once it is overdue', async () => {
    let now = 0
    const resolve = vi.fn(() => new Promise<string[]>(() => undefined))
    const lookup = createSystemLookup({ resolve, timeoutMs: 5, now: () => now })
    const first = lookup('stuck.example')
    expect(lookup.waiting()).toBe(1)
    expect(await first).toEqual([])
    expect(lookup.waiting()).toBe(0)

    // However long it stays out, checks of that name answer at once, start nothing and wait on nothing.
    for (const at of [10, 60_000, 3_600_000]) {
      now = at
      const checks = Array.from({ length: 20 }, () => lookup('stuck.example'))
      expect(lookup.waiting()).toBe(0)
      expect((await Promise.all(checks)).every((answer) => answer.length === 0)).toBe(true)
    }
    await flush()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(lookup.running()).toBe(1)
  })

  it('holds lookups for a bounded number of names', async () => {
    const resolve = vi.fn(() => new Promise<string[]>(() => undefined))
    const lookup = createSystemLookup({ resolve, timeoutMs: 1, maxNames: 64 })
    await Promise.all(Array.from({ length: 200 }, (_, i) => lookup(`name-${i}.example`)))
    await flush()
    expect(lookup.running()).toBe(64)
    expect(resolve).toHaveBeenCalledTimes(64)
  })
})

describe('the lookup limit never keeps one name out', () => {
  it('64 private relay names, then one public one: the public one is looked up on the next check', async () => {
    let now = 0
    const lookup = createSystemLookup({
      resolve: async (host) => (host === 'public.example.net' ? ['93.184.216.34'] : ['192.168.1.20']),
      maxNames: 64,
      now: () => now
    })
    const endpoints = [...Array.from({ length: 64 }, (_, i) => `relay://private-${i}.home.arpa:8443`), 'relay://public.example.net:8443']
    // The first check fills the limit with the private names listed first.
    expect(await anyReachedPublicAddress(endpoints, lookup)).toBe(false)
    now += 10_000
    expect(await anyReachedPublicAddress(endpoints, lookup)).toBe(true)
  })
})

describe('LanAccessMonitor', () => {
  it('declares local_network_denied only on darwin when EHOSTUNREACH occurs and off-LAN works', async () => {
    const changed = vi.fn()
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: () => true,
      changed
    })
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state()).toEqual({
      state: 'blocked',
      reason: 'local_network_denied',
      interfaces: ['en1'],
      errno: 'EHOSTUNREACH'
    })
    expect(changed).toHaveBeenCalledTimes(1)

    monitor.update([])
    expect(monitor.state()).toEqual({ state: 'ok' })
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('never false-alarms when offline (no off-LAN reachability)', async () => {
    const changed = vi.fn()
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: () => false,
      changed
    })
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })
    expect(changed).not.toHaveBeenCalled()
  })

  it('ignores non-EHOSTUNREACH errors and non-darwin platforms', async () => {
    const probe = vi.fn(() => true)
    const mac = new LanAccessMonitor({ platform: 'darwin', offLanReachable: probe, changed: () => undefined })
    mac.update([{ link: 'en1', code: 'ENETUNREACH' }])
    await flush()
    expect(mac.state()).toEqual({ state: 'ok' })
    expect(probe).not.toHaveBeenCalled()

    const linux = new LanAccessMonitor({ platform: 'linux', offLanReachable: probe, changed: () => undefined })
    linux.update([{ link: 'eth0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(linux.state()).toEqual({ state: 'ok' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('drops a stale probe reply after reset and clears cooldown so a replacement helper checks fresh', async () => {
    let now = 1_000
    let resolveProbe!: (value: boolean) => void
    const probe = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveProbe = resolve }))
      .mockResolvedValueOnce(false)
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: probe,
      now: () => now,
      changed: () => undefined
    })
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    monitor.reset()
    resolveProbe(true)
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })

    // Cooldown was cleared by reset(), so a new helper failure checks immediately.
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    await flush()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('runs one check at a time with one queued after it, and starts checks at least 10 s apart', async () => {
    const clock = fakeClock()
    const answers: Array<(reachable: boolean) => void> = []
    const probe = vi.fn(() => new Promise<boolean>((resolve) => { answers.push(resolve) }))
    const monitor = new LanAccessMonitor({ platform: 'darwin', offLanReachable: probe, changed: () => undefined, ...clock })
    for (let i = 0; i < 10; i++) monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    monitor.recheck()
    expect(probe).toHaveBeenCalledTimes(1)

    // A changed set arrives while the first check runs, which takes longer than the spacing: nothing starts beside it.
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }, { link: 'en2', code: 'EHOSTUNREACH' }])
    await clock.advance(LAN_ACCESS_COOLDOWN_MS * 2)
    expect(probe).toHaveBeenCalledTimes(1)

    // The first answers; the one queued (the changed set) starts then, and its answer is published.
    answers[0](false)
    await flush()
    expect(probe).toHaveBeenCalledTimes(2)
    answers[1](true)
    await flush()
    expect(monitor.state()).toEqual({ state: 'blocked', reason: 'local_network_denied', interfaces: ['en1', 'en2'], errno: 'EHOSTUNREACH' })

    // The next start waits until 10 s after the last one.
    monitor.recheck()
    monitor.recheck()
    await clock.advance(LAN_ACCESS_COOLDOWN_MS - 1)
    expect(probe).toHaveBeenCalledTimes(2)
    await clock.advance(1)
    expect(probe).toHaveBeenCalledTimes(3)
    answers[2](true)
    // Two rechecks queued one check, not two.
    await clock.advance(LAN_ACCESS_COOLDOWN_MS)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it('checks the same blocked links again when evidence arrives later (the front reports them only once)', async () => {
    const clock = fakeClock()
    let reachable = false
    const monitor = new LanAccessMonitor({ platform: 'darwin', offLanReachable: () => reachable, changed: () => undefined, ...clock })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })

    // Mousse Plus connects a moment later; the links stay blocked, so the front says nothing more.
    reachable = true
    await clock.advance(1_000)
    monitor.recheck()
    await clock.advance(LAN_ACCESS_COOLDOWN_MS)
    expect(monitor.state().state).toBe('blocked')

    // Links that recovered leave nothing to check again.
    monitor.update([])
    monitor.recheck()
    await clock.advance(LAN_ACCESS_REFRESH_MS * 2)
    expect(monitor.state()).toEqual({ state: 'ok' })
  })

  it('a shown denial clears when the evidence goes away (internet lost), with the same links still blocked', async () => {
    const clock = fakeClock()
    let reachable = true
    const monitor = new LanAccessMonitor({ platform: 'darwin', offLanReachable: () => reachable, changed: () => undefined, ...clock })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state().state).toBe('blocked')

    reachable = false
    monitor.recheck()
    await clock.advance(LAN_ACCESS_COOLDOWN_MS)
    expect(monitor.state()).toEqual({ state: 'ok' })
  })

  it('sees DNS recover for the same relay name with no event at all', async () => {
    const clock = fakeClock()
    let answers: string[] = []
    const lookup = async () => answers
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      // The same registered relay throughout; only what its name resolves to changes.
      offLanReachable: () => anyReachedPublicAddress(['relay.example.net:8443'], lookup),
      changed: () => undefined,
      ...clock
    })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state().state).toBe('ok')

    answers = ['93.184.216.34']
    await clock.advance(LAN_ACCESS_REFRESH_MS)
    expect(monitor.state().state).toBe('blocked')
  })

  it('an unrelated relay coming and going beside a stable public one never hides its answer', async () => {
    const clock = fakeClock()
    const published: string[] = []
    let other = 0
    // Each lookup takes a second, so the other relay comes and goes while checks run.
    const lookup = (host: string) => new Promise<string[]>((resolve) => {
      clock.schedule(() => resolve(host === 'stable.example.net' ? ['93.184.216.34'] : ['192.168.0.50']), 1_000)
    })
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: () => anyReachedPublicAddress(
        ['stable.example.net:8443', `relay-${other}.home.arpa:8443`], lookup),
      changed: () => published.push(monitor.state().state),
      ...clock
    })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    for (let i = 0; i < 80; i++) {
      // Another relay, under a new name each time.
      other += 1
      monitor.recheck()
      await clock.advance(500)
    }
    expect(published).toEqual(['blocked'])
    expect(monitor.state().state).toBe('blocked')
  })

  it("a replacement front reporting during the old front's check is checked on its own, and the old answer is dropped", async () => {
    const answers: Array<(reachable: boolean) => void> = []
    const probe = vi.fn(() => new Promise<boolean>((resolve) => { answers.push(resolve) }))
    const monitor = new LanAccessMonitor({ platform: 'darwin', offLanReachable: probe, changed: () => undefined, ...fakeClock() })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    expect(probe).toHaveBeenCalledTimes(1)

    // The helper is replaced while the old check still waits on DNS; the new front reports at once.
    monitor.reset()
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    expect(probe).toHaveBeenCalledTimes(2)
    answers[1](true)
    await flush()
    expect(monitor.state()).toMatchObject({ state: 'blocked', interfaces: ['en1'] })

    // The old check answers last, about a front that is gone: nothing changes.
    answers[0](false)
    await flush()
    expect(monitor.state()).toMatchObject({ state: 'blocked', interfaces: ['en1'] })
  })
})
