// @vitest-environment jsdom
/**
 * A key in a thread's draft: one quiet "Looks like a key." line, never a block on Send. "Save as secret" keeps it for
 * that thread and leaves its name in the draft; sending it as is (button or plain Send) keeps the hint away in that
 * thread on this device, after a reload too.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell shows the composer only; this file is about what the composer offers and sends.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const SELF = 'nod_00000000000000000000000009'
const LAPTOP = { node: 'nod_00000000000000000000000001', name: 'Laptop' }
const MINI = { node: 'nod_00000000000000000000000002', name: 'Mini', offline: true as const }
const look = { colour: 'teal', accessory: 'cap' }
const BOTS = [
  { id: 'alpha', name: 'Alpha', description: 'Reviews pull requests.', look },
  { id: `${LAPTOP.node}:far`, name: 'Comet', description: 'Plans trips.', look, lives: LAPTOP },
  { id: `${MINI.node}:away`, name: 'Away', description: 'Sleeps.', look, lives: MINI }
]

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>
let request: ReturnType<typeof vi.fn>

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        if (key.startsWith('on')) return () => () => undefined
        return () => pending()
      }
    })
  const sections: Record<string, unknown> = {
    orchestrator: section(orchestrator),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    fileDrag: section({ pathOf: () => '' }),
    queue: section({ list: async () => [] }),
    platformRequest: section({ request })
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

const composer = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
const list = () => host.querySelector('#composer-command-suggestions')
/** The words a person reads in an element: the faces' drawings left out. */
const words = (element: Element | null | undefined) => {
  const copy = element?.cloneNode(true) as Element | undefined
  copy?.querySelectorAll('svg, canvas').forEach((drawing) => drawing.remove())
  return copy?.textContent
}
const rows = () => [...(list()?.querySelectorAll('[role="option"]') ?? [])].map(words)
async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text)
    composer().setSelectionRange(text.length, text.length)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function press(key: string): Promise<void> {
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  await settle(2)
}

// The chat's modules load once, before the first case: a cold load takes most of a case's time on a busy machine.
beforeAll(async () => {
  await import('../../src/renderer/components/OrchestratorChat')
}, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = () => undefined
  request = vi.fn(async (method: string) => (method === 'secrets.keepPasted' ? { name: 'OPENAI_API_KEY' } : { requests: [] }))
  for (const key of Object.keys(localStorage)) if (key.startsWith('mousse.keyHint.')) localStorage.removeItem(key)
  orchestrator = { isTurnActive: vi.fn(async () => false), sendToThread: vi.fn(() => new Promise(() => undefined)) }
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

/** Opens thread `thread-a` (on `node`, when another computer runs it) with the owner's bots listed. */
async function openThread(node?: string, thread = 'thread-a'): Promise<void> {
  stubBridge()
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const id = node ? `${node}:${thread}` : thread
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {},
    turnStates: { [id]: { phase: 'completed', turnId: 'run-1' } } as never,
    activeThreadId: id,
    threads: [{ id, name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0, ...(node ? { node } : {}) }] as never,
    messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }] as never
  })
  useBotsStore.setState({ bots: BOTS as never, loaded: true })
  useComputersStore.setState({ devices: [{ node: SELF, name: 'Desk', self: true }] } as never)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

/** What the thread was sent. */
const sent = () => ((orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls.at(-1) as [string, { content: string }] | undefined)?.[1].content
const hint = () => host.querySelector('.composer-key-hint')
const button = (name: string) => [...(hint()?.querySelectorAll('button') ?? [])].find((item) => item.textContent === name)
async function click(element: HTMLElement | undefined): Promise<void> {
  await act(async () => { element!.click() })
  await settle()
}
async function reload(thread = 'thread-a'): Promise<void> {
  act(() => root.unmount())
  root = createRoot(host)
  await openThread(undefined, thread)
}

const KEY = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'

describe('a key in a thread draft', () => {
  it.each(['Enter', 'Send as is'])('%s sends the key as is at once, and the hint stays away in that thread after a reload', async (how) => {
    await openThread()
    await type(`use ${KEY}`)
    if (how === 'Enter') await press('Enter')
    else await click(button('Send as is'))
    await settle()
    expect(sent()).toBe(`use ${KEY}`)
    await reload()
    await type(`again ${KEY}`)
    expect(hint()).toBeNull()
    // Another thread still gets it.
    await reload('thread-b')
    await type(`again ${KEY}`)
    expect(hint()).not.toBeNull()
    expect(JSON.stringify({ ...localStorage })).not.toContain(KEY)
  })

  it('Save as secret keeps it for this thread and leaves its name in the draft', async () => {
    await openThread()
    await type(`use ${KEY} please`)
    await click(button('Save as secret'))
    expect(request).toHaveBeenCalledWith('secrets.keepPasted', { threadId: 'thread-a', value: KEY, keep: 'day' })
    expect(composer().value).toBe('use the secret OPENAI_API_KEY please')
    expect(hint()).toBeNull()
    await press('Enter')
    await settle()
    expect(sent()).toBe('use the secret OPENAI_API_KEY please')
  })

  it('an edit made while the save runs is kept', async () => {
    let answer!: (reply: { name: string }) => void
    request.mockImplementation((method: string) => (method === 'secrets.keepPasted' ? new Promise((resolve) => { answer = resolve }) : Promise.resolve({ requests: [] })))
    await openThread()
    await type(`use ${KEY}`)
    await click(button('Save as secret'))
    await type(`now use ${KEY} twice`)
    await act(async () => answer({ name: 'OPENAI_API_KEY' }))
    await settle()
    expect(composer().value).toBe('now use the secret OPENAI_API_KEY twice')
  })

  it('a refused save says so without repeating the key, and Send still works', async () => {
    request.mockImplementation(async (method: string) => { if (method === 'secrets.keepPasted') throw new Error(`bad ${KEY}`); return { requests: [] } })
    await openThread()
    await type(KEY)
    await click(button('Save as secret'))
    expect(hint()!.textContent).toContain("Couldn't save it.")
    expect(hint()!.textContent).not.toContain(KEY)
    await press('Enter')
    await settle()
    expect(sent()).toBe(KEY)
  })

  it('disables Send as is and does not silence the hint when sending is blocked', async () => {
    await openThread()
    await type(`use ${KEY}`)
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.setState({ workspaceReady: false }))
    await settle()
    const sendAsIs = button('Send as is') as HTMLButtonElement
    const saveAsSecret = button('Save as secret') as HTMLButtonElement
    expect(sendAsIs.disabled).toBe(true)
    expect(saveAsSecret.disabled).toBe(false)
    await click(sendAsIs)
    await press('Enter')
    expect(sent()).toBeUndefined()
    expect(hint()).not.toBeNull()
    expect(Object.keys(localStorage).some((key) => key.startsWith('mousse.keyHint.'))).toBe(false)
    await act(async () => useAppStore.setState({ workspaceReady: true }))
    await settle()
    expect((button('Send as is') as HTMLButtonElement).disabled).toBe(false)
    expect(hint()).not.toBeNull()
  })
})
