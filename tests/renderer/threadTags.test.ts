// @vitest-environment jsdom
/**
 * `#` in a thread's composer lists the owner's threads on every computer by title: the ones the window lists at once,
 * then what the title search of every computer finds (archived threads too), with the computers it did not reach named
 * under the rows. A pick leaves the thread's chip, and the message carries its link with the thread's computer. A
 * thread the chat may not point at is greyed with the reason. The real chat and composer; the bridge is a stub.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: (props: { composer: never; children?: never }) => create(ComposerNoticeProvider, null, props.children, props.composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let sendToThread: ReturnType<typeof vi.fn>
let search: ReturnType<typeof vi.fn>

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown => new Proxy(overrides, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (key in target) return target[key]
      if (key.startsWith('on')) return () => () => {}
      return () => pending()
    }
  })
  const sections: Record<string, unknown> = {
    orchestrator: section({ sendToThread, isTurnActive: async () => false }),
    threads: section({ search }),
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

async function settle(ms = 0): Promise<void> {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  if (ms) await act(async () => { await new Promise((done) => setTimeout(done, ms)) })
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
}

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString()

async function mount(activeThreadId = 'thread-a'): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const base = { createdAt: at(0), startedAt: at(0), order: 0 }
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false,
    activeThreadId, composerDrafts: {}, composerReferences: {},
    projects: [{ id: 'p1', name: 'mousse', path: 'C:\\code\\mousse', createdAt: at(0), order: 0 }] as never,
    threads: [
      { ...base, id: 'thread-a', name: 'Today', updatedAt: at(1) },
      { ...base, id: 'thread-b', name: 'Pair with IP: helper protocol', projectId: 'p1', updatedAt: at(50) },
      { ...base, id: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm:t1', node: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm', name: 'Pairing code screen copy', updatedAt: at(40) },
      { ...base, id: 'thread-old', name: 'Pairing v1', projectId: 'p1', archivedAt: at(5), updatedAt: at(30) },
      { ...base, id: 'nod_nnnnnnnnnnnnnnnnnnnnnnnnnn:t2', node: 'nod_nnnnnnnnnnnnnnnnnnnnnnnnnn', name: 'Pair test on the laptop', offline: true, updatedAt: at(20) },
      { ...base, id: 'thread-p', name: 'Pairing notes (private)', localOnly: true, updatedAt: at(10) }
    ] as never,
    messages: [] as never
  })
  const device = (node: string, name: string, self = false) => ({ node, name, caps: ['read', 'chat'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self, revoked: false, state: 'open' })
  useComputersStore.setState({
    loaded: true,
    routed: true,
    byNode: { nod_mmmmmmmmmmmmmmmmmmmmmmmmmm: { node: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm', name: 'Mac mini', online: true }, nod_nnnnnnnnnnnnnnnnnnnnnnnnnn: { node: 'nod_nnnnnnnnnnnnnnnnnnnnnnnnnn', name: 'Laptop', online: false } },
    devices: [device('nod_pppppppppppppppppppppppppp', 'PC', true), device('nod_mmmmmmmmmmmmmmmmmmmmmmmmmm', 'Mac mini'), device('nod_nnnnnnnnnnnnnnnnnnnnnnnnnn', 'Laptop')]
  } as never)
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const box = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
const list = () => host.querySelector('[role="listbox"][aria-label="Threads to tag"]')
const rows = () => [...host.querySelectorAll('[role="listbox"][aria-label="Threads to tag"] [role="option"]')].map((row) => ({
  name: row.querySelector('.composer-command-suggestion-name')?.textContent,
  detail: row.querySelector('.composer-command-suggestion-description')?.textContent,
  disabled: row.getAttribute('aria-disabled') === 'true'
}))
const footer = () => list()?.querySelector('.composer-mention-footer')?.textContent ?? null
const chips = () => [...host.querySelectorAll('.composer-thread-chip')].map((chip) => chip.textContent?.replace(/[\s\p{Cf}]+/gu, ' ').trim())

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text)
    box().setSelectionRange(text.length, text.length)
    box().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text.slice(-1) }))
  })
}

async function key(name: string): Promise<void> {
  await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
  await settle()
}

async function send(): Promise<string> {
  await key('Enter')
  return (sendToThread.mock.calls.at(-1)?.[1] as { content: string }).content
}

beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = () => undefined
  sendToThread = vi.fn(async () => ({ message: '', actions: [] }))
  // This computer and the Mac mini answer; the laptop is offline. A thread already listed comes back once.
  search = vi.fn(async () => ({
    results: [
      { threadId: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm:t1', node: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm', threadName: 'Pairing code screen copy', matchType: 'thread' },
      { threadId: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm:t9', node: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm', threadName: 'Pairing over QR (old)', projectName: 'mousse', matchType: 'thread', archived: true },
      { threadId: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm:t8', node: 'nod_mmmmmmmmmmmmmmmmmmmmmmmmmm', threadName: 'Anything', matchType: 'message', snippet: 'pair' }
    ],
    skipped: [{ node: 'nod_nnnnnnnnnnnnnnnnnnnnnnnnnn', name: 'Laptop', reason: 'offline' }]
  }))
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

describe('# in a thread\'s composer', () => {
  it('lists the owner\'s threads on every computer by title, with their computer and state, and names the computer not searched', async () => {
    await mount()
    await type('Compare with #pair')
    // At once, from the threads the window lists: newest first, the private one greyed with why.
    expect(rows().map((row) => row.name)).toEqual([
      'Pair with IP: helper protocol', 'Pairing code screen copy', 'Pairing v1', 'Pair test on the laptop', 'Pairing notes (private)'
    ])
    expect(rows().at(-1)).toMatchObject({ disabled: true })
    await settle(200)
    expect(search).toHaveBeenCalledWith('pair', expect.any(Number), { titlesOnly: true })
    expect(rows()).toEqual([
      { name: 'Pair with IP: helper protocol', detail: 'mousse', disabled: false },
      { name: 'Pairing code screen copy', detail: 'Mac mini', disabled: false },
      { name: 'Pairing v1', detail: 'mousse · Archived', disabled: false },
      { name: 'Pair test on the laptop', detail: 'Laptop · offline', disabled: false },
      // Found by the title search on the Mac mini, after the listed ones.
      { name: 'Pairing over QR (old)', detail: 'mousse · Mac mini · Archived', disabled: false },
      // One this chat can't point at comes last, greyed with why.
      { name: 'Pairing notes (private)', detail: 'Private · only a private thread can tag it', disabled: true }
    ])
    expect(footer()).toBe('Not searched: Laptop (offline)')
  })

  it('Enter picks the highlighted thread: its chip in place of #query, sent as its link with this computer named', async () => {
    await mount()
    await type('Compare with #pair')
    await key('Enter')
    expect(list()).toBeNull()
    expect(chips()).toEqual(['Pair with IP: helper protocol'])
    expect(await send()).toBe('Compare with mousse://thread/nod_pppppppppppppppppppppppppp:thread-b')
  })

  it('a thread found on another computer goes as its link with that computer; a greyed row is never picked', async () => {
    await mount()
    await type('Compare with #pair')
    await settle(200)
    const options = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Threads to tag"] [role="option"]')]
    await act(async () => { options()[5]!.click() })
    expect(chips()).toEqual([])
    await act(async () => { options()[4]!.click() })
    await settle()
    expect(chips()).toEqual(['Pairing over QR (old) · Mac mini'])
    expect(await send()).toBe('Compare with mousse://thread/nod_mmmmmmmmmmmmmmmmmmmmmmmmmm:t9')
  })

  it('a greyed thread never takes the highlight: Enter picks the first one that can be tagged, even when the greyed one is newest', async () => {
    await mount()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.setState({ threads: useAppStore.getState().threads.map((thread) => (thread.id === 'thread-p' ? { ...thread, updatedAt: at(59) } : thread)) }))
    await type('Compare with #pair')
    await key('Enter')
    expect(chips()).toEqual(['Pair with IP: helper protocol'])
  })

  it('in a private thread, another computer\'s threads are greyed, and its own private threads can be tagged', async () => {
    await mount('thread-p')
    await type('#pair')
    await settle(200)
    const byName = Object.fromEntries(rows().map((row) => [row.name, row]))
    expect(byName['Pairing code screen copy']).toMatchObject({ disabled: true, detail: 'A private thread can’t reach another computer' })
    expect(byName['Pair with IP: helper protocol']).toMatchObject({ disabled: false })
    expect(byName['Pairing notes (private)']).toBeUndefined()
  })

  it('an issue number, a colour or a heading never opens the list', async () => {
    await mount()
    for (const text of ['Fixes #2512', 'Colour #fff', '# Heading']) {
      await type(text)
      await settle(200)
      expect(list()).toBeNull()
    }
    expect(search).not.toHaveBeenCalled()
  })
})
