// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { NativeBrowserApi, NativeBrowserState } from '../../src/shared/nativeBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { NativeBrowserPip } = await import('../../src/renderer/components/NativeBrowserPip')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useNativeBrowserStore } = await import('../../src/renderer/stores/nativeBrowserStore')

// Nobody would see it: each picture costs work in main, and one that is asked for keeps the page awake.
it('asks for pictures of a still page less and less often, and for none once the preview is gone', async () => {
  const state: NativeBrowserState = {
    profileId: 'p1', threadId: 't1', selectedId: 'a',
    tabs: [{ id: 'a', url: 'https://example.com/', title: 'A', loading: false, canGoBack: false, canGoForward: false }]
  }
  const preview = vi.fn(async () => 'data:image/jpeg;base64,AAAA')
  ;(window as unknown as { mousse: { nativeBrowser: Partial<NativeBrowserApi> } }).mousse = {
    nativeBrowser: { state: async () => state, preview, onState: () => () => {} }
  }
  useAppStore.setState({ profileId: 'p1', activeThreadId: 't1', threads: [{ id: 't1', projectId: null, name: 'One' }] as never })
  useNativeBrowserStore.setState({ profileId: 'p1', byThread: { t1: state } })
  const root = createRoot(document.body)
  vi.useFakeTimers()
  try {
    const asked = async (ms: number) => {
      preview.mockClear()
      await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      return preview.mock.calls.length
    }
    act(() => root.render(createElement(NativeBrowserPip, { panelOpen: false, panelClosing: false, blocked: false, threadAvailable: true, botTarget: null })))
    const first = await asked(30_000)
    expect(await asked(30_000)).toBe(10)
    expect(first).toBeGreaterThan(10)
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss preview"]')!.click())
    expect(await asked(30_000)).toBe(0)
  } finally {
    vi.useRealTimers()
    act(() => root.unmount())
  }
})
