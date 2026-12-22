// @vitest-environment jsdom
/**
 * A forked review open beside its parent (issue #3456) says where it was forked from, and hands its takeaway to the
 * parent's next message: an editable copy of its latest reply, attached once even when a try's answer never came, and
 * removable from the panel or from above the parent's composer. A wrong turn here sends words the person did not choose
 * into the main thread, or sends them twice.
 *
 * Inputs: the subagent (forked read-only with an excerpt, forked editable without one, ordinary); its reply (none, short,
 * longer than a takeaway may be); the attach (answered, refused, never answered then retried, retried after an edit);
 * the takeaway (pending, removed from the panel, removed from the composer).
 */
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentSidePanel } from '../../src/renderer/components/sideChats/SubagentSidePanel'
import { ComposerTakeaways } from '../../src/renderer/components/ComposerTakeaways'
import { resetTakeawaysForTest } from '../../src/renderer/lib/subagentTakeaway'
import { takeawayDraft } from '../../src/shared/subagents'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useSideThreadStore } from '../../src/renderer/stores/sideThreadStore'
import { SUBAGENT_TAKEAWAY_MAX_CHARS, type SubagentForkOrigin, type SubagentSummary, type SubagentTakeawayRequest, type SubagentTakeawayResult } from '../../src/shared/subagents'
import type { ChatMessage } from '../../src/shared/types'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/OrchestratorChat', async () => {
  const { createElement: h } = await import('react')
  return { OrchestratorChat: ({ beforeTurns }: { beforeTurns?: unknown }) => h('div', { 'data-testid': 'chat' }, beforeTurns as never) }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AT = '2026-12-19T10:00:00.000Z'

function subagent(child: string, fork?: Partial<SubagentForkOrigin> | null, over: Partial<SubagentSummary> = {}): SubagentSummary {
  return {
    childThreadId: child, title: 'Neon review', activity: 'idle', state: 'done', latestDelegationId: `d-${child}`, unread: false,
    provider: 'agy-2', model: 'gemini-4-neon', workspace: null, role: null, createdAt: AT, updatedAt: AT, waitingOn: [], tasks: [],
    ...(fork === null ? {} : {
      forkedFrom: {
        origin: 'direct', sourceThreadId: 'parent', sourceRunOrdinal: 1, headEntryId: 'a1', instanceId: 'agy-2', model: 'gemini-4-neon',
        readOnly: true, forkedAt: AT, ...fork
      }
    }),
    ...over
  } as SubagentSummary
}

