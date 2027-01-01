// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { forkedReviewPreamble, subagentPreamble } from '../../src/mms/run/delegation/guidance'
import { FIND_REVEAL_EVENT } from '../../src/renderer/chat/components/agent-elements/find/reveal'
import { messageElement } from '../../src/renderer/chat/components/agent-elements/reveal-message'
import { SteerGroup } from '../../src/renderer/chat/components/agent-elements/steer-group'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { notice, quoted } from '../../src/shared/mousseContext'
import type { AgentOrigin, ChatMessage, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const HEAD = '[Message from an agent]\n\n'
const TAIL = '\n\n[End]'
const agent: AgentOrigin = { kind: 'agent', threadId: 'writer', title: 'Changelog writer', body: { head: HEAD.length, tail: TAIL.length } }

const message = (id: string, words: string, origin?: ChatMessage['origin']): UIMessage =>
  mousseToUIMessages([{ id, role: 'user', timestamp: '2026-12-01T10:00:00Z', steered: true, content: origin?.kind === 'agent' && origin.body ? `${HEAD}${words}${TAIL}` : words, ...(origin ? { origin } : {}) } as ChatMessage])[0]!

const steers = (messages: UIMessage[]) =>
  act(async () => root.render(createElement(SteerGroup, { messages, UserMessageComponent: UserMessage })))

const text = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
/** Whether the person can see a message's text: no closed row or group around it. */
const seen = (id: string) => !text(id).closest('[hidden], details:not([open])')
const LONG = `Update the changelog.\n\n${'A detail about it. '.repeat(40)}\n\nThe last words.`

describe('the first message of a subagent', () => {
  const REVIEW = ", started by the user with a copy of that thread's conversation."
  // Whose it is, by the guidance Mousse wrote before it: a review the person started, with or without a parent title and
  // from the first release that had them; a task an agent gave, also one whose title reads like a review's guidance; and
  // a later message an agent sends the same review (no guidance).
  it.each<[string, string, 'person' | 'agent']>([
    ['review', forkedReviewPreamble('Cache user "lookups"', 'parent'), 'person'],
    ['review of an untitled thread', forkedReviewPreamble(undefined, 'parent'), 'person'],
    ['review from the first release', `You are a subagent of "Cache"${REVIEW} Your final message is your result, which the user reads: keep it self-contained and bounded. Nothing you write reaches that thread's agent; question_ask questions go to the user.`, 'person'],
    ['task', subagentPreamble('Cache', 'parent'), 'agent'],
    ['task with a misleading title', subagentPreamble(`x"${REVIEW}`, 'parent'), 'agent'],
    ['follow-up', '', 'agent']
  ])('shows whose it is, without the guidance: %s', async (name, guidance, author) => {
    const head = guidance ? `${guidance}\n\n` : ''
    const origin: AgentOrigin = { kind: 'agent', threadId: 'parent', runId: 'r', title: 'Cache', body: { head: head.length, tail: 0 } }
    const [shown] = mousseToUIMessages([{ id: name, role: 'user', timestamp: '2026-12-01T10:00:00Z', content: `${head}Check the cache key`, origin }])
    await act(async () => root.render(createElement(UserMessage, { message: shown! })))
    expect(host.textContent).toContain('Check the cache key')
    expect(host.textContent).not.toContain('You are a subagent')
    expect(host.querySelector('button[aria-expanded]') ? 'agent' : 'person').toBe(author)
  })
})

describe('a message another agent sent', () => {
  it('shows the answers Mousse added to it without the tags around them', async () => {
    const words = `Reply to it.\n\n${notice({ kind: 'subagent_result', ref: 'delegation:1' }, ['The last answer of "Neon", word for word.', quoted('Neon', 'Keep a history.')])}`
    await act(async () => root.render(createElement(UserMessage, { message: message('with-answer', words, agent) })))
    expect(text('with-answer').textContent).toMatch(/Reply to it\.\s*The last answer of "Neon", word for word\.\s*Keep a history\./)
    expect(host.textContent).not.toMatch(/mousse_notice|quoted/)
  })

  // Each way a sender is stored: a thread here, one on another computer, a bot, and one saved before its words were marked.
  it.each<[string, AgentOrigin]>([
    ['thread', agent],
    ['other-computer', { kind: 'agent', from: { node: 'n2', thread: 't', run: 'r', title: 'Changelog writer' }, body: agent.body }],
    ['bot', { ...agent, bot: { id: 'b1', name: 'Changelog writer' } }],
    ['old', { kind: 'agent', threadId: 'writer', title: 'Changelog writer' }]
  ])('is a closed row that names its sender and opens on the whole text (%s)', async (kind, origin) => {
    await act(async () => root.render(createElement(UserMessage, { message: message(`one-${kind}`, LONG, origin) })))
    expect(host.textContent).toContain('Changelog writer')
    expect(seen(`one-${kind}`)).toBe(false)
    const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(row.textContent).toContain('Update the changelog.')
    await act(async () => row.click())
    expect(seen(`one-${kind}`)).toBe(true)
    expect(text(`one-${kind}`).textContent).toContain('The last words.')
  })

  // The new networking lists no device for this computer: its own id comes from `net.status` alone.
  const ME = `nod_${'1'.repeat(26)}`
  it('in a thread of another computer, links to the thread here whose agent sent it', async () => {
    useComputersStore.setState({ selfNode: ME as never })
    useAppStore.setState({ activeThreadId: `nod_${'2'.repeat(26)}:t1`, threads: [{ id: 'writer', name: 'Changelog writer' } as Thread] })
    try {
      const origin: AgentOrigin = { kind: 'agent', from: { node: ME, thread: 'writer', run: 'r', title: 'Its title then' }, body: agent.body }
      await act(async () => root.render(createElement(UserMessage, { message: message('mine', LONG, origin) })))
      expect(host.querySelector('a.agent-message-link')?.textContent).toBe('Changelog writer')
      expect(host.textContent).toContain('on This computer')
    } finally {
      useComputersStore.setState(NO_COMPUTERS)
      useAppStore.setState({ activeThreadId: null, threads: [] })
    }
  })

  it('opens, with the group it is folded in, when find lands in it', async () => {
    await steers([message('f1', 'First.', agent), message('f2', LONG, agent)])
    expect([seen('f1'), seen('f2')]).toEqual([false, false])
    act(() => { text('f2').dispatchEvent(new Event(FIND_REVEAL_EVENT, { bubbles: true })) })
    expect(seen('f2')).toBe(true)
    // The other one keeps its own row, closed.
    expect(text('f1').closest('[hidden]')).not.toBeNull()
  })

  it('is taken to by its row while its text is hidden', async () => {
    await steers([message('g1', LONG, agent)])
    expect(messageElement(host, 'g1')?.closest('[hidden]')).toBeNull()
    expect(messageElement(host, 'g1')?.dataset.promptId).toBe('g1')
  })
})

it('leaves what the person sent as it is, beside agents\' messages', async () => {
  await steers([message('p1', LONG), message('a1', 'One.', agent), message('a2', 'Two.', agent), message('p2', 'Mine.')])
  expect([seen('p1'), seen('a1'), seen('a2'), seen('p2')]).toEqual([true, false, false, true])
  // Every message keeps the mark the prompt rail jumps to, in the order sent.
  expect([...host.querySelectorAll<HTMLElement>('[data-prompt-id]')].map((row) => row.dataset.promptId)).toEqual(['p1', 'a1', 'a2', 'p2'])
})

describe('automation run prompt', () => {
  it('collapses each run\'s prompt and leaves what the person wrote expanded, first or not', async () => {
    const said = (id: string, content: string, scheduled?: ChatMessage['scheduled']) =>
      ({ id, role: 'user', timestamp: '2026-12-23T23:00:00Z', content, ...(scheduled ? { scheduled } : {}) }) as ChatMessage
    const job = { jobId: 'job-1', jobName: 'Nightly cleanup' }
    const ui = mousseToUIMessages([said('human-1', 'Do this every night.'), said('auto-1', LONG, job), said('human-2', 'Thanks, also check staging.'), said('auto-2', LONG, job)])
    await act(async () => root.render(createElement('div', null, ...ui.map((shown) => createElement(UserMessage, { key: shown.id, message: shown })))))

    const collapsed = host.querySelectorAll('[data-testid="automation-prompt-row"]')
    expect(collapsed).toHaveLength(2)
    expect(['human-1', 'auto-1', 'human-2', 'auto-2'].map(seen)).toEqual([true, false, true, false])

    await act(async () => collapsed[1]!.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    expect(['auto-1', 'auto-2'].map(seen)).toEqual([false, true])
  })
})
