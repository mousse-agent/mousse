// @vitest-environment jsdom
/**
 * The update button when another computer is behind and can be updated from here: it shows "1 computer behind" (or
 * "N computers behind") even when this computer is up to date, opens the list of computers when that is all it has, adds
 * the count to this computer's own update, and once hidden stays hidden until a newer release or another computer falls
 * behind. Only online computers count, a phone never does, and neither does one that can't be updated from here (its
 * app takes no update requests and the service's plan has no other way): it shows its reason in the list, but the
 * button and its dot stay off for it.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../../src/shared/updates'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { DownloadsIndicator } = await import('../../src/renderer/components/downloads/DownloadsIndicator')
const { applyUpdateState, downloadsActions, receiveComputers, resetDownloadsStore, subscribeToDownloads, summarizeDownloads, useDownloadsStore } =
  await import('../../src/renderer/stores/downloadsStore')
const { useUpdateStore } = await import('../../src/renderer/stores/updateStore')
const { useComputersStore, useComputers, NO_COMPUTERS, COMPUTERS_FIRST_READ_MS } = await import('../../src/renderer/lib/computers')
const { ROLLOUT_FIRST_READ_MS, resetRolloutStore } = await import('../../src/renderer/lib/updateRollout')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
type Device = import('../../src/renderer/lib/netDevices').Device

const appState = (patch: Partial<UpdateState> = {}): UpdateState => ({
  phase: 'up-to-date', currentVersion: '0.9.2', channel: 'stable', releaseNotes: [], omittedReleaseCount: 0, ...patch
})
/** Its app takes update requests from here. */
const takes = { channel: 'stable' as const, self: true, requests: true as const }
const computer = (node: string, name: string, extra: Partial<Device> = {}): Device => ({
  node: node as Device['node'],
  name,
  caps: [],
  keyEpoch: 1,
  expiresAt: 0,
  kind: 'computer',
  self: false,
  revoked: false,
  state: 'open',
  ...extra
})
const setComputers = (devices: Device[]) => {
  useComputersStore.setState({ loaded: true, routed: true, byNode: {}, devices })
  receiveComputers()
}
const computersRow = () => useDownloadsStore.getState().entries.find((entry) => entry.kind === 'computers')

let root: Root
let host: HTMLElement
beforeEach(() => {
  window.localStorage.clear()
  resetDownloadsStore()
  resetRolloutStore()
  useUpdateStore.setState(appState(), true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  useComputersStore.setState(NO_COMPUTERS)
})

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name
  )

