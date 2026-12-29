// @vitest-environment jsdom
/**
 * Clicking the folded reply count ("· 💬 N") on a finished turn opens only the hidden text replies,
 * leaving tools, thoughts, and settled subagent cards collapsed. "Worked for …" still opens the full
 * trace. Single-answer contract (Read Aloud / Reply / turnAnswer) and wake-notice collapsing stay intact.
 *
 * Inputs covered:
 * - finished turn with thinking, tools, pure-text hidden reply, trailing tool, final answer
 * - mixed assistant message containing both text and inline tool call (replies-only must hide the tool)
 * - finished turn with zero folded replies (no reply-count button rendered)
 * - multi-wake turn: closed collapses all wakes; replies-only keeps wakes with only tools between them collapsed
 * - steered turn (two parts): toggling replies on part 0 does not touch part 1
 * - mode transitions: closed -> replies -> all -> replies -> closed, and closed -> all -> closed
 * - persistence across unmount/remount via threadOpenMemory(threadId)
 */
import type { UIMessage } from 'ai'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { SubagentCardsContext } from '../../src/renderer/chat/components/agent-elements/tools/subagent-cards-context'
import { forgetThreadOpenMemory } from '../../src/renderer/chat/components/agent-elements/thread-open-memory'
import { turnAnswer, turnSections } from '../../src/renderer/chat/components/agent-elements/utils/assistant-blocks'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-12-21T08:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()

const user = (id: string, seconds: number, text: string): UIMessage =>
  ({ id, role: 'user', createdAt: at(seconds), parts: [{ type: 'text', text }] }) as unknown as UIMessage

const reply = (id: string, seconds: number, text: string): UIMessage =>
  ({ id, role: 'assistant', createdAt: at(seconds), parts: [{ type: 'text', text }] }) as unknown as UIMessage

const thought = (id: string, seconds: number, text: string): UIMessage =>
  ({
    id,
    role: 'assistant',
    createdAt: at(seconds),
    parts: [{ type: 'tool-Thinking', toolCallId: `think-${id}`, state: 'output-available', input: { text }, output: text }],
  }) as unknown as UIMessage

const tool = (id: string, seconds: number, command: string): UIMessage =>
  ({
    id,
    role: 'assistant',
    createdAt: at(seconds),
    parts: [{ type: 'tool-Bash', toolCallId: `bash-${id}`, state: 'output-available', input: { command }, output: 'ok' }],
  }) as unknown as UIMessage

const mixedReply = (id: string, seconds: number, text: string, command: string): UIMessage =>
  ({
    id,
    role: 'assistant',
    createdAt: at(seconds),
    parts: [
      { type: 'text', text },
      { type: 'tool-Bash', toolCallId: `mixed-${id}`, state: 'output-available', input: { command }, output: 'ok' },
    ],
  }) as unknown as UIMessage

const wakeNotice = (id: string, seconds: number, label: string): UIMessage =>
  ({
    id,
    role: 'assistant',
    createdAt: at(seconds),
    parts: [{ type: 'text', text: label }],
    metadata: {
      subagentNotice: [
        { event: 'wake', delegationId: `wake-${id}`, childThreadId: 'self', runStatus: 'completed', title: label, summary: label },
      ],
    },
  }) as unknown as UIMessage

const steer = (id: string, seconds: number, text: string): UIMessage =>
  ({
    id,
    role: 'assistant',
    createdAt: at(seconds),
    parts: [{ type: 'text', text }],
    metadata: { steerGroup: [user(id, seconds, text)] },
  }) as unknown as UIMessage

let host: HTMLDivElement
let root: Root
const realMatchMedia = window.matchMedia
const realResizeObserver = globalThis.ResizeObserver
const usedThreads: string[] = []

beforeEach(() => {
  // Reduced motion so Collapse opens and closes synchronously without timers.
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  setReplyPacing(false)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.matchMedia = realMatchMedia
  globalThis.ResizeObserver = realResizeObserver
  setReplyPacing(true)
  if (usedThreads.length > 0) forgetThreadOpenMemory(usedThreads.splice(0))
})

function renderList(messages: UIMessage[], threadId?: string) {
  if (threadId) usedThreads.push(threadId)
  act(() => {
    root.render(createElement(MessageList, { messages, status: 'ready', threadId }))
  })
}

