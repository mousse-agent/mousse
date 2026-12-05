// @vitest-environment jsdom
/**
 * The sidebar's Needs you dots while other computers are linked: nothing tells this computer when their runs change,
 * so the dots are read again every minute, even when the first read failed.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComputersStore } from '../../src/renderer/lib/computers'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OTHER = 'nod_0123456789abcdefghjkmnpqrs'

afterEach(() => {
  vi.useRealTimers()
})

describe('the project dots with other computers linked', () => {
  it('are read again every minute, even after a first read that failed', async () => {
    vi.useFakeTimers()
    let reads = 0
    const request = vi.fn(async (method: string) => {
      if (method !== 'automations.inbox.counts') throw new Error(method)
      reads += 1
      if (reads === 1) throw new Error('not ready')
      return { byProject: { [`${OTHER}:p1`]: 1 }, total: 1, remote: true }
    })
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request }, scheduled: { onUpdated: vi.fn(() => () => undefined) } }
    useComputersStore.setState({ loaded: true, routed: true, byNode: { [OTHER]: { node: OTHER, name: 'Laptop', online: true } } as never, devices: [] })
    const { ProjectRunsDot, REMOTE_COUNTS_MS } = await import('../../src/renderer/components/automations/inbox/ProjectRunsDot')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => root.render(createElement(ProjectRunsDot, { name: 'Notes', projectIds: [`${OTHER}:p1`] })))
    expect(reads).toBe(1)
    expect(host.querySelector('[data-testid="inbox-project-dot"]')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_COUNTS_MS) })
    expect(reads).toBe(2)
    expect(host.querySelector('[data-testid="inbox-project-dot"]')?.getAttribute('aria-label')).toBe('Notes: 1 run needs you')
    act(() => root.unmount())
    host.remove()
  })
})
