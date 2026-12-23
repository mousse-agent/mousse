// @vitest-environment jsdom
import type { UIMessage } from 'ai'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../src/renderer/chat/components/agent-elements/message-list'
import { PermissionRequestContext } from '../src/renderer/chat/components/agent-elements/tools/permission-request'
import { usePermissionRequests } from '../src/renderer/hooks/usePermissionRequests'
import { describeAnswerOutcome } from '../src/renderer/components/ComposerQuestionModal'
import type { PendingUserQuestions, QuestionAnswerOutcome, ThreadApprovalRequest } from '../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-10-29T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const PROMPT = 'Allow Claude Code to run a command (Bash)?\n{"command":"npm test","description":"Run the tests"}'

const user = (id: string, seconds: number, text: string): UIMessage =>
  ({ id, role: 'user', createdAt: at(seconds), parts: [{ type: 'text', text }] }) as unknown as UIMessage
const command = (id: string, seconds: number): UIMessage =>
  ({ id, role: 'assistant', createdAt: at(seconds), parts: [{ type: 'tool-Bash', toolCallId: id, state: 'input-available', input: { command: 'npm test' } }] }) as unknown as UIMessage

const pending = (requestId: string, options: PendingUserQuestions['questions'][number]['options'] = [
  { id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' },
  { id: 'allow_always', label: 'Always for this thread', decision: 'allow', scope: 'always' },
  { id: 'reject', label: 'Reject', decision: 'reject' }
]): PendingUserQuestions => ({
  requestId,
  threadId: 't1',
  questions: [{ id: 'permission', prompt: PROMPT, options }],
  approval: { answerPath: 'live' }
})
const saved = (requestId: string, seconds: number, extra: Partial<ThreadApprovalRequest> = {}): ThreadApprovalRequest => ({
  requestId,
  action: 'command',
  prompt: PROMPT,
  status: 'pending',
  createdAt: at(seconds),
  ...extra
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete (window as { mousse?: unknown }).mousse
})

const indicator = () => host.querySelector('.turn-work-label')?.textContent
const request = () => host.querySelector('[data-permission-request]')
const buttons = () => [...(request()?.querySelectorAll('.permission-request-actions button') ?? [])].map((button) => button.textContent)
const click = async (label: string) => {
  const button = [...host.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!
  await act(async () => button.click())
}

describe('answering through the daemon', () => {
  type Listener<T> = (payload: T) => void
  function mockDaemon() {
    const listeners = { pending: [] as Listener<PendingUserQuestions>[], cleared: [] as Listener<{ requestId: string; threadId?: string }>[] }
    let history: ThreadApprovalRequest[] = []
    const answered: Array<[string, unknown, unknown]> = []
    const orchestrator = {
      onQuestionsPending: (cb: Listener<PendingUserQuestions>) => {
        listeners.pending.push(cb)
        return () => undefined
      },
      onQuestionsCleared: (cb: Listener<{ requestId: string; threadId?: string }>) => {
        listeners.cleared.push(cb)
        return () => undefined
      },
      approvalRequests: vi.fn(async () => history),
      answerQuestionsDetailed: vi.fn(async (requestId: string, answers: unknown, threadId: unknown): Promise<QuestionAnswerOutcome> => {
        answered.push([requestId, answers, threadId])
        return { ok: true }
      })
    }
    ;(window as { mousse?: unknown }).mousse = { orchestrator }
    return {
      orchestrator,
      answered,
      setHistory: (next: ThreadApprovalRequest[]) => {
        history = next
      },
      ask: (payload: PendingUserQuestions) => act(async () => listeners.pending.forEach((cb) => cb(payload))),
      clear: (requestId: string) => act(async () => listeners.cleared.forEach((cb) => cb({ requestId, threadId: 't1' })))
    }
  }

  function Chat({ messages, onRefused }: { messages: UIMessage[]; onRefused: (text: string) => void }) {
    const requests = usePermissionRequests('t1', onRefused, describeAnswerOutcome)
    return createElement(PermissionRequestContext.Provider, { value: requests.controls },
      createElement(MessageList, { messages: requests.place(messages), status: 'streaming' }))
  }
  const base = [user('u1', 0, 'Test it'), command('c1', 1)]

  it('records the answer: Approve answers the request and the row shows it', async () => {
    const daemon = mockDaemon()
    await act(async () => root.render(createElement(Chat, { messages: base, onRefused: () => undefined })))
    daemon.setHistory([saved('r1', 2)])
    await daemon.ask(pending('r1'))
    expect(buttons()).toEqual(['Deny', 'Always for this thread', 'Approve'])
    await click('Approve')
    expect(daemon.answered).toEqual([['r1', { permission: 'allow' }, 't1']])
    expect(buttons()).toEqual([])
    expect(request()!.querySelector('.permission-request-answer')!.textContent).toBe('Approved')
    // The daemon's saved answer replaces the one given here.
    daemon.setHistory([saved('r1', 2, { status: 'answered', decision: 'allow', scope: 'once', answeredBy: { kind: 'user', via: 'gui' } })])
    await daemon.clear('r1')
    expect(request()!.querySelector('.permission-request-answer')!.textContent).toBe('Approved')
    expect(indicator()).toMatch(/^Working · /)
  })

  it('says Sending… while the answer is on its way, then calmly that it has not gone yet, and stays answerable', async () => {
    const daemon = mockDaemon()
    let finish!: (outcome: unknown) => void
    daemon.orchestrator.answerQuestionsDetailed.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    await act(async () => root.render(createElement(Chat, { messages: base, onRefused: () => undefined })))
    daemon.setHistory([saved('r1', 2)])
    await daemon.ask(pending('r1'))
    await click('Approve')
    expect(request()!.querySelector('[role="status"]')?.textContent).toBe('Sending…')
    await act(async () => finish({ ok: false, reason: 'not_sent', retrying: true, message: 'Desk is offline.' }))
    expect(request()!.querySelector('[role="status"]')?.textContent).toBe('Not sent yet: Desk is offline. Mousse keeps trying and sends it once.')
    expect(request()!.querySelector('[role="alert"]')).toBeNull()
    expect(buttons()).toEqual(['Deny', 'Always for this thread', 'Approve'])
    // Clicked again, it goes this time: the row shows the answer.
    await click('Approve')
    expect(request()!.querySelector('.permission-request-answer')!.textContent).toBe('Approved')
  })

  it('says why when the answer failed, and keeps the request answerable', async () => {
    const daemon = mockDaemon()
    daemon.orchestrator.answerQuestionsDetailed.mockResolvedValueOnce({ ok: false, reason: 'failed', message: 'You can only answer your own threads.' })
    await act(async () => root.render(createElement(Chat, { messages: base, onRefused: () => undefined })))
    await daemon.ask(pending('r1'))
    await click('Deny')
    expect(request()!.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t send your answer: You can only answer your own threads. Try again.')
    expect(buttons()).toEqual(['Deny', 'Always for this thread', 'Approve'])
  })
})