const workButtons = () => [...host.querySelectorAll<HTMLButtonElement>('button.turn-work-toggle')]
const replyButtons = () => [...host.querySelectorAll<HTMLButtonElement>('button.turn-work-replies-toggle')]

describe('folded replies toggle', () => {
  it("keeps an automation's draft in view once its turn has ended, and folds the other work", () => {
    const draft = {
      id: 'd', role: 'assistant', createdAt: at(3),
      parts: [{ type: 'tool-mcp__mousse__automation_draft_save', toolCallId: 'draft-1', state: 'output-available', input: { name: 'Round-up' }, output: '{"draftId":"d1"}' }]
    } as unknown as UIMessage
    const toolRenderers = { automation_draft_save: () => createElement('p', { 'data-testid': 'draft' }, 'Round-up') }
    act(() => {
      root.render(createElement(MessageList, { messages: [user('u', 0, 'Every Friday…'), tool('t', 1, 'ls'), draft, reply('r', 5, 'Here it is.')], status: 'ready', toolRenderers }))
    })
    expect(host.querySelector('[data-testid="draft"]')?.textContent).toBe('Round-up')
    expect(workButtons()).toHaveLength(1)
    expect(workButtons()[0]!.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens only hidden text replies on click, keeps tools and thoughts collapsed, and transitions cleanly with Worked for', () => {
    const messages: UIMessage[] = [
      user('u1', 0, 'Explain QUIC upload and ping Foundation'),
      thought('th1', 1, 'THINKING_SECRET_TRACE'),
      tool('t1', 2, 'rg quic_upload'),
      reply('r1', 3, 'EARLY_FULL_ANSWER_BODY'),
      tool('t2', 4, 'thread_send foundation'),
      reply('r2', 5, 'FINAL_STATUS_CLOSER'),
    ]
    renderList(messages, 'thread-folded-basic')

    const workBtn = workButtons()[0]!
    const repliesBtn = replyButtons()[0]
    expect(workBtn).toBeTruthy()
    expect(repliesBtn, 'expected a separate button for the folded reply count').toBeTruthy()
    expect(workBtn.getAttribute('aria-expanded')).toBe('false')
    expect(repliesBtn!.getAttribute('aria-expanded')).toBe('false')

    // Closed: only final answer is visible.
    expect(host.textContent).toContain('FINAL_STATUS_CLOSER')
    expect(host.textContent).not.toContain('EARLY_FULL_ANSWER_BODY')
    expect(host.textContent).not.toContain('rg quic_upload')
    expect(host.textContent).not.toContain('thread_send foundation')

    // Click · 💬 1 -> replies-only: early reply shows, tools and thoughts stay hidden.
    act(() => repliesBtn!.click())
    expect(repliesBtn!.getAttribute('aria-expanded')).toBe('true')
    expect(workBtn.getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).toContain('EARLY_FULL_ANSWER_BODY')
    expect(host.textContent).toContain('FINAL_STATUS_CLOSER')
    expect(host.textContent).not.toContain('rg quic_upload')
    expect(host.textContent).not.toContain('thread_send foundation')
    expect(host.textContent).not.toContain('THINKING_SECRET_TRACE')

    // Single-answer contract: Read Aloud key stays strictly on the final assistant reply.
    const readAloudNodes = [...host.querySelectorAll<HTMLElement>('[data-mousse="assistant-message"] [data-read-aloud-key]')]
    expect(readAloudNodes.map((el) => el.dataset.messageId)).toEqual(['r2'])
    expect(turnAnswer(messages.slice(1) as never)).toEqual({ id: 'r2', text: 'FINAL_STATUS_CLOSER' })

    // Click Worked for -> full trace: tools and thoughts appear alongside the reply.
    act(() => workBtn.click())
    expect(workBtn.getAttribute('aria-expanded')).toBe('true')
    expect(repliesBtn!.getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).toContain('EARLY_FULL_ANSWER_BODY')
    expect(host.textContent).toContain('THINKING_SECRET_TRACE')
    expect(host.textContent).toContain('thread_send foundation')

    // Click · 💬 1 from full trace -> narrows back to replies-only.
    act(() => repliesBtn!.click())
    expect(repliesBtn!.getAttribute('aria-expanded')).toBe('true')
    expect(workBtn.getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).toContain('EARLY_FULL_ANSWER_BODY')
    expect(host.textContent).not.toContain('THINKING_SECRET_TRACE')
    expect(host.textContent).not.toContain('thread_send foundation')

    // Click · 💬 1 again -> closes completely.
    act(() => repliesBtn!.click())
    expect(repliesBtn!.getAttribute('aria-expanded')).toBe('false')
    expect(workBtn.getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).not.toContain('EARLY_FULL_ANSWER_BODY')
    expect(host.textContent).toContain('FINAL_STATUS_CLOSER')
  })

  it('hides inline tool calls inside a mixed text+tool folded reply when only replies are open', () => {
    const messages: UIMessage[] = [
      user('u1', 0, 'Check and send'),
      mixedReply('m1', 1, 'MIXED_REPLY_TEXT', 'inline_secret_cmd'),
      reply('r2', 2, 'DONE_CLOSER'),
    ]
    renderList(messages, 'thread-folded-mixed')

    const workBtn = workButtons()[0]!
    const repliesBtn = replyButtons()[0]!
    expect(repliesBtn).toBeTruthy()

    // Replies-only shows the text of m1 but hides its inline tool call.
    act(() => repliesBtn.click())
    expect(host.textContent).toContain('MIXED_REPLY_TEXT')
    expect(host.textContent).not.toContain('inline_secret_cmd')

    // Full trace shows both the text and the inline tool call.
    act(() => workBtn.click())
    expect(host.textContent).toContain('MIXED_REPLY_TEXT')
    expect(host.textContent).toContain('inline_secret_cmd')
  })

  it('renders no reply-count toggle when a turn folds only tools and no earlier replies', () => {
    const messages: UIMessage[] = [
      user('u1', 0, 'Run checks'),
      tool('t1', 1, 'npm test'),
      reply('r1', 2, 'ALL_GREEN'),
    ]
    renderList(messages, 'thread-folded-tools-only')

    expect(workButtons()).toHaveLength(1)
    expect(replyButtons()).toHaveLength(0)
  })

  it('keeps wake-notice collapsing intact when closed and across tool-only gaps in replies-only mode', () => {
    const messages: UIMessage[] = [
      user('u1', 0, 'Watch the build'),
      wakeNotice('w1', 1, 'Wake 1'),
      tool('t1', 2, 'check_ci_1'),
      wakeNotice('w2', 3, 'Wake 2'),
      reply('r1', 4, 'MID_WAKE_UPDATE'),
      tool('t2', 5, 'check_ci_2'),
      wakeNotice('w3', 6, 'Wake 3'),
      reply('r2', 7, 'BUILD_PASSED'),
    ]
    renderList(messages, 'thread-folded-wakes')

    // Closed: all 3 wake notices collapse into one grouped row.
    const wakeGroupNames = () =>
      [...host.querySelectorAll<HTMLElement>('details.wake-notice-group > summary .subagent-notice-name')].map((el) => el.textContent)
    expect(wakeGroupNames()).toEqual(['3 wake-ups'])
    expect(host.textContent).not.toContain('MID_WAKE_UPDATE')

    // Replies-only: w1+w2 stay collapsed as one group (only tool t1 between them); r1 shows; tools stay hidden.
    const repliesBtn = replyButtons()[0]!
    act(() => repliesBtn.click())
    expect(host.textContent).toContain('MID_WAKE_UPDATE')
    expect(host.textContent).not.toContain('check_ci_1')
    expect(host.textContent).not.toContain('check_ci_2')
    expect(wakeGroupNames()).toEqual(['2 wake-ups'])

    // Closing replies collapses all 3 wakes back into one group.
    act(() => repliesBtn.click())
    expect(wakeGroupNames()).toEqual(['3 wake-ups'])
    expect(host.textContent).not.toContain('MID_WAKE_UPDATE')
  })

  it('toggles steered turn parts independently and preserves replies-only mode across remount', () => {
    const messages: UIMessage[] = [
      user('u1', 0, 'First task'),
      tool('t0', 1, 'cmd_part0'),
      reply('r0a', 2, 'PART0_HIDDEN_REPLY'),
      reply('r0b', 3, 'PART0_FINAL'),
      steer('s1', 4, 'Also check part 1'),
      tool('t1', 5, 'cmd_part1'),
      reply('r1a', 6, 'PART1_HIDDEN_REPLY'),
      reply('r1b', 7, 'PART1_FINAL'),
    ]
    renderList(messages, 'thread-folded-steered')

    const rButtons = replyButtons()
    expect(rButtons).toHaveLength(2)

    // Open replies on part 0 only.
    act(() => rButtons[0]!.click())
    expect(host.textContent).toContain('PART0_HIDDEN_REPLY')
    expect(host.textContent).not.toContain('cmd_part0')
    expect(host.textContent).not.toContain('PART1_HIDDEN_REPLY')
    expect(host.textContent).not.toContain('cmd_part1')

    // Remount with the same threadId: part 0 stays in replies-only mode.
    act(() => root.unmount())
    root = createRoot(host)
    renderList(messages, 'thread-folded-steered')
    expect(replyButtons()[0]!.getAttribute('aria-expanded')).toBe('true')
    expect(workButtons()[0]!.getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).toContain('PART0_HIDDEN_REPLY')
    expect(host.textContent).not.toContain('cmd_part0')
    expect(host.textContent).not.toContain('PART1_HIDDEN_REPLY')
  })
})

describe('compactions in a finished turn', () => {
  const compaction = (id: string, seconds: number, text: string, state: { compacting?: true; compactionManual?: true; compactionKept?: 'failed' } = {}): UIMessage =>
    ({ id, role: 'assistant', createdAt: at(seconds), parts: [{ type: 'text', text }], metadata: { compaction: true, ...state } }) as unknown as UIMessage
  const shown = (...texts: string[]) => texts.filter((text) => host.textContent!.includes(text))
  /** The given texts in the order the page has them. */
  const order = (...texts: string[]) => shown(...texts).sort((a, b) => host.textContent!.indexOf(a) - host.textContent!.indexOf(b))

  it('folds what the agent compacted by itself into the work, each part its own, in the order it happened', () => {
    renderList([
      user('u1', 0, 'Move the store'),
      reply('r1', 1, 'READING_FIRST'),
      compaction('c1', 2, 'COMPACTED_ONE'),
      reply('r2', 3, 'PART0_ANSWER'),
      steer('s1', 4, 'Also the tests'),
      compaction('c2', 5, 'FULL_HISTORY_KEPT', { compactionKept: 'failed' }),
      reply('r3', 6, 'PART1_ANSWER'),
    ], 'thread-compaction-fold')
    const all = ['READING_FIRST', 'COMPACTED_ONE', 'PART0_ANSWER', 'FULL_HISTORY_KEPT', 'PART1_ANSWER']
    expect(order(...all)).toEqual(['PART0_ANSWER', 'PART1_ANSWER'])
    // It is no reply: the count names the one the first part hides, and the second part has none.
    expect(replyButtons().map((button) => button.textContent)).toEqual([expect.stringContaining('1')])
    // The second part's only work is its compaction: its line still opens it.
    expect(workButtons()).toHaveLength(2)
    for (const button of workButtons()) act(() => button.click())
    expect(order(...all)).toEqual(all)
  })

  it('keeps one made before later work in front of that work when the answer moves below it', () => {
    renderList([
      user('u1', 0, 'Move the store'),
      reply('r1', 1, 'ONLY_REPLY'),
      compaction('c1', 2, 'COMPACTED_ONE'),
      tool('t1', 3, 'cmd_after'),
      compaction('c2', 4, 'COMPACTED_LAST'),
    ], 'thread-compaction-order')
    expect(shown('COMPACTED_ONE', 'COMPACTED_LAST')).toEqual([])
    act(() => workButtons()[0]!.click())
    expect(order('ONLY_REPLY', 'COMPACTED_ONE', 'cmd_after', 'COMPACTED_LAST')).toEqual(['COMPACTED_ONE', 'cmd_after', 'ONLY_REPLY', 'COMPACTED_LAST'])
  })

  it('folds it in a stopped turn too', () => {
    renderList([
      user('u1', 0, 'Move the store'),
      tool('t1', 1, 'cmd_before'),
      compaction('c1', 2, 'COMPACTED_ONE'),
      { id: 'end', role: 'system', createdAt: at(3), parts: [{ type: 'text', text: 'Stopped' }], metadata: { turnEnd: { cause: 'user' } } } as unknown as UIMessage,
    ], 'thread-compaction-stopped')
    expect(workButtons()[0]!.textContent).toContain('Stopped')
    expect(shown('COMPACTED_ONE')).toEqual([])
    act(() => workButtons()[0]!.click())
    expect(order('cmd_before', 'COMPACTED_ONE')).toEqual(['cmd_before', 'COMPACTED_ONE'])
  })

  it('leaves one that runs, or that a person started, in view', () => {
    renderList([
      user('u1', 0, 'Move the store'),
      tool('t1', 1, 'cmd_before'),
      reply('r1', 2, 'THE_ANSWER'),
      compaction('c1', 9000, 'BY_THE_PERSON', { compactionManual: true }),
      compaction('c2', 9001, '', { compacting: true }),
    ], 'thread-compaction-kept')
    expect(order('cmd_before', 'THE_ANSWER', 'BY_THE_PERSON', 'Compacting context…')).toEqual(['THE_ANSWER', 'BY_THE_PERSON', 'Compacting context…'])
  })
})

describe('a woken thread keeps what it said', () => {
  const inRun = (run: string, message: UIMessage): UIMessage => ({ ...message, turnId: run }) as UIMessage
  const answers = (count: number, text: (n: number) => string = (n) => `Answer ${n}.`) =>
    Array.from({ length: count }, (_, i) => [
      inRun(`run-${i}`, tool(`t${i}`, i * 60 + 1, `step ${i}`)),
      inRun(`run-${i}`, reply(`r${i}`, i * 60 + 5, text(i)))
    ]).flat()
  const shown = () => [...host.querySelectorAll('.turn-work')].map((line) => line.textContent)

  it.each<[string, UIMessage[], number[]]>([
    ['one run', answers(1), [0, 0]],
    ['two runs', answers(2), [0, 0, 1, 1]],
    ['an older answer joins the next one in view', answers(6), [2, 2, 2, 2, 2, 2, 3, 3, 4, 4, 5, 5]],
    ['an older answer with a picture keeps its place', answers(6, (n) => (n === 0 ? '![Design](/tmp/a.png)' : `Answer ${n}.`)), [0, 0, 2, 2, 2, 2, 3, 3, 4, 4, 5, 5]],
    ['a run that says nothing stays with the answer before it', [...answers(1), inRun('quiet', tool('q', 90, 'check')), inRun('last', reply('l', 120, 'Done.'))], [0, 0, 0, 2]],
    ['a steered message and the run it starts are one section', [...answers(1), steer('s', 70, 'Also this'), inRun('next', reply('n', 80, 'Done.'))], [0, 0, 1, 1]],
    ['rows saved without their run', [tool('a', 1, 'x'), reply('b', 2, 'One.'), reply('c', 3, 'Two.')], [0, 0, 0]]
  ])('%s', (_name, messages, sections) => {
    expect(turnSections(messages)).toEqual(sections)
  })

  it('shows each answer under a line with the time its run worked, not the time between runs', () => {
    renderList([user('u', 0, 'Go'), ...answers(2)])
    expect(shown()).toEqual(['Worked for 5s', 'Continued for 4s'])
    expect(host.textContent).toContain('Answer 0.')
    expect(host.textContent).toContain('Answer 1.')
  })

  const cutOff = (run: string, seconds: number, cause: string): UIMessage =>
    inRun(run, { id: `end-${run}`, role: 'system', createdAt: at(seconds), parts: [], metadata: { turnEnd: { cause } } } as unknown as UIMessage)
  const done = (message: UIMessage, seconds: number): UIMessage => ({ ...message, completedAt: at(seconds) }) as unknown as UIMessage
  const go = inRun('run-0', user('u', 0, 'Go'))

  it.each<[string, UIMessage[], RegExp[]]>([
    // Mousse was off from the last message on.
    ['a restart, when a later run went on', [...answers(1), cutOff('run-0', 40, 'daemon_restart'), ...answers(2).slice(2)], [/^Interrupted after 5s/, /^Continued for 4s$/]],
    // The run worked until the Stop.
    ['a Stop, when a later run went on', [...answers(1), cutOff('run-0', 40, 'user'), ...answers(2).slice(2)], [/^Stopped after 40s/, /^Continued for 4s$/]],
    ['a restart whose line was written after the next prompt', [...answers(2), user('next', 90, 'And now?'), reply('n', 95, 'Now this.'), cutOff('run-1', 100, 'daemon_restart')], [/^Worked for 5s$/, /^Interrupted after 4s/, /^Worked for 5s$/]],
    ['a restart before the prompt had an answer', [cutOff('run-0', 40, 'daemon_restart'), ...answers(3).slice(2)], [/^Interrupted after 4s/, /^Continued for 4s$/]],
    ['a crash, which saves what was written without its run', [reply('r0', 5, 'Answer 0.'), cutOff('run-0', 40, 'crash'), ...answers(2).slice(2)], [/^Interrupted after 5s/, /^Continued for 4s$/]],
    ['two Stops', [...answers(1), cutOff('run-0', 40, 'user'), ...answers(2).slice(2), cutOff('run-1', 90, 'user')], [/^Stopped after 40s/, /^Stopped after 29s/]],
    ['a restart before many answers', [cutOff('run-0', 40, 'daemon_restart'), ...answers(6).slice(2)], [/^Interrupted after 8s/, /^Continued for 4s$/, /^Continued for 4s$/, /^Continued for 4s$/]],
    ['a Stop of a run that wrote nothing', [...answers(1), cutOff('run-1', 90, 'user')], [/^Stopped after 5s/]],
    ['a Stop of a run whose messages were saved without it', [...answers(1), tool('x', 60, 'check'), cutOff('run-1', 90, 'user')], [/^Stopped after 1m 30s/]]
  ])('says which answer was cut off, and how long it worked: %s', (_name, messages, lines) => {
    renderList([go, ...messages])
    expect(shown()).toEqual(lines.map((line) => expect.stringMatching(line)))
  })

  it('counts the time until the Stop of a turn it saw run', () => {
    const messages = [go, done(reply('r', 4, 'Answer.'), 5)]
    act(() => { root.render(createElement(MessageList, { messages, status: 'streaming' })) })
    renderList([...messages, cutOff('run-0', 40, 'user')])
    expect(shown()).toEqual([expect.stringMatching(/^Stopped after 40s/)])
  })

  it('puts the work above a finished answer when an earlier run was cut off', () => {
    renderList([go, cutOff('run-0', 40, 'daemon_restart'), inRun('run-1', reply('r', 604, 'All done.')), inRun('run-1', tool('t', 605, 'last step'))])
    act(() => workButtons()[0]!.click())
    expect(host.textContent).toMatch(/last step.*All done\./)
  })

  it.each<[string, UIMessage[], string[]]>([
    ['files handed over with no words', [inRun('run-1', tool('t', 60, 'pack')), inRun('run-1', { id: 'f', role: 'assistant', createdAt: at(62), parts: [{ type: 'data-handed-files', data: { files: [] } }] } as unknown as UIMessage)], ['Worked for 5s', 'Continued for 2s']],
    ['a call made after its answer began', [inRun('run-1', done(reply('r', 60, 'Answer 1.'), 64)), inRun('run-1', done(tool('t', 61, 'step'), 62))], ['Worked for 5s', 'Continued for 4s']],
    ['a compaction between two runs', [{ id: 'c', role: 'assistant', createdAt: at(3600), parts: [{ type: 'text', text: 'Compacted' }], metadata: { compaction: true, compactionManual: true } } as unknown as UIMessage, inRun('run-1', tool('t', 3700, 'step')), inRun('run-1', reply('r', 3704, 'Answer 1.'))], ['Worked for 5s', 'Continued for 4s']]
  ])('has one line per answer with its own time: %s', (_name, messages, lines) => {
    renderList([go, ...answers(1), ...messages])
    expect(shown()).toEqual(lines)
  })

  it.each(['streaming', 'ready'] as const)('draws a turn whose only row is a result that its card shows (%s)', (status) => {
    const result = { ...reply('n', 30, 'Done'), metadata: { subagentNotice: [{ delegationId: 'task-1', childThreadId: 'child', runStatus: 'completed', title: 'Review', summary: 'Done' }] } } as unknown as UIMessage
    const cards = new Map([['call', { toolCallId: 'call', delegationId: 'task-1', childThreadId: 'child' }]]) as never
    act(() => {
      root.render(createElement(SubagentCardsContext.Provider, { value: cards }, createElement(MessageList, { messages: [user('u', 0, 'And now?'), result], status })))
    })
    expect(host.textContent).toContain('And now?')
    expect(shown()).toHaveLength(1)
  })

  it('keeps a picture in view when the agent goes on working after it', () => {
    renderList([user('u', 0, 'Show me'), reply('p', 2, 'Now:\n\n![Now](https://example.com/now.png)'), reply('n', 3, 'Fixing it.'), tool('t', 4, 'fix'), reply('a', 6, 'Fixed.')])
    expect(host.textContent).toContain('Now:')
    expect(host.textContent).not.toContain('Fixing it.')
    expect(host.textContent).toContain('Fixed.')
  })
})
