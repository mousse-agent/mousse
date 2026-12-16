// @vitest-environment jsdom
/**
 * The bar above a thread of another computer says when the transcript is a cached copy that may be out of date, from
 * when, and while it is being read again once that takes longer than the thread's "Syncing…" line waits; it goes once
 * the copy is current, and its Retry opens the thread again.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadComputerBar, ThreadComputerBarView } from '../../src/renderer/components/ThreadComputerBar'
import { cachedCopyLabel } from '../../src/renderer/hooks/useThreadFreshness'
import { SYNC_GIVE_UP_MS } from '../../src/renderer/hooks/useThreadCatchUp'
import { useComputersStore, NO_COMPUTERS } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread, ThreadFreshness } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const THREAD = `${NODE}:t1`
const SINCE = new Date(2026, 10, 30, 11, 44).getTime()

let root: Root
let host: HTMLElement
let push: ((freshness: ThreadFreshness) => void) | undefined
const select = vi.fn(async () => undefined)

beforeEach(() => {
  push = undefined
  select.mockClear()
  ;(window as unknown as { mousse: unknown }).mousse = {
    threads: {
      select,
      onFreshness: (cb: (freshness: ThreadFreshness) => void) => {
        push = cb
        return () => undefined
      }
    },
    platformRequest: { request: async () => ({}) }
  }
  useComputersStore.setState({ ...NO_COMPUTERS, loaded: true, routed: true, byNode: { [NODE]: { node: NODE as never, name: 'Studio', online: true } } })
  useAppStore.setState({
    threads: [{ id: THREAD, node: NODE, name: 'Remote', projectId: null } as unknown as Thread],
    activeThreadId: THREAD,
    openingThreadId: null,
    messages: [{ id: 'm1' }] as never
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const text = () => host.querySelector('[role="status"]')?.textContent ?? ''

describe('the bar above a thread of another computer that shows a cached copy', () => {
  it('stays quiet while the copy is read again, says it is cached once that takes too long, and goes once it is current', async () => {
    vi.useFakeTimers()
    try {
      act(() => root.render(createElement(ThreadComputerBar)))
      // Connected and current: nothing above the chat.
      expect(host.querySelector('[role="status"]')).toBeNull()
      expect(push).toBeDefined()
      // Being read again: the thread's status line says "Syncing…" (`useThreadCatchUp`), so the bar says nothing.
      act(() => push!({ threadId: THREAD, cached: true, since: SINCE, refreshing: true }))
      expect(host.querySelector('[role="status"]')).toBeNull()
      act(() => { vi.advanceTimersByTime(SYNC_GIVE_UP_MS - 1_000) })
      expect(host.querySelector('[role="status"]')).toBeNull()
      // Too long: the status line gives up, and the bar says the copy is cached, from when, and read again.
      act(() => { vi.advanceTimersByTime(1_000) })
      expect(text()).toContain(cachedCopyLabel({ since: SINCE, refreshing: true }, Date.now()))
      expect(text()).toContain('refreshing…')
      // Another thread's copy does not change this one.
      act(() => push!({ threadId: `${NODE}:t2`, cached: false }))
      expect(text()).toContain('refreshing…')
      // Not being read again (refused): it still says the copy is cached, with Retry.
      act(() => push!({ threadId: THREAD, cached: true, since: SINCE, refreshing: false }))
      expect(text()).toContain('Showing cached copy from')
      expect(text()).not.toContain('refreshing')
      const retry = host.querySelector('button')!
      expect(retry.textContent).toContain('Retry')
      await act(async () => retry.click())
      expect(select).toHaveBeenCalledWith(THREAD)
      act(() => push!({ threadId: THREAD, cached: false }))
      expect(host.querySelector('[role="status"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the time of the cached copy while its computer is offline, without saying it is read again', () => {
    const view = (cached?: { since?: number; refreshing: boolean }) =>
      act(() => root.render(createElement(ThreadComputerBarView, { name: 'Studio', state: 'offline', offline: 'Offline', cached, onRetry: () => undefined })))
    view({ since: SINCE, refreshing: true })
    expect(text()).toContain('Studio · Offline · ')
    expect(text()).toContain(cachedCopyLabel({ since: SINCE, refreshing: false }, Date.now()))
    expect(text()).not.toContain('refreshing')
    // Its label wraps rather than cut off (`data-cached`); a plain offline bar is left as it was.
    expect(host.querySelector('[role="status"]')!.hasAttribute('data-cached')).toBe(true)
    expect(host.querySelector('button')!.textContent).toContain('Retry')
    view(undefined)
    expect(text()).not.toContain('cached')
    expect(host.querySelector('[role="status"]')!.hasAttribute('data-cached')).toBe(false)
  })

  it('names the day of a copy from another day, and never says when it was shown', () => {
    const now = new Date(2026, 11, 1, 9, 0).getTime()
    const label = cachedCopyLabel({ since: SINCE, refreshing: true }, now)
    expect(label).toMatch(/^Showing cached copy from .*30.*, refreshing…$/)
    expect(label).toContain(new Date(SINCE).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    expect(cachedCopyLabel({ since: now - 60_000, refreshing: false }, now)).not.toContain('30')
    expect(cachedCopyLabel({ refreshing: true }, now)).toBe('Showing cached copy, refreshing…')
  })
})
