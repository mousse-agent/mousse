// @vitest-environment jsdom
/**
 * Windows follow each computer's one status as the service pushes it (`netEngine:computerStatus`), with no read of
 * the device list and no timer: a thread's computer badge strikes through when the PC goes offline and clears when it
 * is back, the Run on menu's computers follow, and an older status never replaces a newer one.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadComputerBadge } from '../../src/renderer/components/ComputerBadge'
import { connectedRemoteDevices } from '../../src/renderer/components/sideCard/deviceMenu'
import { NO_COMPUTERS, refreshComputers, useComputersStore } from '../../src/renderer/lib/computers'
import type { Device } from '../../src/renderer/lib/netDevices'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ComputerStatus, ComputerStatusChange } from '../../src/shared/netEngine/computerStatus'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PC = 'nod_pc'
const status = (kind: 'online' | 'offline' | 'connecting', revision: number): ComputerStatus => ({
  kind,
  since: revision,
  lastSeenAt: revision,
  links: { out: kind === 'online' ? 'ready' : 'down', in: kind !== 'offline' },
  facts: { calls: true, accepted: true },
  revision
})
const row = (computerStatus: ComputerStatus): Device => ({
  node: PC as Device['node'],
  name: 'PC',
  caps: ['read', 'chat', 'write', 'settings'],
  keyEpoch: 1,
  expiresAt: 0,
  kind: 'computer',
  self: false,
  revoked: false,
  state: computerStatus.kind === 'online' ? 'open' : 'closed',
  computerStatus
})

describe('a window follows the pushed status of each computer', () => {
  let push: (change: ComputerStatusChange) => void = () => undefined
  let listed: Device
  const reads: string[] = []
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    reads.length = 0
    listed = row(status('online', 10))
    useComputersStore.setState(NO_COMPUTERS)
    useAppStore.setState({ profileId: 'p1', profileReady: true } as never)
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: {
        request: async (method: string) => {
          reads.push(method)
          if (method === 'net.status') return { enabled: false, features: {} }
          if (method === 'netEngine.status') return { on: true, devices: [] }
          if (method === 'bridge.nodes') return { nodes: [listed] }
          throw new Error('unexpected ' + method)
        }
      },
      netEngine: {
        onChanged: () => () => undefined,
        onComputerStatus: (handler: (change: ComputerStatusChange) => void) => {
          push = handler
          return () => undefined
        }
      }
    }
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
  })

  const badge = () => container.querySelector('[data-state]')?.getAttribute('data-state')
  const listReads = () => reads.filter((method) => method === 'bridge.nodes').length

  it('strikes the thread’s computer through when it goes offline and clears it when it is back, reading nothing', async () => {
    await act(async () => {
      root.render(createElement(ThreadComputerBadge, { thread: { node: PC } }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(badge()).toBe('online')
    const readsAfterOpening = listReads()

    act(() => push({ profileId: 'p1', node: PC, status: status('offline', 20) }))
    expect(badge()).toBe('offline')
    expect(connectedRemoteDevices(useComputersStore.getState().devices)).toEqual([])
    // Storage and the network task picker read the same computers with the same status.
    expect(connectedRemoteDevices(useComputersStore.getState().reachable)).toEqual([])

    // An older status, arriving late by another path, and another profile's, change nothing.
    act(() => push({ profileId: 'p1', node: PC, status: status('online', 15) }))
    act(() => push({ profileId: 'p2', node: PC, status: status('online', 30) }))
    expect(badge()).toBe('offline')

    act(() => push({ profileId: 'p1', node: PC, status: status('online', 40) }))
    expect(badge()).toBe('online')
    expect(connectedRemoteDevices(useComputersStore.getState().devices).map((device) => device.node)).toEqual([PC])
    expect(connectedRemoteDevices(useComputersStore.getState().reachable).map((device) => device.node)).toEqual([PC])

    // No timer reads the list again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(listReads()).toBe(readsAfterOpening)
  })

  it('keeps a pushed status over an older one a later read of the list carries', async () => {
    await act(async () => {
      root.render(createElement(ThreadComputerBadge, { thread: { node: PC } }))
      await vi.advanceTimersByTimeAsync(0)
    })
    act(() => push({ profileId: 'p1', node: PC, status: status('offline', 20) }))
    await act(async () => {
      await refreshComputers()
    })
    expect(badge()).toBe('offline')
    // A read with a newer status takes it.
    listed = row(status('online', 50))
    await act(async () => {
      await refreshComputers()
    })
    expect(badge()).toBe('online')
  })

  it('reads a computer whose pairing went away as offline', async () => {
    await act(async () => {
      root.render(createElement(ThreadComputerBadge, { thread: { node: PC } }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(badge()).toBe('online')
    act(() => push({ profileId: 'p1', node: PC }))
    expect(badge()).toBe('offline')
  })
})
