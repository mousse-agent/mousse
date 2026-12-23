// @vitest-environment jsdom
import type { UIMessage } from 'ai'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { PermissionRequestContext } from '../../src/renderer/chat/components/agent-elements/tools/permission-request'
import { isCommandRegistered, runCommand } from '../../src/renderer/commands/commandRegistry'
import { APPROVAL_OFFLINE_REASON, ApprovalNotice } from '../../src/renderer/components/ApprovalNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource } from '../../src/renderer/components/ComposerNotice'
import { SERVICE_LOST_TITLE, ServiceLostNotice } from '../../src/renderer/components/ServiceLostNotice'
import { describeAnswerOutcome } from '../../src/renderer/components/ComposerQuestionModal'
import { usePermissionRequests } from '../../src/renderer/hooks/usePermissionRequests'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useChatNavigationStore } from '../../src/renderer/stores/chatNavigationStore'
import type { PendingUserQuestions, QuestionAnswerOutcome, ThreadApprovalRequest } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-11-05T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const PROMPT = 'Allow Claude Code to run a command (Bash)?\n{"command":"npm test","description":"Run the tests"}'

const user = (id: string, seconds: number, text: string): UIMessage =>
  ({ id, role: 'user', createdAt: at(seconds), parts: [{ type: 'text', text }] }) as unknown as UIMessage
const command = (id: string, seconds: number): UIMessage =>
  ({ id, role: 'assistant', createdAt: at(seconds), parts: [{ type: 'tool-Bash', toolCallId: id, state: 'input-available', input: { command: 'npm test' } }] }) as unknown as UIMessage
const base = [user('u1', 0, 'Test it'), command('c1', 1)]

const pending = (requestId: string): PendingUserQuestions => ({
  requestId,
  threadId: 't1',
  questions: [{
    id: 'permission',
    prompt: PROMPT,
    options: [
      { id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' },
      { id: 'reject', label: 'Reject', decision: 'reject' }
    ]
  }],
  approval: { answerPath: 'live' }
})
const saved = (requestId: string, seconds: number): ThreadApprovalRequest => ({
  requestId,
  action: 'command',
  prompt: PROMPT,
  status: 'pending',
  createdAt: at(seconds)
})

type Listener<T> = (payload: T) => void
function mockDaemon() {
  const listeners = { pending: [] as Listener<PendingUserQuestions>[] }
  const answered: Array<[string, unknown]> = []
  let settle: ((outcome: QuestionAnswerOutcome) => void) | null = null
  const orchestrator = {
    onQuestionsPending: (cb: Listener<PendingUserQuestions>) => {
      listeners.pending.push(cb)
      return () => undefined
    },
    onQuestionsCleared: () => () => undefined,
    approvalRequests: vi.fn(async () => [saved('r1', 2)]),
    answerQuestionsDetailed: vi.fn((requestId: string, answers: unknown) => {
      answered.push([requestId, answers])
      return new Promise<QuestionAnswerOutcome>((resolve) => { settle = resolve })
    })
  }
  ;(window as { mousse?: unknown }).mousse = { orchestrator }
  return {
    answered,
    ask: (payload: PendingUserQuestions) => act(async () => listeners.pending.forEach((cb) => cb(payload))),
    settle: (outcome: QuestionAnswerOutcome = { ok: true }) => act(async () => settle?.(outcome))
  }
}

/** Stands in for the browser's observer: the test says when the row is on screen. */
const observers: Array<{ callback: (entries: unknown[]) => void; target: Element | null }> = []
class FakeIntersectionObserver {
  entry: { callback: (entries: unknown[]) => void; target: Element | null }
  constructor(callback: (entries: unknown[]) => void) {
    this.entry = { callback, target: null }
    observers.push(this.entry)
  }
  observe(target: Element) { this.entry.target = target }
  unobserve(target: Element) { if (this.entry.target === target) this.entry.target = null }
  disconnect() { this.entry.target = null }
}
const setRowInView = (visible: boolean) => act(async () => {
  for (const observer of observers) {
    if (observer.target) observer.callback([{ isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }])
  }
})

function Chat({ hasText = false, error = false, serviceLost = false, onReconnect = () => undefined }: {
  hasText?: boolean
  error?: boolean
  serviceLost?: boolean
  onReconnect?: () => void
}) {
  const requests = usePermissionRequests('t1', () => undefined, describeAnswerOutcome)
  const shown = requests.place(base)
  const current = requests.current
  return createElement(ComposerNoticeProvider, null,
    createElement(PermissionRequestContext.Provider, { value: requests.controls },
      createElement(MessageList, { messages: shown, status: 'streaming' })),
    createElement('div', { className: 'chat-input-area' },
      createElement(ComposerNoticeSlot),
      createElement('textarea', { className: 'composer-input', defaultValue: hasText ? 'Use pnpm' : '' })),
    createElement(ComposerNoticeSource, { notice: error ? { tone: 'error', title: 'Could not send' } : null }),
    createElement(ServiceLostNotice, { lost: serviceLost, onReconnect, onDismiss: () => undefined }),
    createElement(ApprovalNotice, {
      request: current,
      composerHasText: hasText,
      placed: Boolean(current && shown.some((message) => message.id === `permission:${current.requestId}`)),
      isShown: () => true,
      serviceLost
    }))
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIntersectionObserver
  observers.length = 0
  useAppStore.setState({ activeThreadId: 't1', shortcuts: {}, appInfo: { platform: 'win32', repoRoot: '', llmProvider: '' } })
  useChatNavigationStore.setState({ message: null, pendingRequest: null })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete (window as { mousse?: unknown }).mousse
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
})

