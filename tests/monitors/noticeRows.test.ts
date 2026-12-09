/**
 * A monitor's notice and another agent's note in the transcript (issue #1605): the daemon attaches what each reports to
 * the wake message, and the transcript draws one quiet row per notice that opens in place on the words, never the
 * notice text as a message from the person.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { UIMessage } from 'ai'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { BackgroundNotice, OpenableNoticeRow } from '../../src/renderer/chat/components/agent-elements/tools/SubagentNotice'
import { collapseBackgroundRepeats } from '../../src/renderer/chat/adapters/nativeSubagents'
import { SubagentCardsContext } from '../../src/renderer/chat/components/agent-elements/tools/subagent-cards-context'
import { collapseMonitorRepeats, collapseThreadRepeats, isMonitorOnlyNotice, monitorNoticeLine, noticeItemThread, noticeOutcome } from '../../src/renderer/chat/adapters/subagentNotice'
import { planWakeNotice } from '../../src/mms/run/delegation/notice'
import type { AgentNotePayload, InboxRecord, MonitorEventPayload, ThreadWakePayload } from '../../src/mms/run/types'
import type { SubagentNoticeItem } from '../../src/shared/subagents'

const row = (payload: unknown): InboxRecord => ({ inboxId: 'i1', threadId: 'parent', kind: 'reconcile_notice', payload }) as unknown as InboxRecord
const monitorEvent = (patch: Partial<MonitorEventPayload> = {}): MonitorEventPayload => ({
  kind: 'monitor_event', monitorId: 'mon-1', monitorKind: 'command', description: 'Build log', events: ['step 1 ok', 'step 2 ok'], attention: 'needed', ...patch
})
const note: AgentNotePayload = { kind: 'agent_note', senderThreadId: 'child-1', senderRunId: 'r1', senderTitle: 'Reviewer', senderAccess: 'agent', from: 'subagent', text: 'I took the parser.', attention: 'needed' }

describe('the daemon attaches what the notice reports', () => {
  it('a monitor event and a note each become an item; the agent still reads the full notice text', () => {
    const planned = planWakeNotice([row(monitorEvent({ droppedEvents: 2, end: { reason: 'exit', code: 3 } })), row(note)])
    expect(planned.items).toEqual([
      { delegationId: 'mon-1', childThreadId: 'parent', title: 'Build log', runStatus: 'monitor', fullyShown: true, event: 'monitor', monitor: { kind: 'command', lines: ['step 1 ok', 'step 2 ok'], dropped: 2, end: { reason: 'exit', code: 3 } } },
      { delegationId: '', childThreadId: 'child-1', title: 'Reviewer', runStatus: 'note', fullyShown: true, event: 'note', note: { from: 'subagent', text: 'I took the parser.' } }
    ])
    expect(planned.text).toContain('<mousse_notice kind="monitor_event"')
    expect(planned.text).toContain('<mousse_notice kind="agent_note"')
  })
})

describe('the row', () => {
  const item = (monitor: SubagentNoticeItem['monitor'], title: string | null = 'Build log'): SubagentNoticeItem =>
    ({ delegationId: 'mon-1', childThreadId: 't', title, runStatus: 'monitor', fullyShown: true, event: 'monitor', monitor })

  it.each([
    [{ kind: 'command', lines: ['a', 'b', 'c'] }, 'Monitor “Build log”', '3 new lines', 'done'],
    [{ kind: 'command', lines: ['a'], dropped: 4 }, 'Monitor “Build log”', '5 new lines', 'done'],
    [{ kind: 'command', lines: ['done'], end: { reason: 'exit', code: 0 } }, 'Monitor “Build log”', '1 new line · finished', 'done'],
    [{ kind: 'background', lines: [], end: { reason: 'exit', code: 2 } }, 'Command “Build log”', 'exited with code 2', 'failed'],
    [{ kind: 'command', lines: [], end: { reason: 'timeout', minutes: 10 } }, 'Monitor “Build log”', 'timed out after 10 min', 'stopped'],
    [{ kind: 'url', lines: [], end: { reason: 'chatty', limit: 'x' } }, 'Monitor “Build log”', 'stopped: too much output', 'failed'],
    [{ kind: 'command', lines: [], end: { reason: 'stopped' } }, 'Monitor “Build log”', 'stopped by you', 'stopped'],
    [{ kind: 'keep_working', lines: [], end: { reason: 'timeout', minutes: 30 } }, 'Waiting “Build log”', 'timed out after 30 min', 'stopped'],
    [{ kind: 'command', lines: [], end: { reason: 'restart' } }, 'Monitor “Build log”', 'ended when Mousse restarted', 'stopped']
  ] as const)('%j reads as %s: %s', (monitor, name, detail, tone) => {
    expect(monitorNoticeLine(item(monitor as SubagentNoticeItem['monitor']))).toEqual({ name, detail, tone })
  })

  it('opens in place on the lines and a command\'s last output; closed, it shows only its line', () => {
    const background = item({ kind: 'background', lines: [], end: { reason: 'exit', code: 1 }, tail: '1 test failed\n' })
    const closed = renderToStaticMarkup(createElement(OpenableNoticeRow, { item: background }))
    expect(closed).toContain('aria-expanded="false"')
    expect(closed).not.toContain('1 test failed')
    const open = renderToStaticMarkup(createElement(OpenableNoticeRow, { item: background, initiallyOpen: true }))
    expect(open).toContain('<pre class="subagent-notice-words" data-kind="monitor">1 test failed</pre>')
    // An end with nothing to show cannot be opened.
    expect(renderToStaticMarkup(createElement(OpenableNoticeRow, { item: item({ kind: 'command', lines: [], end: { reason: 'restart' } }) }))).toContain('disabled')
  })
})

describe('the transcript', () => {
  const message = (id: string, role: 'user' | 'assistant', parts: unknown[], metadata?: unknown): UIMessage =>
    ({ id, role, parts, createdAt: '2026-11-20T12:00:00.000Z', metadata }) as unknown as UIMessage
  const render = (messages: UIMessage[]) =>
    renderToStaticMarkup(createElement(SubagentCardsContext.Provider, { value: new Map() }, createElement(MessageList, { messages, status: 'ready' })))

  it('draws a monitor\'s notice and a note as quiet rows, not as something the user wrote', () => {
    const planned = planWakeNotice([row(monitorEvent()), row(note)])
    const html = render([
      message('wake', 'user', [{ type: 'text', text: planned.text }], { subagentNotice: planned.items }),
      message('a1', 'assistant', [{ type: 'text', text: 'Noted.' }])
    ])
    expect(html).toContain('Monitor “Build log”')
    expect(html).toContain('2 new lines')
    expect(html).toContain('Subagent “Reviewer”')
    expect(html).toContain('sent a note')
    expect(html).not.toContain('mousse_notice')
    expect(html).not.toContain('chat-user-bubble')
    expect(html).toContain('Noted.')
  })

  it('a note an older build saved from a sender no longer listed (a relayed correction) still names a sender', () => {
    const legacy = { ...note, from: 'person', senderTitle: 'Planner' } as unknown as AgentNotePayload
    const planned = planWakeNotice([row(legacy)])
    expect(planned.text).toContain('Another thread "Planner"')
    const html = render([message('wake', 'user', [{ type: 'text', text: planned.text }], { subagentNotice: planned.items })])
    expect(html).toContain('Agent “Planner”')
    expect(`${planned.text}${html}`).not.toContain('undefined')
  })

  it('draws a due wake-up as a quiet row that opens on its brief', () => {
    const wake: ThreadWakePayload = { kind: 'thread_wake', wakeId: 'wake-1', label: 'Following up · acme/app#12 · checks passed', brief: 'Merge it if green.', text: '<mousse_notice kind="thread_wake">\nA wake-up you set is due.\n</mousse_notice>', attention: 'needed' }
    const timed: ThreadWakePayload = { ...wake, wakeId: 'wake-2', label: 'Following up', brief: 'Check the nightly.' }
    const planned = planWakeNotice([row(wake), row(timed)])
    const html = render([message('wake', 'user', [{ type: 'text', text: planned.text }], { subagentNotice: planned.items })])
    expect(html).toContain('Wake-up')
    expect(html).toContain('acme/app#12 · checks passed')
    expect(html).toContain('>due<')
    expect(html).not.toContain('mousse_notice')
    expect(html).not.toContain('chat-user-bubble')
    const open = renderToStaticMarkup(createElement(OpenableNoticeRow, { item: planned.items[0]!, initiallyOpen: true }))
    expect(open).toContain('<div class="subagent-notice-words" data-kind="note">Merge it if green.</div>')
  })
})

describe('commands in a finished turn', () => {
  const command = (id: string, title: string, end: NonNullable<SubagentNoticeItem['monitor']>['end'], tail?: string): SubagentNoticeItem =>
    ({ delegationId: id, childThreadId: 'parent', title, runStatus: 'monitor', fullyShown: true, event: 'monitor', monitor: { kind: 'background', lines: [], end, ...(tail ? { tail } : {}) } })
  const message = (id: string, role: 'user' | 'assistant', parts: unknown[], metadata?: unknown): UIMessage =>
    ({ id, role, parts, createdAt: '2026-11-20T12:00:00.000Z', metadata }) as unknown as UIMessage
  const render = (messages: UIMessage[]) =>
    renderToStaticMarkup(createElement(SubagentCardsContext.Provider, { value: new Map() }, createElement(MessageList, { messages, status: 'ready' })))
  const nightly = (n: number) => command(`watch-${n}`, 'Watch nightly run 46414566262', { reason: 'exit', code: 0 }, `run ${n} ok`)

  it('a notice is monitor-only when every item is a monitor event', () => {
    expect(isMonitorOnlyNotice([nightly(1)])).toBe(true)
    expect(isMonitorOnlyNotice([nightly(1), { delegationId: 'd', childThreadId: 'c', title: 'Reviewer', runStatus: 'completed', fullyShown: true }])).toBe(false)
    expect(isMonitorOnlyNotice([])).toBe(false)
  })

  it('identical rows collapse into the last one with a count; different ones stay', () => {
    const restart = command('npm', 'npm ci, build helper', { reason: 'restart' })
    const collapsed = collapseMonitorRepeats([[nightly(1)], null, [nightly(2), restart], [nightly(3)]])
    expect(collapsed[0]).toEqual([])
    expect(collapsed[1]).toBeNull()
    expect(collapsed[2]).toEqual([restart])
    expect(collapsed[3]).toEqual([{ ...nightly(3), repeats: 3 }])
  })

  it('a notice that also reports a subagent is left as it is', () => {
    const result: SubagentNoticeItem = { delegationId: 'd', childThreadId: 'c', title: 'Reviewer', runStatus: 'completed', fullyShown: true }
    expect(collapseMonitorRepeats([[nightly(1), result], [nightly(2)]])).toEqual([[nightly(1), result], [{ ...nightly(2) }]])
  })

  it('a subagent that reported several times shows once: its latest report, counting only the reports that said the same; notes and monitors stay', () => {
    const asked: SubagentNoticeItem = { delegationId: 'd', childThreadId: 'c', title: 'Reviewer', runStatus: 'running', event: 'question', requestId: 'q1', fullyShown: true }
    const done: SubagentNoticeItem = { delegationId: 'd', childThreadId: 'c', title: 'Reviewer', runStatus: 'completed', fullyShown: true }
    const other: SubagentNoticeItem = { delegationId: 'e', childThreadId: 'e', title: 'Docs', runStatus: 'completed', fullyShown: true }
    const note: SubagentNoticeItem = { delegationId: 'n', childThreadId: 'c', title: 'Reviewer', runStatus: 'completed', event: 'note', note: { from: 'subagent', text: 'hi' }, fullyShown: true }
    const verb = (item: SubagentNoticeItem) => noticeOutcome(item).verb
    // Asked, then finished: one row that says it finished, not "finished ×2".
    expect(collapseThreadRepeats([[asked], [note], [other, done], null, [nightly(1)]], noticeItemThread, verb))
      .toEqual([[], [note], [other, done], null, [nightly(1)]])
    // Finished twice around a question: "finished ×2".
    expect(collapseThreadRepeats([[done], [asked], [done]], noticeItemThread, verb)).toEqual([[], [], [{ ...done, repeats: 2 }]])
  })

  it('fold behind "Worked for" instead of piling up above the answer, one row per command with its count', () => {
    const notices = [1, 2, 3, 4].map((n) => message(`n${n}`, 'user', [{ type: 'text', text: '<mousse_notice kind="monitor_event" />' }], { subagentNotice: [nightly(n)] }))
    const html = render([
      message('u1', 'user', [{ type: 'text', text: 'Ship it' }]),
      message('a1', 'assistant', [{ type: 'tool-Bash', toolCallId: 'c1', state: 'output-available', input: { command: 'gh run watch' }, output: 'ok' }], { endedAt: Date.parse('2026-11-20T12:10:00.000Z') }),
      ...notices,
      message('a2', 'assistant', [{ type: 'text', text: 'Nightly is green.' }], { endedAt: Date.parse('2026-11-20T12:20:00.000Z') })
    ])
    expect(html).toContain('Nightly is green.')
    expect(html).toContain('Worked for')
    // Closed, the fold mounts nothing of the work: no command rows above the answer.
    expect(html).not.toContain('Command “Watch nightly run 46414566262”')
  })

  it('opened, the commands read as one row with a count', () => {
    const row = renderToStaticMarkup(createElement(OpenableNoticeRow, { item: { ...nightly(4), repeats: 10 } }))
    expect(row).toContain('Command “Watch nightly run 46414566262”')
    expect(row).toContain('finished')
    expect(row).toContain('×10')
    expect(row).toContain('aria-label="10 times"')
  })
})

describe("the provider's own background commands", () => {
  const message = (id: string, role: 'user' | 'assistant', parts: unknown[], metadata?: unknown): UIMessage =>
    ({ id, role, parts, createdAt: '2026-11-20T12:00:00.000Z', metadata }) as unknown as UIMessage
  const render = (messages: UIMessage[]) =>
    renderToStaticMarkup(createElement(SubagentCardsContext.Provider, { value: new Map() }, createElement(MessageList, { messages, status: 'ready' })))
  const watch = (n: number) => ({ taskId: `task-${n}`, description: 'node watch-run.mjs 48122175338' })

  it('identical rows collapse into the last one with a count; different ones stay', () => {
    const build = { taskId: 'build', description: 'npm run build' }
    const collapsed = collapseBackgroundRepeats([[watch(1)], null, [watch(2), build], [watch(3)]])
    expect(collapsed[0]).toEqual([])
    expect(collapsed[1]).toBeNull()
    expect(collapsed[2]).toEqual([build])
    expect(collapsed[3]).toEqual([{ ...watch(3), repeats: 3 }])
  })

  it('fold behind "Worked for" instead of piling up above the answer', () => {
    const html = render([
      message('u1', 'user', [{ type: 'text', text: 'Ship it' }]),
      message('a1', 'assistant', [{ type: 'tool-Bash', toolCallId: 'c1', state: 'output-available', input: { command: 'node watch-run.mjs' }, output: 'ok' }], { endedAt: Date.parse('2026-11-20T12:10:00.000Z') }),
      ...[1, 2, 3].map((n) => message(`b${n}`, 'assistant', [], { backgroundNotice: [watch(n)] })),
      message('a2', 'assistant', [{ type: 'text', text: 'Nightly is green.' }], { endedAt: Date.parse('2026-11-20T12:20:00.000Z') })
    ])
    expect(html).toContain('Nightly is green.')
    expect(html).toContain('Worked for')
    expect(html).not.toContain('node watch-run.mjs 48122175338')
  })

  it('opened, the commands read as one row with a count', () => {
    const row = renderToStaticMarkup(createElement(BackgroundNotice, { items: [{ ...watch(3), repeats: 12 }] }))
    expect(row).toContain('node watch-run.mjs 48122175338')
    expect(row).toContain('finished')
    expect(row).toContain('×12')
    expect(row).toContain('aria-label="12 times"')
  })
})
