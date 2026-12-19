// @vitest-environment jsdom
/**
 * A review forked from a thread (issue #3456) shows in that thread's timeline as one quiet card: running, then opened on
 * its reply, folded back on a click, and opened beside the chat with ↗. A review a person started has no call in the
 * transcript, so the list draws it after the turn its fork ends in; one the agent started shows on that agent's call,
 * once. Ordinary subagents keep their compact row.
 *
 * Inputs: where a direct review goes (its anchor in a loaded turn, in a steer, on a tool row, no anchor, an anchor not
 * loaded); who started it (person, agent); its state (working, needs input, done, failed); its reply (short, long); the
 * accounts of its agent (one, several).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { ForkedReviewsContext, SubagentCardsContext } from '../../src/renderer/chat/components/agent-elements/tools/subagent-cards-context'
import { REVIEW_INLINE_CHARS, REVIEW_RUNNING_TEXT } from '../../src/renderer/chat/components/agent-elements/tools/ForkedReviewCard'
import { directReviewsOf, placeDirectReviews } from '../../src/renderer/chat/adapters/directReviews'
import { collectSubagentCalls, joinSubagentCards, type SubagentCardModel } from '../../src/renderer/chat/adapters/subagentCards'
import { DEVICE_SCOPE, scopeKey, useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useSideThreadStore } from '../../src/renderer/stores/sideThreadStore'
import type { SubagentForkOrigin, SubagentSummary } from '../../src/shared/subagents'
import type { ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AT = '2026-12-19T10:00:00.000Z'
const text = (id: string, role: 'user' | 'assistant', words: string, extra: Record<string, unknown> = {}): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text: words }], createdAt: AT, ...extra }) as unknown as UIMessage

function review(child: string, over: Partial<SubagentSummary> & { fork?: Partial<SubagentForkOrigin> } = {}): SubagentSummary {
  const { fork, ...rest } = over
  const state = rest.state ?? 'done'
  return {
    childThreadId: child,
    title: `Review ${child}`,
    activity: 'idle',
    state,
    latestDelegationId: `d-${child}`,
    unread: false,
    provider: 'agy-2',
    model: 'gemini-4-neon',
    workspace: null,
    role: null,
    createdAt: AT,
    updatedAt: AT,
    waitingOn: [],
    tasks: [{
      delegationId: `d-${child}`,
      childRunId: `r-${child}`,
      outcome: state === 'done' ? 'done' : state === 'failed' ? 'failed' : 'running',
      unread: false,
      continued: false,
      createdAt: AT,
      completedAt: state === 'done' || state === 'failed' ? '2026-12-19T10:01:05.000Z' : null,
      ...(rest.tasks?.[0]?.error ? { error: rest.tasks[0].error } : {})
    }],
    forkedFrom: {
      origin: 'direct',
      sourceThreadId: 'parent',
      sourceRunOrdinal: 1,
      headEntryId: 'a1',
      instanceId: 'agy-2',
      model: 'gemini-4-neon',
      readOnly: true,
      forkedAt: AT,
      ...fork
    },
    ...rest,
    ...(rest.tasks ? { tasks: rest.tasks } : {})
  } as SubagentSummary
}

const replies = new Map<string, string>()
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  ;(window as unknown as { mousse: unknown }).mousse = {
    orchestrator: {
      getMessages: vi.fn(async (threadId: string): Promise<ChatMessage[]> => {
        const reply = replies.get(threadId)
        return reply ? [{ id: 'm1', role: 'assistant', content: reply, timestamp: AT } as ChatMessage] : []
      })
    }
  }
  replies.clear()
  useProviderSnapshotsStore.setState({ scopes: {} })
  useAppStore.setState({ activeThreadId: 'parent', profileId: 'p1', mainView: 'subagent', sidebarMode: 'projects' })
  useSideThreadStore.setState({ subagentByParent: {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const MESSAGES = [text('u1', 'user', 'Plan it'), text('a1', 'assistant', 'Here is the plan.'), text('u2', 'user', 'Go on'), text('a2', 'assistant', 'Done.')]

async function show(messages: UIMessage[], subagents: SubagentSummary[], cards: ReadonlyMap<string, SubagentCardModel> = new Map()) {
  await act(async () => {
    root.render(
      createElement(SubagentCardsContext.Provider, { value: cards },
        createElement(ForkedReviewsContext.Provider, { value: directReviewsOf(subagents) },
          createElement(MessageList, { messages, status: 'ready', threadId: 'parent' }))))
  })
}

/** The prompt id of the turn each review card is drawn in. */
function turnOfCard(child: string): string | undefined {
  const card = host.querySelector(`[data-forked-review="${child}"]`)
  return card?.closest('[data-turn-key]')?.querySelector<HTMLElement>('[data-prompt-id]')?.dataset.promptId
}

