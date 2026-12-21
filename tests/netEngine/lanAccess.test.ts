/**
 * macOS Local Network privacy denial detection: only declare `local_network_denied` when
 * (1) a real non-tunnel LAN interface failed, (2) the error is EHOSTUNREACH, and (3) non-LAN
 * reachability succeeds, so an offline machine never false-alarms.
 */
import { describe, expect, it, vi } from 'vitest'
import { LanAccessMonitor } from '../../src/mms/netEngine/lanAccess'

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('LanAccessMonitor', () => {
  it('declares local_network_denied only on darwin when EHOSTUNREACH occurs and non-LAN works', async () => {
    const changed = vi.fn()
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      nonLanReachable: async () => true,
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

  it('never false-alarms when offline (non-LAN unreachable)', async () => {
    const changed = vi.fn()
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      nonLanReachable: async () => false,
      changed
    })
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })
    expect(changed).not.toHaveBeenCalled()
  })

  it('ignores non-EHOSTUNREACH errors and non-darwin platforms', async () => {
    const probe = vi.fn(async () => true)
    const mac = new LanAccessMonitor({ platform: 'darwin', nonLanReachable: probe, changed: () => undefined })
    mac.update([{ link: 'en1', code: 'ENETUNREACH' }])
    await flush()
    expect(mac.state()).toEqual({ state: 'ok' })
    expect(probe).not.toHaveBeenCalled()

    const linux = new LanAccessMonitor({ platform: 'linux', nonLanReachable: probe, changed: () => undefined })
    linux.update([{ link: 'eth0', code: 'EHOSTUNREACH' }])
    await flush()
    expect(linux.state()).toEqual({ state: 'ok' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('drops a stale non-LAN probe reply after the block clears', async () => {
    let resolveProbe!: (value: boolean) => void
    const monitor = new LanAccessMonitor({
      platform: 'darwin',
      nonLanReachable: () => new Promise<boolean>((resolve) => { resolveProbe = resolve }),
      changed: () => undefined
    })
    monitor.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
    monitor.reset()
    resolveProbe(true)
    await flush()
    expect(monitor.state()).toEqual({ state: 'ok' })
  })
})
