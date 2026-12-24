// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingUserQuestions } from '../../src/shared/types'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', () => ({
  MousseAgentChatShell: ({ composer }: { composer: unknown }) => composer
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let pendingListeners: Array<(payload: PendingUserQuestions) => void>
let changedListeners: Array<(payload: { threadId?: string }) => void>
/** What the service says still waits in the thread. */
let waiting: PendingUserQuestions[]
let answerCalls: unknown[][]
let answerOutcome: () => Promise<unknown> = () => Promise.resolve({ ok: true })

/** `window.mousse` for the composer: question events are captured; any other call stays pending. */
function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = {
    orchestrator: section({
      onQuestionsPending: (listener: (payload: PendingUserQuestions) => void) => {
        pendingListeners.push(listener)
        return () => { pendingListeners = pendingListeners.filter((entry) => entry !== listener) }
      },
      onOpenQuestionsChanged: (listener: (payload: { threadId?: string }) => void) => {
        changedListeners.push(listener)
        return () => { changedListeners = changedListeners.filter((entry) => entry !== listener) }
      },
      pendingQuestions: () => Promise.resolve(waiting),
      answerQuestionsDetailed: (...args: unknown[]) => { answerCalls.push(args); return answerOutcome() },
      answerQuestions: (...args: unknown[]) => { answerCalls.push(args); return Promise.resolve(true) }
    }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const question = (requestId: string, threadId?: string): PendingUserQuestions => ({
  requestId,
  questions: [{ id: 'scope', prompt: 'Which area?', options: [{ id: 'ui', label: 'UI' }, { id: 'api', label: 'API' }] }],
  ...(threadId ? { threadId } : {})
})

async function ask(payload: PendingUserQuestions): Promise<void> {
  await act(async () => { for (const listener of pendingListeners) listener(payload) })
  // The card's open animation runs over two frames.
  await settle()
}

async function openThread(threadId: string): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  await act(async () => { useAppStore.setState({ activeThreadId: threadId }) })
  await settle()
}

const card = () => host.querySelector('.composer-question-modal')

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  pendingListeners = []
  changedListeners = []
  waiting = []
  answerCalls = []
  answerOutcome = () => Promise.resolve({ ok: true })
  stubBridge()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({ profileId: 'prf_test', profileReady: true, workspaceReady: true, activeThreadId: 'thread-a' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('a question card belongs to the thread that asked it', () => {
  it("does not answer the last thread's question with a message sent in the next one", async () => {
    await ask(question('req-a', 'thread-a'))
    await openThread('thread-b')
    const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setValue.call(input, 'API')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await settle()
    expect(answerCalls).toEqual([])
  })
})

describe('a question card after the window missed events', () => {
  /** The window catches up with the service (`orchestrator:openQuestionsChanged` with no thread). */
  const caughtUp = async () => {
    await act(async () => { for (const listener of changedListeners) listener({}) })
    // The card leaves over its closing animation.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)) })
    await settle()
  }

  it('goes away when its question was closed meanwhile', async () => {
    await ask(question('req-a', 'thread-a'))
    expect(card()).not.toBeNull()
    await caughtUp()
    expect(card()).toBeNull()
  })

  it('stays when its question still waits', async () => {
    waiting = [question('req-a', 'thread-a')]
    await ask(question('req-a', 'thread-a'))
    await caughtUp()
    expect(card()?.textContent).toContain('Which area?')
  })
})

describe('a question card whose answer has not gone through', () => {
  const press = async (label: string) => {
    const target = [...card()!.querySelectorAll('button')].find((button) => button.textContent?.includes(label))!
    await act(async () => target.click())
    await settle()
  }

  it('says Sending… on Submit, then calmly that it has not gone yet, and keeps the questions to answer again', async () => {
    let finish!: (outcome: unknown) => void
    answerOutcome = () => new Promise((resolve) => (finish = resolve))
    await ask(question('req-a', 'thread-a'))
    await press('UI')
    await press('Submit')
    expect(answerCalls).toHaveLength(1)
    const submit = [...card()!.querySelectorAll('button')].find((button) => button.textContent === 'Sending…')
    expect(submit?.disabled).toBe(true)
    await act(async () => finish({ ok: false, reason: 'not_sent', retrying: true, message: 'Desk is offline.' }))
    await settle()
    expect(card()?.querySelector('[role="status"]')?.textContent).toBe('Not sent yet: Desk is offline. Mousse keeps trying and sends it once.')
    expect(card()?.textContent).toContain('Which area?')
    answerOutcome = () => Promise.resolve({ ok: true })
    await press('Submit')
    expect(answerCalls).toHaveLength(2)
    // The card leaves over its closing animation.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)) })
    await settle()
    expect(card()).toBeNull()
  })
})