describe('the update button and the computers behind this one', () => {
  it('counts only the online computers that are behind, never a phone', () => {
    setComputers([
      computer('a', 'This Mac', { self: true, version: '0.9.2' }),
      computer('b', 'Laptop', { version: '0.9.0', olderThanThis: true, update: takes }),
      computer('c', 'Desk PC', { version: '0.9.1', olderThanThis: true, state: 'closed', update: takes }),
      computer('d', 'Mini', { version: '0.9.3', newerThanThis: true, update: takes }),
      computer('e', 'Phone', { kind: 'phone', olderThanThis: true, update: takes }),
      // Behind, but its app takes no update requests: updated on itself.
      computer('h', 'Service', { version: '0.9.0', olderThanThis: true, update: { channel: 'stable', self: false, reason: 'No desktop app' } }),
      // Paired without saying its version: never behind.
      computer('f', 'Old box')
    ])
    expect(computersRow()).toMatchObject({ label: '1 computer behind', computers: [{ node: 'b', name: 'Laptop', version: '0.9.0' }] })
    setComputers([computer('b', 'Laptop', { olderThanThis: true, update: takes }), computer('g', 'Server', { olderThanThis: true, update: takes })])
    expect(computersRow()?.label).toBe('2 computers behind')
    // A computer that gains a way to update (a headless service that now installs its own updates) counts from then on.
    setComputers([computer('h', 'Service', { version: '0.9.0', olderThanThis: true, update: { channel: 'stable', self: false } })])
    expect(computersRow()).toBeUndefined()
    setComputers([computer('h', 'Service', { version: '0.9.0', olderThanThis: true, update: takes })])
    expect(computersRow()?.label).toBe('1 computer behind')
    setComputers([computer('d', 'Mini', { newerThanThis: true })])
    expect(computersRow()).toBeUndefined()
  })

  it('counts a computer between this version and the one offered here: behind the version this computer updates to', () => {
    useUpdateStore.setState(appState({ phase: 'available', availableVersion: '0.9.4' }), true)
    setComputers([
      computer('m', 'Mini', { version: '0.9.3', newerThanThis: true, update: takes }),
      computer('n', 'Studio', { version: '0.9.4' }),
      // Another channel keeps its own updates.
      computer('o', 'Nightly box', { version: '0.9.3-nightly.20261120.1', otherChannel: true })
    ])
    expect(computersRow()).toMatchObject({ label: '1 computer behind', computers: [{ node: 'm', name: 'Mini', version: '0.9.3' }] })
  })

  it('stays off, with no dot, while every computer behind can only be updated on itself and this one is up to date', async () => {
    setComputers([computer('b', 'Laptop', { version: '0.9.0', olderThanThis: true })])
    expect(summarizeDownloads(useDownloadsStore.getState().entries).status).toBe('idle')
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'rail' })))
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('.downloads-dot')).toBeNull()
  })

  it('shows while this computer is up to date and opens the list of computers, the ones it can’t update with their reason', async () => {
    setComputers([
      computer('b', 'Laptop', { version: '0.9.0', olderThanThis: true }),
      computer('g', 'Server', { version: '0.9.1', olderThanThis: true, update: takes })
    ])
    expect(summarizeDownloads(useDownloadsStore.getState().entries)).toMatchObject({ status: 'available', label: '1 computer behind' })
    const opened: string[] = []
    const listen = (event: Event) => opened.push(String((event as CustomEvent).detail))
    window.addEventListener('mousse:settings-section', listen)
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'rail' })))
    expect(host.querySelector('.downloads-dot')).not.toBeNull()
    await act(async () => button('1 computer behind')!.click())
    window.removeEventListener('mousse:settings-section', listen)
    expect(opened).toEqual([])
    // Up to date under one line with the version, by name only; each other version under its own, with any reason.
    const groups = [...document.querySelectorAll('.downloads-popover [aria-label="Computers"] > li')]
      .map((group) => [group.firstElementChild?.textContent, ...[...group.querySelectorAll('li')].map((row) => row.textContent)])
    expect(groups).toEqual([['v0.9.2Up to date', 'This computer'], ['v0.9.1', 'Server'], ['v0.9.0', 'LaptopToo old to update from here']])
  })

  it('counts a computer the service updates over SSH, from its plan read without opening the list', async () => {
    useAppStore.setState({ profileReady: true })
    const plan = [{ node: 's', name: 'Server', via: 'ssh', phase: 'ready', from: '0.9.0' }]
    const request = vi.fn(async (method: string, params?: { version?: string }) =>
      method === 'updates.rollout.get' && params?.version === '0.9.2' ? { rollout: null, plan } : undefined)
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request } }
    try {
      setComputers([computer('s', 'Server', { version: '0.9.0', olderThanThis: true })])
      await act(async () => {})
      receiveComputers()
      expect(request).toHaveBeenCalledTimes(1)
      expect(computersRow()).toMatchObject({ label: '1 computer behind', computers: [{ node: 's' }] })
      // Read once: the same computers ask nothing more.
      setComputers([computer('s', 'Server', { version: '0.9.0', olderThanThis: true })])
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      useAppStore.setState({ profileReady: false })
      delete (window as unknown as { mousse?: unknown }).mousse
    }
  })

  it('adds the count to this computer’s own update, keeping its flow', () => {
    useUpdateStore.setState(appState({ phase: 'downloaded', availableVersion: '0.9.3' }), true)
    useDownloadsStore.setState({ entries: applyUpdateState([], useUpdateStore.getState()) })
    setComputers([computer('b', 'Laptop', { olderThanThis: true, update: takes })])
    expect(summarizeDownloads(useDownloadsStore.getState().entries)).toMatchObject({
      status: 'ready',
      label: 'Restart to update · 1 computer behind'
    })
  })

  it('once dismissed, stays hidden until another computer falls behind or a newer release comes out', async () => {
    useUpdateStore.setState(appState({ phase: 'available', availableVersion: '0.9.3' }), true)
    useDownloadsStore.setState({ entries: applyUpdateState([], useUpdateStore.getState()) })
    setComputers([computer('b', 'Laptop', { olderThanThis: true, update: takes })])
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'nav' })))
    // The list of computers has its own Hide in its top-right corner: it closes the list and focus returns to the button.
    await act(async () => button('Update available · 1 computer behind')!.click())
    expect(document.querySelector('.downloads-popover')?.textContent).toContain('Laptop')
    await act(async () => button('Hide until a newer version')!.click())
    expect(computersRow()).toBeUndefined()
    expect(document.querySelector('.downloads-popover')).toBeNull()
    expect(document.activeElement).toBe(button('Update available'))

    // The same computer, read again: still hidden, in a later window too.
    setComputers([computer('b', 'Laptop', { olderThanThis: true, update: takes })])
    expect(computersRow()).toBeUndefined()
    // Another computer falls behind.
    setComputers([computer('b', 'Laptop', { olderThanThis: true, update: takes }), computer('g', 'Server', { olderThanThis: true, update: takes })])
    expect(computersRow()?.label).toBe('2 computers behind')
    downloadsActions.dismiss('computers')
    expect(computersRow()).toBeUndefined()
    // A newer release.
    useUpdateStore.setState(appState({ phase: 'available', availableVersion: '0.9.4' }), true)
    receiveComputers()
    expect(computersRow()?.label).toBe('2 computers behind')
  })

  it('a view showing other computers (a warm start’s rows) reads nothing before the profile is bound', async () => {
    useAppStore.setState({ profileReady: false })
    const request = vi.fn(async (method: string) => (method === 'net.status' ? { enabled: false } : undefined))
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request } }
    function View() {
      useComputers(true)
      return null
    }
    try {
      act(() => root.render(createElement(View)))
      await act(async () => {})
      expect(request).not.toHaveBeenCalled()
      await act(async () => { useAppStore.setState({ profileReady: true }) })
      expect(request).toHaveBeenCalledWith('net.status', {})
    } finally {
      act(() => root.render(createElement('div')))
      useAppStore.setState({ profileReady: false })
    }
  })

  it('finds the computers already connected when the window opened, after it is idle once the profile is bound, and only the profile’s own', async () => {
    vi.useFakeTimers()
    try {
      // The window opens before its profile is bound.
      useAppStore.setState({ profileId: 'default', profileReady: false })
      // The work profile has a computer behind; the home profile has none.
      const nodes = () => useAppStore.getState().profileId === 'work' ? [computer('b', 'Laptop', { olderThanThis: true, update: takes })] : []
      const request = vi.fn(async (method: string) =>
        method === 'netEngine.status' ? { on: true } : method === 'bridge.nodes' ? { nodes: nodes() } : { enabled: false }
      )
      let netChanged = () => {}
      let rolloutChanged = (_change: { profileId?: string }) => {}
      ;(window as unknown as { mousse: unknown }).mousse = {
        platformRequest: { request },
        net: { onUpdated: (listener: () => void) => { netChanged = listener; return () => {} } },
        updates: {
          onState: () => () => {},
          getState: async () => useUpdateStore.getState(),
          onRolloutChanged: (listener: typeof rolloutChanged) => { rolloutChanged = listener; return () => {} }
        }
      }
      const reads = (method: string) => request.mock.calls.filter(([called]) => called === method).length
      subscribeToDownloads()
      // Changes announced before the binding read nothing either.
      netChanged()
      rolloutChanged({})
      await vi.advanceTimersByTimeAsync(Math.max(COMPUTERS_FIRST_READ_MS, ROLLOUT_FIRST_READ_MS))
      // Nothing is read before the binding, however long it takes.
      expect(request).not.toHaveBeenCalled()
      useAppStore.setState({ profileId: 'work', profileReady: true })
      await vi.advanceTimersByTimeAsync(0)
      // Nor as the bound window opens; once idle, each is read once.
      expect(request).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(Math.max(COMPUTERS_FIRST_READ_MS, ROLLOUT_FIRST_READ_MS))
      expect([reads('net.status'), reads('updates.rollout.get')]).toEqual([1, 1])
      expect(computersRow()?.label).toBe('1 computer behind')
      // Another profile: its own list, never the last one's.
      useAppStore.setState({ profileId: 'home' })
      expect(computersRow()).toBeUndefined()
      await vi.advanceTimersByTimeAsync(0)
      expect(request.mock.calls.filter(([method]) => method === 'bridge.nodes')).toHaveLength(2)
      expect(computersRow()).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
