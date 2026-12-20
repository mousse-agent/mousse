// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { TurnProgressContext, type TurnProgressState } from '../../src/renderer/chat/components/agent-elements/turn-progress'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'
import type { ChatMessage } from '../../src/shared/types'
import type { SubagentNoticeItem } from '../../src/shared/subagents'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const realMatchMedia = window.matchMedia
const realResizeObserver = globalThis.ResizeObserver

beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setReplyPacing(false)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.matchMedia = realMatchMedia
  globalThis.ResizeObserver = realResizeObserver
  setReplyPacing(true)
})

const at = (n: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, 0) + n * 1000).toISOString()

const noticeMsg = (id: string, n: number, items: SubagentNoticeItem[]): ChatMessage => ({
  id,
  role: 'user',
  content: '',
  timestamp: at(n),
  steered: true,
  subagentNotice: items
})

const commandItem = (id: string, title: string, code = 0): SubagentNoticeItem => ({
  delegationId: id,
  childThreadId: 'thread-1',
  title,
  runStatus: code === 0 ? 'completed' : 'failed',
  fullyShown: true,
  event: 'monitor',
  monitor: {
    kind: 'background',
    lines: [],
    dropped: 0,
    end: { reason: 'exit', code }
  }
})

const urlMonitorItem = (id: string, title: string): SubagentNoticeItem => ({
  delegationId: id,
  childThreadId: 'thread-1',
  title,
  runStatus: 'completed',
  fullyShown: true,
  event: 'monitor',
  monitor: {
    kind: 'command',
    lines: ['ready'],
    dropped: 0
  }
})

const wakeItem = (id: string, title: string): SubagentNoticeItem => ({
  delegationId: id,
  childThreadId: 'thread-1',
  title,
  runStatus: 'completed',
  fullyShown: true,
  event: 'wake',
  wake: { brief: 'check PR' }
})

const noteItem = (id: string, title: string, text: string): SubagentNoticeItem => ({
  delegationId: id,
  childThreadId: 'child-1',
  title,
  runStatus: 'completed',
  fullyShown: true,
  event: 'note',
  note: { from: 'subagent', text }
})

const STREAMING: TurnProgressState = { phase: 'thinking', step: { kind: 'reasoning' } }

function renderNotices(notices: ChatMessage[]) {
  const messages: ChatMessage[] = [
    { id: 'p-1', role: 'user', content: 'Start checks', timestamp: at(0), turnId: 'turn-1' },
    { id: 'a-1', role: 'assistant', content: 'Running checks.', timestamp: at(0), streaming: true },
    ...notices
  ]
  act(() => {
    root.render(
      createElement(
        TurnProgressContext.Provider,
        { value: STREAMING },
        createElement(MessageList, { messages: mousseToUIMessages(messages), status: 'streaming' })
      )
    )
  })
}

describe('NoticeGroup in MessageList', () => {
  it('collapses 2+ consecutive background commands behind one summary row', () => {
    renderNotices([
      noticeMsg('n-1', 1, [commandItem('m-1', 'wait 1', 0)]),
      noticeMsg('n-2', 2, [commandItem('m-2', 'wait 2', 0)])
    ])
    const group = host.querySelector<HTMLDetailsElement>('details.wake-notice-group')
    expect(group).not.toBeNull()
    expect(group!.querySelector('summary')?.textContent).toBe('2 commands finished')
    const rows = group!.querySelectorAll('.wake-notice-group-items .subagent-notice-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('wait 1')
    expect(rows[1]!.textContent).toContain('wait 2')
  })

  it('keeps a single background command notice uncollapsed', () => {
    renderNotices([noticeMsg('n-1', 1, [commandItem('m-1', 'wait 1', 0)])])
    expect(host.querySelector('details.wake-notice-group')).toBeNull()
    expect(host.textContent).toContain('wait 1')
  })

  it('reports failed commands in the collapsed summary', () => {
    renderNotices([
      noticeMsg('n-1', 1, [commandItem('m-1', 'wait 1', 0)]),
      noticeMsg('n-2', 2, [commandItem('m-2', 'wait 2', 1)])
    ])
    const group = host.querySelector<HTMLDetailsElement>('details.wake-notice-group')
    expect(group?.querySelector('summary')?.textContent).toBe('2 commands (1 failed)')
  })

  it('deduplicates identical command notices and sums repeats in group counts', () => {
    renderNotices([
      noticeMsg('n-1', 1, [commandItem('m-1', 'poll', 0)]),
      noticeMsg('n-2', 2, [commandItem('m-2', 'poll', 0)])
    ])
    // Exact duplicate collapses to one uncollapsed row with ×2.
    expect(host.querySelector('details.wake-notice-group')).toBeNull()
    expect(host.textContent).toContain('poll')
    expect(host.textContent).toContain('×2')

    renderNotices([
      noticeMsg('n-1', 1, [commandItem('m-1', 'poll', 0)]),
      noticeMsg('n-2', 2, [commandItem('m-2', 'poll', 0)]),
      noticeMsg('n-3', 3, [commandItem('m-3', 'build', 0)])
    ])
    const group = host.querySelector<HTMLDetailsElement>('details.wake-notice-group')
    expect(group?.querySelector('summary')?.textContent).toBe('3 commands finished')
    expect(group?.querySelectorAll('.wake-notice-group-items .subagent-notice-row')).toHaveLength(2)
  })

  it('uses monitor wording for mixed monitors and preserves wake/note groups', () => {
    renderNotices([
      noticeMsg('n-1', 1, [commandItem('m-1', 'build', 0)]),
      noticeMsg('n-2', 2, [urlMonitorItem('m-2', 'server')])
    ])
    expect(host.querySelector('details.wake-notice-group summary')?.textContent).toBe('2 monitor updates')

    renderNotices([
      noticeMsg('n-1', 1, [commandItem('m-1', 'build', 2)]),
      noticeMsg('n-2', 2, [urlMonitorItem('m-2', 'server')])
    ])
    expect(host.querySelector('details.wake-notice-group summary')?.textContent).toBe('2 monitors (1 failed)')

    renderNotices([
      noticeMsg('w-1', 1, [wakeItem('wk-1', 'Following up · acme/app#12 merged')]),
      noticeMsg('w-2', 2, [wakeItem('wk-2', 'Following up · acme/app#12 reviewed')])
    ])
    expect(host.querySelector('details.wake-notice-group summary')?.textContent).toBe('2 wake-ups across 1 PR')

    renderNotices([
      noticeMsg('nt-1', 1, [noteItem('no-1', 'Reviewer', 'First note')]),
      noticeMsg('nt-2', 2, [noteItem('no-2', 'Reviewer', 'Second note')])
    ])
    expect(host.querySelector('details.wake-notice-group summary')?.textContent).toBe('2 notes from Subagent “Reviewer”')
  })
})
