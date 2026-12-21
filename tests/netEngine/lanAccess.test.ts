/**
 * macOS Local Network privacy denial detection: only declare `local_network_denied` when
 * (1) a real non-tunnel LAN interface failed, (2) the error is EHOSTUNREACH, and (3) Mousse already has real off-LAN
 * reachability (no third-party probe, no SSH/VPN/LAN routes). Checks are single-flight and cooldown-limited.
 */
import { describe, expect, it, vi } from 'vitest'
import { isOffLanHost, LAN_ACCESS_COOLDOWN_MS, LanAccessMonitor } from '../../src/mms/netEngine/lanAccess'

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

describe('isOffLanHost', () => {
  it.each([
    ['public IPv4 endpoint', '93.184.216.34:8443', true],
    ['public relay URI', 'relay://93.184.216.34:8443', true],
    ['public hostname', 'relay.mousse.work:443', true],
    ['RFC1918 192.168/16', 'relay://192.168.0.9:8443', false],
    ['RFC1918 10/8', '10.0.0.5:8443', false],
    ['RFC1918 172.16/12', '172.16.1.2:8443', false],
    ['Tailnet CGNAT 100.64/10', '100.89.27.27:8443', false],
    ['loopback', '127.0.0.1:8443', false],
    ['localhost', 'localhost:8443', false],
    ['mDNS local suffix', 'studio.local:8443', false],
    ['tailscale suffix', 'mac.tailnet.ts.net:443', false],
    ['internal suffix', 'relay.internal:443', false],
    ['empty', '', false]
  ])('%s → %s', (_label, input, expected) => {
    expect(isOffLanHost(input)).toBe(expected)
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

  it('runs single-flight with a cooldown across rapid link flaps', async () => {
    let now = 5_000
    let resolveFirst!: (value: boolean) => void
    const probe = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValue(true)
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      offLanReachable: probe,
      now: () => now,
      cooldownMs: LAN_ACCESS_COOLDOWN_MS,
      changed: () => undefined
    })

    for (let i = 0; i < 10; i++) {
      monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    }
    await flush()
    expect(probe).toHaveBeenCalledTimes(1)

    resolveFirst(true)
    await flush()
    expect(monitor.state().state).toBe('blocked')

    // Within cooldown: no extra check.
    now += LAN_ACCESS_COOLDOWN_MS - 1
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    await flush()
    expect(probe).toHaveBeenCalledTimes(1)

    // After cooldown expires: next check runs.
    now += 1
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    await flush()
    expect(probe).toHaveBeenCalledTimes(2)
  })
})
