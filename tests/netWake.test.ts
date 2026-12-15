/**
 * Resume, unlock and a network change in a row ask the service for one wake check (`netEngine.wake`).
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const power = new EventEmitter()
vi.mock('electron', () => ({ powerMonitor: power }))

describe('attachNetWake', () => {
  afterEach(() => vi.useRealTimers())

  it('sends one check for resume, unlock and a network change together', async () => {
    vi.useFakeTimers()
    const { attachNetWake, NET_WAKE_SETTLE_MS } = await import('../src/main/netWake')
    const sent: string[] = []
    let addresses = 'wlan0|192.168.0.9'
    const stop = attachNetWake(() => async (method) => void sent.push(method), { pollMs: 200, signature: () => addresses })
    power.emit('resume')
    power.emit('unlock-screen')
    addresses = 'wlan0|10.0.0.4'
    await vi.advanceTimersByTimeAsync(250)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(NET_WAKE_SETTLE_MS)
    expect(sent).toEqual(['netEngine.wake'])
    // A network change on its own checks too.
    addresses = 'eth0|10.0.0.5'
    await vi.advanceTimersByTimeAsync(200 + NET_WAKE_SETTLE_MS)
    expect(sent).toEqual(['netEngine.wake', 'netEngine.wake'])
    stop()
    power.emit('resume')
    await vi.advanceTimersByTimeAsync(NET_WAKE_SETTLE_MS * 2)
    expect(sent).toHaveLength(2)
  })
})