const transcripts = new Map<string, ChatMessage[]>()
const attachTakeaway = vi.fn<(request: SubagentTakeawayRequest) => Promise<SubagentTakeawayResult>>()
const cancelTakeaway = vi.fn()
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  resetTakeawaysForTest()
  transcripts.clear()
  attachTakeaway.mockReset()
  cancelTakeaway.mockReset()
  ;(window as unknown as { mousse: unknown }).mousse = {
    threads: { focus: async () => undefined, get: async () => null, list: async () => [] },
    app: { onWindowReconnected: () => () => {} },
    // Every subscription is a no-op; the transcript is read once.
    orchestrator: new Proxy({ getMessages: async (threadId: string) => transcripts.get(threadId) ?? [] } as Record<string, unknown>, {
      get: (target, key) => target[String(key)] ?? (String(key).startsWith('on') ? () => () => {} : undefined)
    }),
    subagents: { attachTakeaway, cancelTakeaway }
  }
  useAppStore.setState({ profileId: 'p1', activeThreadId: 'parent', threads: [], subagentsByParent: {} })
  useSideThreadStore.setState({ subagentByParent: {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function openPanel(row: SubagentSummary, reply?: string) {
  if (reply) transcripts.set(row.childThreadId, [{ id: 'm1', role: 'user', content: 'Review', timestamp: AT }, { id: 'm2', role: 'assistant', content: reply, timestamp: AT }] as ChatMessage[])
  useAppStore.getState().setSubagents('parent', [row])
  useSideThreadStore.setState({ subagentByParent: { parent: row.childThreadId } })
  await act(async () => root.render(createElement(SubagentSidePanel)))
  // The panel's read of the subagent's transcript settles.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const textarea = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Takeaway"]')

function type(value: string) {
  const box = textarea()!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  act(() => {
    setter.call(box, value)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('where a forked subagent came from', () => {
  it.each([
    ['read-only, with the passage it was asked about', { readOnly: true, excerpt: { text: 'Cache it for a day.' } }, 'Forked from this thread · read-only', 'Cache it for a day.'],
    ['editable, with no passage', { readOnly: false }, 'Forked from this thread', null]
  ] as const)('%s', async (_name, fork, line, excerpt) => {
    await openPanel(subagent('r1', fork))
    expect(host.querySelector('.side-chat-fork')?.textContent).toBe(line)
    expect(host.querySelector('.side-chat-fork-excerpt')?.textContent ?? null).toBe(excerpt)
  })

  it('shows neither breadcrumb nor takeaway for an ordinary subagent', async () => {
    await openPanel(subagent('plain', null), 'Done it.')
    expect(host.querySelector('.side-chat-fork')).toBeNull()
    expect(button('Send takeaways to main')).toBeUndefined()
  })
})

describe('sending takeaways to main', () => {
  it('waits for a finished reply before offering it', async () => {
    await openPanel(subagent('r1'))
    expect(button('Send takeaways to main')).toBeUndefined()
  })

  it('attaches the edited text once, keeping its request id for a retry of the same text only', async () => {
    await openPanel(subagent('r1'), '**Two problems.** The cache never clears.')
    await act(async () => button('Send takeaways to main')!.click())
    expect(textarea()!.value).toBe('**Two problems.** The cache never clears.')

    type('The cache never clears.')
    attachTakeaway.mockRejectedValueOnce(new Error('Timed out'))
    await act(async () => button('Attach to next message')!.click())
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Timed out')
    // The same text again: the same request, so the service attaches it at most once.
    attachTakeaway.mockRejectedValueOnce(new Error('Timed out'))
    await act(async () => button('Attach to next message')!.click())
    const [first, second] = attachTakeaway.mock.calls.map(([request]) => request)
    expect(first).toMatchObject({ threadId: 'parent', childThreadId: 'r1', text: 'The cache never clears.' })
    expect(second!.clientRequestId).toBe(first!.clientRequestId)

    // Edited: a new request, never answered with the earlier text's result.
    type('The cache never clears. Add a TTL.')
    const takeaway = { transferId: 't1', childThreadId: 'r1', text: 'The cache never clears. Add a TTL.', createdAt: AT }
    attachTakeaway.mockResolvedValueOnce({ attached: true, takeaway })
    await act(async () => button('Attach to next message')!.click())
    const third = attachTakeaway.mock.calls[2]![0]
    expect(third.text).toBe('The cache never clears. Add a TTL.')
    expect(third.clientRequestId).not.toBe(first!.clientRequestId)

    expect(textarea()).toBeNull()
    expect(host.querySelector('.side-thread-takeaway [role="status"]')?.textContent).toContain('Takeaway ready for next message')
    expect(useAppStore.getState().subagentsByParent.parent![0]!.pendingTakeaway).toEqual(takeaway)
  })

  it('says why a refused takeaway was not attached and keeps the text', async () => {
    await openPanel(subagent('r1'), 'Fine.')
    await act(async () => button('Send takeaways to main')!.click())
    attachTakeaway.mockResolvedValueOnce({ attached: false, code: 'takeaway_too_long', message: 'Too long for a takeaway.' })
    await act(async () => button('Attach to next message')!.click())
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Too long for a takeaway.')
    expect(textarea()!.value).toBe('Fine.')
    expect(useAppStore.getState().subagentsByParent.parent![0]!.pendingTakeaway).toBeUndefined()
  })

  it('edits a pending takeaway from its text, and removes it', async () => {
    const pending = { transferId: 't1', childThreadId: 'r1', text: 'Add a TTL.', createdAt: AT }
    await openPanel(subagent('r1', {}, { pendingTakeaway: pending }), 'Fine.')
    await act(async () => button('Edit')!.click())
    expect(textarea()!.value).toBe('Add a TTL.')
    await act(async () => button('Cancel')!.click())

    cancelTakeaway.mockResolvedValueOnce({ cancelled: true })
    await act(async () => button('Remove takeaway')!.click())
    expect(cancelTakeaway).toHaveBeenCalledWith({ threadId: 'parent', transferId: 't1' })
    expect(host.querySelector('.side-thread-takeaway [role="status"]')).toBeNull()
    expect(button('Send takeaways to main')).toBeDefined()
  })

  it("keeps the removed subagents the app holds while showing a takeaway attached or removed", async () => {
    await openPanel(subagent('r1'), 'Fine.')
    const gone = { ...subagent('gone', null), removed: true as const }
    useAppStore.setState((state) => ({ removedSubagentsByParent: { ...state.removedSubagentsByParent, parent: [gone] } }))
    await act(async () => button('Send takeaways to main')!.click())
    attachTakeaway.mockResolvedValueOnce({ attached: true, takeaway: { transferId: 't1', childThreadId: 'r1', text: 'Fine.', createdAt: AT } })
    await act(async () => button('Attach to next message')!.click())
    expect(useAppStore.getState().removedSubagentsByParent.parent).toEqual([gone])
    cancelTakeaway.mockResolvedValueOnce({ cancelled: true })
    await act(async () => button('Remove takeaway')!.click())
    expect(useAppStore.getState().subagentsByParent.parent![0]!.pendingTakeaway).toBeUndefined()
    expect(useAppStore.getState().removedSubagentsByParent.parent).toEqual([gone])
  })

  it('starts a long reply cut at a word, within what a takeaway may hold', () => {
    const long = `${'alpha beta '.repeat(SUBAGENT_TAKEAWAY_MAX_CHARS / 5)}`
    const draft = takeawayDraft(long)
    expect(draft.length).toBeLessThanOrEqual(SUBAGENT_TAKEAWAY_MAX_CHARS)
    expect(draft.endsWith('…')).toBe(true)
    expect(long.startsWith(draft.slice(0, -1))).toBe(true)
    expect(draft.slice(0, -1)).toMatch(/(alpha|beta)$/)
    expect(takeawayDraft('  short  ')).toBe('short')
  })
})

describe("the parent composer's takeaway line", () => {
  function Composer() {
    const rows = useAppStore((state) => state.subagentsByParent.parent ?? [])
    const [threadId] = useState('parent')
    return createElement(ComposerTakeaways, { threadId, subagents: rows })
  }

  it('says a takeaway goes with the next message, and takes it back with ×', async () => {
    const pending = { transferId: 't9', childThreadId: 'r1', text: 'Add a TTL.', createdAt: AT }
    useAppStore.getState().setSubagents('parent', [subagent('r1', {}, { pendingTakeaway: pending }), subagent('r2')])
    await act(async () => root.render(createElement(Composer)))
    expect(host.querySelectorAll('.composer-takeaway')).toHaveLength(1)
    expect(host.textContent).toContain('Takeaway from Neon review goes with your next message')

    cancelTakeaway.mockResolvedValueOnce({ cancelled: true })
    await act(async () => button('Remove takeaway from Neon review')!.click())
    expect(cancelTakeaway).toHaveBeenCalledWith({ threadId: 'parent', transferId: 't9' })
    expect(host.querySelector('.composer-takeaway')).toBeNull()
  })

  it('drops the line without a refusal when × meets the takeaway already going out with a message', async () => {
    const pending = { transferId: 't9', childThreadId: 'r1', text: 'Add a TTL.', createdAt: AT }
    useAppStore.getState().setSubagents('parent', [subagent('r1', {}, { pendingTakeaway: pending })])
    await act(async () => root.render(createElement(Composer)))
    cancelTakeaway.mockResolvedValueOnce({ cancelled: false, code: 'delivering', message: 'On its way.' })
    await act(async () => button('Remove takeaway from Neon review')!.click())
    expect(host.querySelector('.composer-takeaway')).toBeNull()
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('says why × did not reach the service', async () => {
    const pending = { transferId: 't9', childThreadId: 'r1', text: 'Add a TTL.', createdAt: AT }
    useAppStore.getState().setSubagents('parent', [subagent('r1', {}, { pendingTakeaway: pending })])
    await act(async () => root.render(createElement(Composer)))
    cancelTakeaway.mockRejectedValueOnce(new Error('Service unavailable'))
    await act(async () => button('Remove takeaway from Neon review')!.click())
    expect(host.querySelector('.composer-takeaway')).not.toBeNull()
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Service unavailable')
  })

  it('never hides a newer takeaway when the answer to an older × comes late', async () => {
    const older = { transferId: 't1', childThreadId: 'r1', text: 'Add a TTL.', createdAt: AT }
    const newer = { transferId: 't2', childThreadId: 'r1', text: 'Add a TTL and a size cap.', createdAt: AT }
    useAppStore.getState().setSubagents('parent', [subagent('r1', {}, { pendingTakeaway: older })])
    await act(async () => root.render(createElement(Composer)))
    let answer!: (result: unknown) => void
    cancelTakeaway.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    await act(async () => button('Remove takeaway from Neon review')!.click())
    // Meanwhile the takeaway was delivered and a new one attached; then the old × is answered.
    await act(async () => useAppStore.getState().setSubagents('parent', [subagent('r1', {}, { pendingTakeaway: newer })]))
    await act(async () => answer({ cancelled: false, code: 'already_delivered', message: 'Already sent.' }))
    expect(useAppStore.getState().subagentsByParent.parent![0]!.pendingTakeaway).toEqual(newer)
    expect(host.querySelector('.composer-takeaway')).not.toBeNull()
  })
})
