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
import { AGENT_FORK_RUNNING_TEXT, REVIEW_INLINE_CHARS, REVIEW_RUNNING_TEXT } from '../../src/renderer/chat/components/agent-elements/tools/ForkedReviewCard'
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
  useAppStore.setState({ activeThreadId: 'parent', profileId: 'p1', mainView: 'subagent', sidebarMode: 'projects', earlierByThread: {} })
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
  const at = (minute: number) => `2026-12-19T10:${String(minute).padStart(2, '0')}:00.000Z`
  const timed = (id: string, role: 'user' | 'assistant', minute: number) => text(id, role, id, { createdAt: at(minute) })
  /** Three turns, started at 10:10, 10:20 and 10:30. */
  const TURNS = [
    { userMsg: timed('u1', 'user', 10), assistantMsgs: [timed('a1', 'assistant', 11)] },
    { userMsg: timed('u2', 'user', 20), assistantMsgs: [timed('a2', 'assistant', 21)] },
    { userMsg: timed('u3', 'user', 30), assistantMsgs: [timed('a3', 'assistant', 31)] }
  ]
  it.each([
    ['after the turn that holds its anchor, whenever it was forked', { headEntryId: 'a1', forkedAt: at(35) }, false, [0]],
    ['with no anchor, after the latest turn started by the time it was forked', { headEntryId: null, forkedAt: at(25) }, false, [1]],
    ['with an anchor not loaded, by the time it was forked', { headEntryId: 'older-page', forkedAt: at(15) }, false, [0]],
    ['forked as a turn started: after that turn', { headEntryId: null, forkedAt: at(20) }, false, [1]],
    ['forked after the last turn started: after it', { headEntryId: null, forkedAt: at(40) }, false, [2]],
    ['older than every loaded turn with earlier pages unloaded: left out until its page loads', { headEntryId: null, forkedAt: at(5) }, true, []],
    ['older than every turn with nothing earlier: after the first turn', { headEntryId: null, forkedAt: at(5) }, false, [0]]
  ] as const)('%s', (_name, fork, earlierUnloaded, turns) => {
    const placed = placeDirectReviews(TURNS, directReviewsOf([review('r1', { fork })]), { earlierUnloaded })
    expect([...placed.keys()]).toEqual(turns)
  })

  it('keeps a review where it was forked as new turns come, and shows an older one once its page loads', async () => {
    const reviews = [review('late', { fork: { headEntryId: null, forkedAt: at(25) } }), review('old', { fork: { headEntryId: 'a0', forkedAt: at(3) } })]
    useAppStore.setState({ earlierByThread: { parent: { cursor: 'c1' } as never } })
    const page = TURNS.slice(0, 2).flatMap((turn) => [turn.userMsg, ...turn.assistantMsgs])
    await show(page, reviews)
    expect(turnOfCard('late')).toBe('u2')
    expect(host.querySelector('[data-forked-review="old"]')).toBeNull()

    // A new turn does not carry it down; the earlier page brings the old review's turn, and the review with it.
    await show([...page, TURNS[2]!.userMsg, ...TURNS[2]!.assistantMsgs], reviews)
    expect(turnOfCard('late')).toBe('u2')
    useAppStore.setState({ earlierByThread: {} })
    await show([timed('u0', 'user', 1), timed('a0', 'assistant', 2), ...page, TURNS[2]!.userMsg, ...TURNS[2]!.assistantMsgs], reviews)
    expect(turnOfCard('old')).toBe('u0')
    expect(turnOfCard('late')).toBe('u2')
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
    expect(host.querySelector('[data-reply-gap]')).toBeNull()
    expect(rowOf('agent-fork').getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[data-forked-review="agent-fork"]')!.textContent).toContain('All good.')
    // The ordinary subagent: one row that opens its thread, no review body or ↗ of its own.
    const plainRow = [...host.querySelectorAll<HTMLButtonElement>('.subagent-card')].find((row) => row.textContent?.includes('Archive builder'))!
    expect(plainRow.closest('[data-forked-review]')).toBeNull()
    expect(plainRow.hasAttribute('aria-expanded')).toBe(false)
    expect(plainRow.getAttribute('aria-label')).toMatch(/^Open Archive builder/)
  })
})

