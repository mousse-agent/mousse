// @vitest-environment jsdom
/**
 * `@` in an agent thread's composer tags the owner's bots, as a bot's chat does: this computer's and those of their
 * other computers (each saying which, and whether it is offline). A pick leaves the bot's chip, and the message the
 * thread gets carries the bot's tag with the id that names it on the thread's own computer.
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
    queue: section({ list: async () => [] })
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
async function openThread(node?: string): Promise<void> {
  stubBridge()
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const id = node ? `${node}:thread-a` : 'thread-a'
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {},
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

describe('@ in an agent thread', () => {
  it('lists the owner\'s bots, with the computer of each one elsewhere and whether it is offline', async () => {
    await openThread()
    await type('ask @')
    expect(list()?.getAttribute('aria-label')).toBe('Bots to tag')
    expect(rows()).toEqual(['AlphaReviews pull requests.', 'CometLaptop · Plans trips.', 'AwayMini · offline · Sleeps.'])
    await type('ask @com')
    expect(rows()).toEqual(['CometLaptop · Plans trips.'])
  })

  it.each([
    { name: 'Alpha', tag: '[@Alpha](mousse://bot/alpha)' },
    { name: 'Comet', tag: `[@Comet](mousse://bot/${LAPTOP.node}:far)` }
  ])('a pick of $name leaves its chip, and the thread gets its exact tag', async ({ name, tag }) => {
    await openThread()
    await type(`ask @${name}`)
    await press('Enter')
    expect(list()).toBeNull()
    expect([...composer().parentElement!.parentElement!.querySelectorAll('.composer-bot-chip')].map((chip) => words(chip)?.replace(/[^\w]/g, ''))).toEqual([name])
    await type(`${composer().value}to look`)
    await press('Enter')
    await settle()
    expect(sent()).toBe(`ask ${tag} to look`)
  })

  it('in a thread on another computer, this computer\'s bots go by this computer\'s node and that computer\'s keep their own id', async () => {
    await openThread(LAPTOP.node)
    await type('ask @Alpha')
    await press('Enter')
    await type(`${composer().value}and @Comet`)
    await press('Enter')
    await type(`${composer().value}now`)
    await press('Enter')
    await settle()
    expect(sent()).toBe(`ask [@Alpha](mousse://bot/${SELF}:alpha) and [@Comet](mousse://bot/${LAPTOP.node}:far) now`)
  })
})
