// @vitest-environment jsdom
/**
 * The bar above a thread that archives itself offers Change for a thread of another computer too: `threads.setExpiry`
 * routes there, so the pick is sent with the thread's qualified id and the bar shows what that computer answered.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadModeBar } from '../../src/renderer/components/ThreadModeBar'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { qualifyId } from '../../src/shared/threadRef'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const HOUR = 60 * 60 * 1000
const at = new Date().toISOString()
const thread = (over: Partial<Thread>): Thread =>
  ({ id: 't1', name: 'Timed', createdAt: at, updatedAt: at, startedAt: at, order: 0, expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(), ...over }) as Thread

let root: Root
let host: HTMLElement
const previous = useAppStore.getState()
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState({ threads: previous.threads, activeThreadId: previous.activeThreadId })
})

const change = () => host.querySelector<HTMLButtonElement>('button[aria-label="Change when this thread is archived"]')

describe('the expiry bar of a thread', () => {
  it('lets a thread of another computer be changed there, and shows the answer', async () => {
    const remote = thread({ id: qualifyId(NODE, 't1'), node: NODE })
    const setExpiry = vi.fn(async (threadId: string, expiresAt: string | null) => ({ ...remote, id: threadId, expiresAt: expiresAt ?? undefined }))
    ;(window as unknown as { mousse: unknown }).mousse = { threads: { setExpiry } }
    useAppStore.setState({ threads: [remote], activeThreadId: remote.id })
    act(() => root.render(createElement(ThreadModeBar)))
    act(() => change()!.click())
    const day = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((item) => item.textContent === 'After 24 hours')!
    await act(async () => day.click())
    expect(setExpiry).toHaveBeenCalledWith(remote.id, expect.any(String), false)
    expect(Date.parse(setExpiry.mock.calls[0]![1]!) - Date.now()).toBeGreaterThan(23 * HOUR)
    expect(host.querySelector('.thread-mode-bar-text')!.textContent).toMatch(/^Archives in (23|24) hours?/)
  })

  it('offers no Change on a subagent, which archives with the thread that started it', () => {
    const root_ = thread({ id: qualifyId(NODE, 'root'), node: NODE })
    const child = thread({ id: qualifyId(NODE, 'child'), node: NODE, expiresAt: undefined, lineage: { parentThreadId: root_.id, rootThreadId: root_.id, relationship: 'subagent' } as Thread['lineage'] })
    useAppStore.setState({ threads: [root_, child], activeThreadId: child.id })
    act(() => root.render(createElement(ThreadModeBar)))
    expect(host.querySelector('.thread-mode-bar-text')).not.toBeNull()
    expect(change()).toBeNull()
  })
})