describe("an agent's forked review", () => {
  const call = (id: string, tool: 'delegate_task' | 'continue_subagent', input: Record<string, unknown>, delegationId: string) =>
    ({ type: 'tool-Subagent', subagentTool: tool, toolCallId: id, state: 'output-available', input, output: { delegationId } })
  const task = (id: string, minute: number, continued: boolean, outcome: 'done' | 'running' = 'done') => ({
    delegationId: id, childRunId: `r-${id}`, outcome, unread: false, continued, createdAt: `2026-12-19T10:0${minute}:00.000Z`,
    completedAt: outcome === 'done' ? `2026-12-19T10:0${minute + 1}:00.000Z` : null
  })

  it('opens only its latest task on the reply; an earlier task it was continued from stays a row', async () => {
    const forked = review('cont', { fork: { origin: 'agent' }, tasks: [task('d1', 1, true), task('d2', 5, false)] })
    replies.set('cont', 'Newest reply.')
    const messages = [
      text('u1', 'user', 'Check it'),
      { id: 'a1', role: 'assistant', parts: [call('c1', 'delegate_task', { title: forked.title }, 'd1'), { type: 'text', text: 'Asked.' }], createdAt: AT } as unknown as UIMessage,
      text('u2', 'user', 'Again'),
      { id: 'a2', role: 'assistant', parts: [call('c2', 'continue_subagent', { subagent: forked.title }, 'd2'), { type: 'text', text: 'Asked again.' }], createdAt: AT } as unknown as UIMessage
    ]
    await show(messages, [forked], joinSubagentCards(collectSubagentCalls(messages), [forked], { loaded: true, turnActive: false }))
    const [older, latest] = [...host.querySelectorAll<HTMLElement>('[data-forked-review="cont"]')]
    expect(latest!.closest('[data-turn-key]')!.querySelector<HTMLElement>('[data-prompt-id]')!.dataset.promptId).toBe('u2')
    expect(latest!.querySelector('.subagent-card-review-reply')?.textContent).toBe('Newest reply.')
    expect(older!.querySelector('.subagent-card')!.hasAttribute('aria-expanded')).toBe(false)
    expect(older!.textContent).not.toContain('Newest reply.')
  })

  it('says it is working on the forked context while it runs', async () => {
    const forked = review('agent-run', { state: 'working', activity: 'working', fork: { origin: 'agent' }, tasks: [task('d9', 1, false, 'running')] })
    const messages = [text('u1', 'user', 'Check it'), { id: 'a1', role: 'assistant', parts: [call('c9', 'delegate_task', { title: forked.title }, 'd9')], createdAt: AT } as unknown as UIMessage]
    await show(messages, [forked], joinSubagentCards(collectSubagentCalls(messages), [forked], { loaded: true, turnActive: false }))
    expect(rowOf('agent-run').textContent).toContain(AGENT_FORK_RUNNING_TEXT)
    expect(rowOf('agent-run').textContent).not.toContain(REVIEW_RUNNING_TEXT)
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

  it('keeps the bottom reply gap when the last turn ends with a direct review card', async () => {
    const messages = [text('u1', 'user', 'First'), text('a1', 'assistant', 'Answer 1'), text('u2', 'user', 'Second'), text('a2', 'assistant', 'Answer 2')]
    await show(messages, [review('r-last', { fork: { headEntryId: 'a2', forkedAt: AT } })])
    expect(host.querySelector('[data-reply-gap]')).not.toBeNull()
    await show(messages, [review('r-old', { fork: { headEntryId: 'a1', forkedAt: AT } })])
    expect(host.querySelector('[data-reply-gap]')).toBeNull()
  })

  it('reads a review with no task listed yet by its own state', async () => {
    await show(MESSAGES, [review('c0', { state: 'needs_input', activity: 'needs_input', tasks: [] })])
    expect(rowOf('c0').getAttribute('aria-label')).toMatch(/input/i)
    expect(rowOf('c0').textContent).not.toContain(REVIEW_RUNNING_TEXT)
  })

  it('says a state worth reading instead of the running text, and why a failed review failed', async () => {
    await show(MESSAGES, [review('c2', { state: 'needs_input', activity: 'needs_input' })])
    expect(rowOf('c2').textContent).not.toContain(REVIEW_RUNNING_TEXT)
    await show(MESSAGES, [review('c2', { state: 'failed', tasks: [{ delegationId: 'd-c2', childRunId: 'x', outcome: 'failed', unread: false, continued: false, createdAt: AT, completedAt: AT, error: '[provider_usage_limit] Usage limit reached' }] })])
    expect(rowOf('c2').textContent).toContain('Usage limit reached')
    expect(rowOf('c2').textContent).not.toContain('provider_usage_limit')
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
