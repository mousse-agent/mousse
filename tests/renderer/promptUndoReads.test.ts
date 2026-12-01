// @vitest-environment jsdom
/**
 * The transcript's prompt controls (Undo, Edit, versions) read the thread's history when it opens, when the service
 * says it changed (`actions.onUpdated`) and before Undo acts; an idle thread is never read on a timer. A thread on
 * another computer that is offline used to be asked every 3 seconds.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { createTurnActions, TurnActionsContext } from '../../src/renderer/chat/components/agent-elements/turn-actions'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { PromptUndoProvider } from '../../src/renderer/components/PromptUndoControls'
import { promptHistoryOf, type PromptHistory } from '../../src/shared/promptHistory'
import type { ThreadActionHistory } from '../../src/renderer/utils/threadActionHistory'
import type { ChatMessage } from '../../src/shared/types'
import type { ThreadAction } from '../../src/shared/threadActions'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const proof = { compactionGeneration: 0, fidelity: 'exact' as const, safeBoundaryProof: 'test' }
const action = (turnId: string, extra: Partial<ThreadAction> = {}) => ({
  id: `action-${turnId}`, turnId, conversationBranchId: 'edited', state: 'completed',
  nativeContextStartBoundary: { messageIndex: 0, ...proof }, nativeContextBoundary: { messageIndex: 2, ...proof }, ...extra
}) as ThreadAction
const turn = (turnId: string, prompt: string, seconds: number): ChatMessage[] => [
  { id: `u-${prompt}`, role: 'user', content: prompt, timestamp: new Date(Date.UTC(2026, 10, 9, 10, 0, seconds)).toISOString(), turnId },
  { id: `a-${prompt}`, role: 'assistant', content: `reply to ${prompt}`, timestamp: new Date(Date.UTC(2026, 10, 9, 10, 0, seconds + 1)).toISOString(), turnId }
]
const target = { actionId: 'action-t2', turnId: 't2', messageId: 'u-Second', journalGeneration: 3 }
/** The whole history, as `actions.list` answers without the prompts' view (and as a service from before it does). */
const whole: ThreadActionHistory = {
  actions: [action('t1'), action('t2')], receipts: [], journalGeneration: 3, activeBranchId: 'edited', undoTarget: target,
  promptVersions: [{ turnId: 't2', versions: ['main', 'edited'], current: 1 }]
}

/** The daemon's `thread.freshness` events; the window takes them once, so the listener outlives each test. */
let freshness: ((event: { threadId: string; cached: boolean; refreshing?: boolean }) => void) | undefined

