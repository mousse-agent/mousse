// @vitest-environment jsdom
/**
 * An agent of a thread that runs on another computer whose Mousse is too old to take an answer from here asks for a
 * secret: the card is on that computer, and the value is never typed or sent here. Where this computer's own card would
 * be, at the end of the turn, the chat says where to answer it, and the turn says it waits for a secret. Driven through
 * the chat with the transcript list it renders. (A computer that takes answers from here: `secretRequestCard.test.ts`.)
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell's own chrome is not part of this check: it renders the transcript it is given, and the composer.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { MessageList } = await import('../../src/renderer/chat/components/agent-elements/message-list')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return {
    MousseAgentChatShell: ({ messages, toolRenderers, status, composer }: Record<string, never>) =>
      create('div', null, create(MessageList, { messages, toolRenderers, status }), create(ComposerNoticeProvider, null, composer))
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = `${NODE}:thread-a`
const at = (n: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, n)).toISOString()

const prompt: ChatMessage = { id: 'u1', role: 'user', content: 'Publish the package', timestamp: at(0), turnId: 'run-1' }
const ask = (answered?: string): ChatMessage => ({
  id: 'call-1', role: 'system', kind: 'tool_call', content: '', timestamp: at(1),
  toolCall: {
    title: 'secret_request', summary: 'Asked for a secret', details: [],
    status: answered ? 'complete' : 'processing',
    toolName: 'mcp__mousse__secret_request',
    input: { label: 'npm token', reason: 'To publish the package' },
    ...(answered ? { response: answered } : {})
  }
} as ChatMessage)

let root: Root
let host: HTMLElement

/**
 * `window.mousse` where every read stays pending and every `on…` returns an unsubscribe; the thread's computer answers a
 * read of its cards as too old for them.
 */
function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (): unknown => new Proxy({}, { get: (_target, key) => typeof key !== 'string' ? undefined : key.startsWith('on') ? () => () => undefined : () => pending() })
  const platformRequest = {
    request: (method: string) => method === 'secrets.requests.list'
      ? Promise.reject(Object.assign(new Error('Update Mousse on Laptop to do this.'), { code: 'computer_outdated' }))
      : pending()
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({}, { get: (_target, key) => (key === 'platformRequest' ? platformRequest : typeof key === 'string' ? section() : undefined) })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function show(threadId: string, node: string | undefined, messages: ChatMessage[]): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [NODE]: { node: NODE, name: 'Laptop', online: true } }, devices: [] })
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false,
    activeThreadId: threadId,
    threads: [{ id: threadId, name: 'Publish', createdAt: at(0), updatedAt: at(0), startedAt: at(0), order: 0, ...(node ? { node } : {}) }] as never,
    messages: messages as never,
    turnStates: { [threadId]: { threadId, phase: 'tool_running', turnId: 'run-1', startedAt: at(0) } } as never
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

// The chat is a large module: it is loaded once, before the tests time anything.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

const elsewhere = () => host.querySelector<HTMLElement>('[data-testid="secret-request-elsewhere"]')

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  stubBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('a secret request of a thread on a computer too old to answer it from here', () => {
  it('says where to answer it at the end of the turn, with no field to type it into', async () => {
    await show(REMOTE, NODE, [prompt, ask()])
    expect(elsewhere()?.textContent).toBe('Asked for npm tokenAnswer it on Laptop.')
    expect(host.querySelector('.secret-request-card, input[type="password"]')).toBeNull()
    // The turn says what it waits for, as for a card of this computer.
    expect(host.textContent).toContain('Waiting for a secret')
  })

  it('goes once the request is answered there', async () => {
    await show(REMOTE, NODE, [prompt, ask('Stored. It is kept as NPM_TOKEN.')])
    expect(elsewhere()).toBeNull()
  })

  it('is not shown for a thread of this computer, whose card comes from this computer', async () => {
    await show('thread-a', undefined, [prompt, ask()])
    expect(elsewhere()).toBeNull()
  })
})