const rowOf = (child: string) => host.querySelector<HTMLButtonElement>(`[data-forked-review="${child}"] .subagent-card`)!

describe('where a direct review goes', () => {
  it.each([
    ['after the turn that holds its anchor', { headEntryId: 'a1' }, 0],
    ['after the last turn when its copy is empty', { headEntryId: null }, 1],
    ['after the last turn when its anchor is not loaded', { headEntryId: 'older-page' }, 1]
  ] as const)('%s', (_name, fork, turn) => {
    const turns = [{ userMsg: MESSAGES[0], assistantMsgs: [MESSAGES[1]!] }, { userMsg: MESSAGES[2], assistantMsgs: [MESSAGES[3]!] }]
    const placed = placeDirectReviews(turns, directReviewsOf([review('r1', { fork })]))
    expect([...placed.keys()]).toEqual([turn])
  })

  it('finds an anchor on a tool row or a steered message the turn carries', () => {
    const tool = { id: 'a3', role: 'assistant', parts: [{ type: 'tool-Read', toolCallId: 'tool-msg-9', state: 'output-available' }] } as unknown as UIMessage
    const steer = { id: 'steer-group:s1', role: 'user', parts: [], metadata: { steerGroup: [text('s1', 'user', 'also this')] } } as unknown as UIMessage
    const turns = [{ userMsg: MESSAGES[0], assistantMsgs: [tool, steer] }, { userMsg: MESSAGES[2], assistantMsgs: [MESSAGES[3]!] }]
    expect([...placeDirectReviews(turns, [review('r1', { fork: { headEntryId: 'tool-msg-9' } })]).keys()]).toEqual([0])
    expect([...placeDirectReviews(turns, [review('r1', { fork: { headEntryId: 's1' } })]).keys()]).toEqual([0])
  })

  it('draws it in the timeline after the anchored turn, and never a review the agent started', async () => {
    replies.set('r1', 'Looks right.')
    await show(MESSAGES, [
      review('r1', { fork: { headEntryId: 'a1' } }),
      review('r2', { fork: { headEntryId: null, forkedAt: '2026-12-19T10:05:00.000Z' } }),
      review('agent-fork', { fork: { origin: 'agent' } }),
      { ...review('removed'), removed: true }
    ])
    expect(turnOfCard('r1')).toBe('u1')
    expect(turnOfCard('r2')).toBe('u2')
    expect(host.querySelector('[data-forked-review="agent-fork"]')).toBeNull()
    expect(host.textContent).not.toContain('Review removed')
    expect(host.querySelectorAll('[data-forked-review]')).toHaveLength(2)
  })

  it("shows an agent's forked review once, on its call, with the review body; an ordinary subagent keeps its row", async () => {
    const forked = review('agent-fork', { fork: { origin: 'agent' } })
    const plain = { ...review('plain'), forkedFrom: undefined, title: 'Archive builder' } as SubagentSummary
    replies.set('agent-fork', 'All good.')
    const call = (id: string, title: string, delegationId: string) => ({ type: 'tool-Subagent', subagentTool: 'delegate_task', toolCallId: id, state: 'output-available', input: { title }, output: { delegationId } })
    const messages = [
      MESSAGES[0]!,
      { id: 'a1', role: 'assistant', parts: [call('call-1', forked.title, 'd-agent-fork'), call('call-2', plain.title, 'd-plain'), { type: 'text', text: 'Asked two.' }], createdAt: AT } as unknown as UIMessage
    ]
    const subagents = [forked, plain]
    const cards = joinSubagentCards(collectSubagentCalls(messages), subagents, { loaded: true, turnActive: false })
    await show(messages, subagents, cards)
    expect(host.querySelectorAll('[data-forked-review="agent-fork"]')).toHaveLength(1)
    expect(host.querySelector('[data-direct-reviews]')).toBeNull()
    expect(rowOf('agent-fork').getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[data-forked-review="agent-fork"]')!.textContent).toContain('All good.')
    // The ordinary subagent: one row that opens its thread, no review body or ↗ of its own.
    const plainRow = [...host.querySelectorAll<HTMLButtonElement>('.subagent-card')].find((row) => row.textContent?.includes('Archive builder'))!
    expect(plainRow.closest('[data-forked-review]')).toBeNull()
    expect(plainRow.hasAttribute('aria-expanded')).toBe(false)
    expect(plainRow.getAttribute('aria-label')).toMatch(/^Open Archive builder/)
  })
})

describe('a review card', () => {
  it('runs quietly, opens on its reply when done, and folds back on a click', async () => {
    await show(MESSAGES, [review('c1', { state: 'working', activity: 'working' })])
    expect(rowOf('c1').textContent).toContain(REVIEW_RUNNING_TEXT)
    expect(rowOf('c1').hasAttribute('aria-expanded')).toBe(false)

    replies.set('c1', '**Two problems.** The cache is never cleared.')
    await show(MESSAGES, [review('c1')])
    expect(rowOf('c1').textContent).not.toContain(REVIEW_RUNNING_TEXT)
    expect(rowOf('c1').getAttribute('aria-expanded')).toBe('true')
    const reply = host.querySelector('[data-forked-review="c1"] .subagent-card-review-reply')!
    expect(reply.querySelector('strong')?.textContent).toBe('Two problems.')

    await act(async () => rowOf('c1').click())
    expect(rowOf('c1').getAttribute('aria-expanded')).toBe('false')
    // Folded, the row still says what it found, on one line.
    expect(rowOf('c1').textContent).toContain('Two problems. The cache is never cleared.')
  })

  it('says a state worth reading instead of the running text, and why a failed review failed', async () => {
    await show(MESSAGES, [review('c2', { state: 'needs_input', activity: 'needs_input' })])
    expect(rowOf('c2').textContent).not.toContain(REVIEW_RUNNING_TEXT)
    await show(MESSAGES, [review('c2', { state: 'failed', tasks: [{ delegationId: 'd-c2', childRunId: 'x', outcome: 'failed', unread: false, continued: false, createdAt: AT, completedAt: AT, error: 'Usage limit reached' }] })])
    expect(rowOf('c2').textContent).toContain('Usage limit reached')
    expect(rowOf('c2').hasAttribute('aria-expanded')).toBe(false)
  })

  it('cuts a long reply and offers the rest in the side panel', async () => {
    replies.set('c3', `${'word '.repeat(REVIEW_INLINE_CHARS / 5 + 20)}end`)
    await show(MESSAGES, [review('c3')])
    expect(host.querySelector('[data-forked-review="c3"] .subagent-card-review-reply')!.hasAttribute('data-capped')).toBe(true)
    const more = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Read the rest in the side panel')!
    await act(async () => more.click())
    expect(useSideThreadStore.getState().subagentByParent.parent).toBe('c3')
  })

  it('opens the review beside the chat with ↗', async () => {
    await show(MESSAGES, [review('c4', { state: 'working', activity: 'working' })])
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Open Review c4 in side panel"]')!.click())
    expect(useSideThreadStore.getState().subagentByParent.parent).toBe('c4')
    expect(useAppStore.getState().mainView).toBe('subagent')
  })

  it('names the account it runs on only when another account of its agent could have run it', async () => {
    const snapshot = (instanceId: string, displayName: string) => ({ instanceId, driver: 'antigravity', displayName, models: { entries: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] } })
    const withSnapshots = (snapshots: unknown[]) => useProviderSnapshotsStore.setState({ scopes: { [scopeKey(DEVICE_SCOPE)]: { snapshots: snapshots as never, loading: false } } })
    withSnapshots([snapshot('agy-1', 'agy1'), snapshot('agy-2', 'agy2')])
    await show(MESSAGES, [review('c5', { state: 'working', activity: 'working' })])
    const model = () => host.querySelector('[data-forked-review="c5"] .subagent-card-model')?.textContent ?? ''
    expect(model()).toBe('Gemini 4 Neon · agy2')
    await act(async () => withSnapshots([snapshot('agy-2', 'agy2')]))
    expect(model()).toBe('Gemini 4 Neon')
  })
})