describe('the prompt controls of an idle thread', () => {
  let host: HTMLDivElement
  let root: Root
  let updated: ((event: { threadId: string }) => void) | undefined
  let answer: () => unknown
  const list = vi.fn(async (_threadId: string, options?: { view?: string }) => options?.view === 'prompts' ? answer() : whole)
  const undoLatest = vi.fn(async () => ({}))
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    answer = () => promptHistoryOf(whole)
    list.mockClear(); undoLatest.mockClear(); updated = undefined
    ;(window as unknown as { mousse: unknown }).mousse = {
      actions: { list, undoLatest, activateBranch: vi.fn(async () => ({})), onUpdated: (cb: typeof updated) => { updated = cb; return () => { updated = undefined } } },
      threads: { onFreshness: (cb: typeof freshness) => { freshness = cb; return () => undefined } }
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)]
  const show = async () => {
    const messages = mousseToUIMessages([...turn('t1', 'First', 10), ...turn('t2', 'Second', 20)])
    await act(async () => {
      root.render(createElement(PromptUndoProvider, { threadId: 'thread-1', busy: false, revision: 1 },
        createElement(TurnActionsContext.Provider, { value: createTurnActions({ prompt: () => undefined, send: vi.fn(), editPrompt: vi.fn(async () => undefined) }) },
          createElement(MessageList, { messages, status: 'ready' }))))
    })
    await vi.waitFor(() => expect(button('Undo')).toHaveLength(1))
  }

  it('reads the prompts\' view once when the thread opens and never again while it sits idle', async () => {
    await show()
    expect(list).toHaveBeenCalledExactlyOnceWith('thread-1', { view: 'prompts' })
    expect(button('Edit')).toHaveLength(2)
    expect(host.textContent).toContain('2/2')
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(list).toHaveBeenCalledTimes(1)
    expect(button('Undo')).toHaveLength(1)
  })

  it('shows nothing after a failed read and does not retry it on a timer', async () => {
    answer = () => { throw new Error('Peer offline') }
    const messages = mousseToUIMessages([...turn('t1', 'First', 10), ...turn('t2', 'Second', 20)])
    await act(async () => {
      root.render(createElement(PromptUndoProvider, { threadId: 'thread-1', busy: false, revision: 1 },
        createElement(MessageList, { messages, status: 'ready' })))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(list).toHaveBeenCalledTimes(1)
    expect(button('Undo')).toHaveLength(0)
  })

  it('reads again when the service says this thread\'s history changed, and not for another thread', async () => {
    await show()
    await act(async () => updated!({ threadId: 'other-thread' }))
    expect(list).toHaveBeenCalledTimes(1)
    answer = () => promptHistoryOf({ ...whole, undoTarget: undefined, actions: [action('t1'), action('t2', { nativeContextStartBoundary: undefined })] })
    await act(async () => updated!({ threadId: 'thread-1' }))
    await vi.waitFor(() => expect(button('Undo')).toHaveLength(0))
    expect(list).toHaveBeenCalledTimes(2)
    expect(button('Edit')).toHaveLength(1)
  })

  it('reads again once a thread of another computer is current after its stream was down, with the same transcript', async () => {
    const messages = mousseToUIMessages([...turn('t1', 'First', 10), ...turn('t2', 'Second', 20)])
    const render = () => root.render(createElement(PromptUndoProvider, { threadId: 'thread-1', busy: false, revision: messages },
      createElement(TurnActionsContext.Provider, { value: createTurnActions({ prompt: () => undefined, send: vi.fn(), editPrompt: vi.fn(async () => undefined) }) },
        createElement(MessageList, { messages, status: 'ready' }))))
    // The stream is down: the thread shows a cached copy, and its history can't be read.
    answer = () => { throw new Error('Peer offline') }
    await act(async () => render())
    await act(async () => freshness!({ threadId: 'thread-1', cached: true, refreshing: true }))
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(list).toHaveBeenCalledTimes(1)
    expect(button('Undo')).toHaveLength(0)
    // Another thread coming back, and the same transcript shown again, read nothing.
    await act(async () => freshness!({ threadId: 'other-thread', cached: false }))
    await act(async () => render())
    expect(list).toHaveBeenCalledTimes(1)
    // The stream reconnected and caught up: the controls come back without a new transcript or `actions.updated`.
    answer = () => promptHistoryOf(whole)
    await act(async () => freshness!({ threadId: 'thread-1', cached: false }))
    await vi.waitFor(() => expect(button('Undo')).toHaveLength(1))
    expect(button('Edit')).toHaveLength(2)
    expect(list).toHaveBeenCalledTimes(2)
    // Away again, its history changed there with no event reaching here; back, the controls follow it.
    await act(async () => freshness!({ threadId: 'thread-1', cached: true, refreshing: false }))
    answer = () => promptHistoryOf({ ...whole, undoTarget: undefined })
    await act(async () => freshness!({ threadId: 'thread-1', cached: false }))
    await vi.waitFor(() => expect(button('Undo')).toHaveLength(0))
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('reads nothing more when a thread that was never out of date is told it is current', async () => {
    await show()
    await act(async () => freshness!({ threadId: 'thread-1', cached: false }))
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('a read that answers after a turn starts is not shown, and the end of the turn reads again', async () => {
    let release!: (value: unknown) => void
    answer = () => new Promise(resolve => { release = resolve })
    const messages = mousseToUIMessages([...turn('t1', 'First', 10), ...turn('t2', 'Second', 20)])
    const render = (busy: boolean) => root.render(createElement(PromptUndoProvider, { threadId: 'thread-1', busy, revision: messages },
      createElement(MessageList, { messages, status: 'ready' })))
    await act(async () => render(false))
    await act(async () => render(true))
    await act(async () => release(promptHistoryOf(whole)))
    expect(button('Undo')).toHaveLength(0)
    answer = () => promptHistoryOf(whole)
    await act(async () => render(false))
    await vi.waitFor(() => expect(button('Undo')).toHaveLength(1))
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('Undo reads the history again before it acts, and sends the target it was shown', async () => {
    await show()
    await act(async () => button('Undo')[0]!.click())
    await vi.waitFor(() => expect(undoLatest).toHaveBeenCalledExactlyOnceWith('thread-1', 3, 't2'))
    // One read before Undo checks its target, one after it shows the result.
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3))
    expect(list.mock.invocationCallOrder[1]).toBeLessThan(undoLatest.mock.invocationCallOrder[0]!)
  })

  it('Undo refuses a target that changed since it was shown', async () => {
    await show()
    answer = () => promptHistoryOf({ ...whole, journalGeneration: 4, undoTarget: { ...target, journalGeneration: 4 } })
    await act(async () => button('Undo')[0]!.click())
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(undoLatest).not.toHaveBeenCalled()
  })

  it('shows the same controls from a service that answers the whole history', async () => {
    answer = () => whole
    await show()
    expect(button('Edit')).toHaveLength(2)
    expect(host.textContent).toContain('2/2')
  })
})

describe('the prompts\' view of a history', () => {
  it('keeps the targets and versions and names the turns whose prompt can be edited, the first action of a turn deciding', () => {
    const history = {
      ...whole,
      actions: [
        action('t1'), action('t1', { state: 'running' }), action('t2', { scope: 'conversation' }), action('t3', { state: 'running' }),
        action('t4', { nativeContextStartBoundary: { messageIndex: 0, compactionGeneration: 0, fidelity: 'legacy' } }),
        action('t5', { nativeContextStartBoundary: undefined }), action('t6', { conversationBranchId: 'main' }), action('t7', { state: 'stopped' })
      ]
    }
    const view: PromptHistory = promptHistoryOf(history)
    expect(view).toEqual({ view: 'prompts', journalGeneration: 3, activeBranchId: 'edited', undoTarget: target, promptVersions: whole.promptVersions, editableTurnIds: ['t1', 't7'] })
  })
})