const notice = () => host.querySelector('.composer-notice')
const lines = () => [...host.querySelectorAll<HTMLElement>('.composer-notice')]
const approvalLine = () => host.querySelector('.composer-notice[aria-label="Waiting approval"]')
const noticeButton = (name: string) => [...(approvalLine()?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
  .find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)
const rowButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.permission-request-actions button')]
const rowAnswer = () => host.querySelector('.permission-request-answer')?.textContent

async function waiting(hasText = false, error = false) {
  const daemon = mockDaemon()
  await act(async () => root.render(createElement(Chat, { hasText, error })))
  await daemon.ask(pending('r1'))
  return daemon
}

describe('a waiting approval above the composer', () => {
  it('with the background service lost: its own line on top, the approval below with Deny and Approve waiting', async () => {
    const daemon = await waiting()
    await setRowInView(false)
    const onReconnect = vi.fn()
    await act(async () => root.render(createElement(Chat, { error: true, serviceLost: true, onReconnect })))
    const [top, below] = lines()
    expect(lines()).toHaveLength(2)
    expect(top.getAttribute('aria-label')).toBe(SERVICE_LOST_TITLE)
    expect(top.getAttribute('data-tone')).toBe('error')
    expect(below).toBe(approvalLine())
    expect(below.querySelector('.composer-notice-title')!.textContent).toBe('Approval')
    // The approval line itself says nothing about the service.
    expect(below.textContent).not.toMatch(/service|connection/i)
    expect(noticeButton('Deny')!.getAttribute('aria-disabled')).toBe('true')
    expect(noticeButton('Approve')!.getAttribute('aria-disabled')).toBe('true')
    expect(noticeButton('Approve')!.title).toBe(APPROVAL_OFFLINE_REASON)
    expect(noticeButton('Deny')!.title).toBe(APPROVAL_OFFLINE_REASON)
    expect(APPROVAL_OFFLINE_REASON).toBe("Can't answer until Mousse's background service reconnects")
    await act(async () => noticeButton('Approve')!.click())
    expect(runCommand('approval.allow', 'key')).toBe(false)
    expect(daemon.answered).toEqual([])
    await act(async () => top.querySelector<HTMLButtonElement>('button[aria-label="Reconnect"]')!.click())
    expect(onReconnect).toHaveBeenCalledTimes(1)

    // Reconnected: the top line goes and the approval answers again.
    await act(async () => root.render(createElement(Chat)))
    expect(lines()).toEqual([approvalLine()])
    expect(noticeButton('Approve')!.getAttribute('aria-disabled')).toBeNull()
    expect(noticeButton('Approve')!.title).toBe('Approve (Ctrl+Enter)')
    await act(async () => noticeButton('Approve')!.click())
    expect(daemon.answered).toEqual([['r1', { permission: 'allow' }]])
  })

  it('says that the message waits for it while the box has text, even with the row in view', async () => {
    await waiting(true)
    await setRowInView(true)
    expect(notice()!.querySelector('.composer-notice-title')!.textContent).toBe('Your message waits for this')
  })

  it('answers once, whichever of the row and the notice is pressed', async () => {
    const daemon = await waiting()
    await act(async () => noticeButton('Approve')!.click())
    expect(daemon.answered).toEqual([['r1', { permission: 'allow' }]])
    // While the answer settles, the row waits and the notice ignores presses.
    expect(rowButtons().every((button) => button.disabled)).toBe(true)
    expect(noticeButton('Deny')!.getAttribute('aria-disabled')).toBe('true')
    expect(noticeButton('Approve')!.getAttribute('aria-busy')).toBe('true')
    await act(async () => noticeButton('Deny')!.click())
    await act(async () => rowButtons()[0]!.click())
    expect(isCommandRegistered('approval.deny')).toBe(false)
    expect(daemon.answered).toHaveLength(1)
    await daemon.settle()
    expect(rowAnswer()).toBe('Approved')
    expect(notice()).toBeNull()
  })

  it('does not approve with a second Ctrl+Enter right after a steer, only once that moment has passed', async () => {
    const { markSteerKey } = await import('../../src/renderer/lib/steerKey')
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      const daemon = await waiting()
      markSteerKey()
      // The same chord pressed again (the steer cleared the composer): it must not answer the request.
      expect(runCommand('approval.allow', 'key')).toBe(false)
      expect(daemon.answered).toEqual([])
      now.mockReturnValue(1_000_000 + 5_000)
      expect(runCommand('approval.allow', 'key')).toBe(true)
      expect(daemon.answered).toEqual([['r1', { permission: 'allow' }]])
    } finally {
      now.mockRestore()
    }
  })
})
