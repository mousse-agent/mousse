/**
 * macOS Local Network privacy denial detection: only declare `local_network_denied` when
 * (1) a real non-tunnel LAN interface failed, (2) the error is EHOSTUNREACH, and (3) Mousse already reached a public
 * address (no third-party probe; a name counts only by the addresses it resolves to). Checks are single-flight and
 * cooldown-limited; a changed link set, or new evidence for the same one, is re-evaluated after the cooldown.
 */
import { describe, expect, it, vi } from 'vitest'
import { anyReachedPublicAddress, createSystemLookup, LAN_ACCESS_COOLDOWN_MS, LanAccessMonitor, reachedPublicAddress } from '../../src/mms/netEngine/lanAccess'

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve()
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
  it('holds one lookup per name and no waiting check, and answers at once once it is overdue', async () => {
    let now = 0
    const resolve = vi.fn(() => new Promise<string[]>(() => undefined))
    const lookup = createSystemLookup({ resolve, timeoutMs: 5, retryAfterMs: 1_000, now: () => now })
    const first = lookup('stuck.example')
    expect(lookup.waiting()).toBe(1)
    expect(await first).toEqual([])
    expect(lookup.waiting()).toBe(0)

    // Overdue: every later check answers at once, and none waits on the lookup or starts another.
    now = 10
    const checks = Array.from({ length: 50 }, () => lookup('stuck.example'))
    expect(lookup.waiting()).toBe(0)
    const later = await Promise.all(checks)
    expect(later.every((answer) => answer.length === 0)).toBe(true)
    expect(later).toHaveLength(50)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(lookup.running()).toBe(1)
    expect(lookup.waiting()).toBe(0)

    // Long overdue: the name is looked up again, still one lookup held for it.
    now = 1_000
    void lookup('stuck.example')
    await flush()
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(lookup.running()).toBe(1)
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

  it('runs single-flight and re-evaluates a changed blocked link set once cooldown expires', async () => {
    let now = 5_000
    let scheduled: (() => void) | undefined
    let resolveFirst!: (value: boolean) => void
    let reachable = false
    const probe = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve }))
      .mockImplementation(() => reachable)
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: probe,
      now: () => now,
      cooldownMs: LAN_ACCESS_COOLDOWN_MS,
      schedule: (fn) => {
        scheduled = fn
        return 1 as unknown as ReturnType<typeof setTimeout>
      },
      cancel: () => {
        scheduled = undefined
      },
      changed: () => undefined
    })

    for (let i = 0; i < 10; i++) {
      monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    }
    await flush()
    expect(probe).toHaveBeenCalledTimes(1)

    resolveFirst(false)
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })

    // Reachability returns and a changed set of blocked links arrives during cooldown.
    reachable = true
    now += LAN_ACCESS_COOLDOWN_MS - 500
    monitor.update([
      { link: 'en1', code: 'EHOSTUNREACH' },
      { link: 'en2', code: 'EHOSTUNREACH' }
    ])
    await flush()
    // Still inside cooldown: not checked yet, but deferred instead of discarded.
    expect(probe).toHaveBeenCalledTimes(1)
    expect(scheduled).toBeDefined()

    // Once cooldown expires, the deferred update runs and detects the block without requiring another report.
    now += 500
    scheduled?.()
    await flush()
    expect(probe).toHaveBeenCalledTimes(2)
    expect(monitor.state()).toEqual({
      state: 'blocked',
      reason: 'local_network_denied',
      interfaces: ['en1', 'en2'],
      errno: 'EHOSTUNREACH'
    })
  })

  it('checks the same blocked links again when evidence arrives later (the front reports them only once)', async () => {
    let now = 5_000
    let scheduled: (() => void) | undefined
    let reachable = false
    const probe = vi.fn(() => reachable)
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: probe,
      evidence: () => String(reachable),
      now: () => now,
      schedule: (fn) => {
        scheduled = fn
        return 1 as unknown as ReturnType<typeof setTimeout>
      },
      cancel: () => {
        scheduled = undefined
      },
      changed: () => undefined
    })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })

    // Mousse Plus connects a moment later; the links stay blocked, so the front says nothing more.
    reachable = true
    now += 1_000
    monitor.recheck()
    now += LAN_ACCESS_COOLDOWN_MS
    scheduled?.()
    await flush()
    expect(monitor.state()).toEqual({
      state: 'blocked',
      reason: 'local_network_denied',
      interfaces: ['en0'],
      errno: 'EHOSTUNREACH'
    })

    // Links that recovered leave nothing to check again.
    monitor.update([])
    reachable = true
    monitor.recheck()
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })
  })

  it('a shown denial clears when the evidence goes away (internet lost), with the same links still blocked', async () => {
    let now = 5_000
    let scheduled: (() => void) | undefined
    let reachable = true
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: () => reachable,
      evidence: () => String(reachable),
      now: () => now,
      schedule: (fn) => {
        scheduled = fn
        return 1 as unknown as ReturnType<typeof setTimeout>
      },
      cancel: () => {
        scheduled = undefined
      },
      changed: () => undefined
    })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state().state).toBe('blocked')

    reachable = false
    monitor.recheck()
    now += LAN_ACCESS_COOLDOWN_MS
    scheduled?.()
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })
  })

  it("a replacement front reporting during the old front's check is checked on its own, and the old answer is dropped", async () => {
    const answers: Array<(reachable: boolean) => void> = []
    const probe = vi.fn(() => new Promise<boolean>((resolve) => { answers.push(resolve) }))
    const monitor = new LanAccessMonitor({ platform: 'darwin', offLanReachable: probe, changed: () => undefined })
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

  it('a check that started in an outage does not publish its answer once the evidence came back meanwhile', async () => {
    let now = 5_000
    let scheduled: (() => void) | undefined
    let plus = true
    const answers: Array<(reachable: boolean) => void> = []
    const published: string[] = []
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      // The check reads Plus at once; with Plus away it waits on DNS for the relay name.
      offLanReachable: () => (plus ? true : new Promise<boolean>((resolve) => { answers.push(resolve) })),
      evidence: () => (plus ? 'plus' : 'relay.example.net'),
      now: () => now,
      schedule: (fn) => {
        scheduled = fn
        return 1 as unknown as ReturnType<typeof setTimeout>
      },
      cancel: () => {
        scheduled = undefined
      },
      changed: () => published.push(monitor.state().state)
    })
    monitor.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(published).toEqual(['blocked'])

    // Plus goes away; the check that follows waits on DNS.
    plus = false
    monitor.recheck()
    now += LAN_ACCESS_COOLDOWN_MS
    scheduled?.()
    expect(answers).toHaveLength(1)

    // Plus comes back while that lookup runs, then the lookup fails.
    plus = true
    monitor.recheck()
    answers[0](false)
    await flush()
    expect(published).toEqual(['blocked'])

    // The links are checked again from the evidence as it is now.
    now += LAN_ACCESS_COOLDOWN_MS
    scheduled?.()
    await flush()
    expect(published).toEqual(['blocked'])
    expect(monitor.state().state).toBe('blocked')
  })
})
