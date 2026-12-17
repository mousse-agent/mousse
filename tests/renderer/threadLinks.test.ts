// @vitest-environment jsdom
/**
 * A link to a thread (`mousse://thread/<id>`, or `<node>:<id>` for a thread of another computer) in a thread's reply or
 * a bot's message: a chip that reads as the thread's title when its text is the address, with the thread's live status,
 * and a click opens that thread in the app, out of the bot's chat. A thread this window cannot open says why in the chip
 * (deleted, its computer offline or not sharing), and a click says it in a toast. Resting the pointer on a link to a
 * listed thread, or keyboard focus, shows the thread's card (its project, live status, title). Only links become chips:
 * an id in prose stays text. How the chip and its card look is checked in the real app, not here.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Thread } from '../../src/shared/types'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/editors/MarkdownPreview', async () => {
  const { createElement: h } = await import('react')
  return { MarkdownPreview: ({ value, className }: { value: string; className?: string }) => h('div', { className }, value) }
})
// The chat's composer pulls in the microphone's audio worklets, which jsdom does not have.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { BotChatView } = await import('../../src/renderer/components/bots/BotChatView')
const { Markdown } = await import('../../src/renderer/chat/components/agent-elements/markdown')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
const { parseThreadLink } = await import('../../src/shared/threadLink')
const { botThreadReferenceRefusal } = await import('../../src/renderer/lib/threadReference')
const { MOUSSE_REFERENCE_MIME } = await import('../../src/shared/chatReferences')

const NOW = '2026-11-15T10:00:00.000Z'
const thread = (id: string, name: string): Thread => ({ id, name, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1' }) as Thread
const project = { id: 'p1', name: 'Mousse app', path: '/work/mousse', createdAt: NOW, order: 0 } as Project

let root: Root
let host: HTMLElement
let fake: FakeBots
const select = vi.fn(async () => undefined)
const appInitial = useAppStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const links = () => [...host.querySelectorAll<HTMLAnchorElement>('a.thread-chip')]
/** A link's text, then its tooltip: a thread the window cannot open says why there. */
const said = (link: HTMLAnchorElement) => [link.textContent, link.getAttribute('title')]
/** Keyboard focus on `link`, as Tab gives it (a click's focus shows no card). */
const tabTo = (link: HTMLElement) => act(() => {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  link.focus()
})
/** The hover card a link shows, if one is open. */
const card = () => document.querySelector<HTMLElement>('[role="tooltip"]')
const DESK = 'nod_desk0000000000000000000000'
const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }

beforeEach(() => {
  fake = fakeBots()
  installPreload(fake, { threads: { select } })
  setBotsClient(fake.client)
  select.mockClear()
  // A bound window: before its profile is bound nothing reads the computers.
  useAppStore.setState({ profileReady: true, threads: [thread('t-fix', 'Fix the login page'), thread('t-docs', 'Write the docs')] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  vi.useRealTimers()
  act(() => root.unmount())
  host.remove()
  dismissToast()
  setBotsClient(null)
  useBotsStore.setState(botsInitial)
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState(appInitial)
})

describe('a thread link in a bot\'s message', () => {
  const bot = summary('b1', { name: 'Kai' })
  async function show(text: string) {
    fake.bots = [bot]
    fake.chats.b1 = [message(1, { text })]
    await act(async () => { await useBotsStore.getState().loadChat('b1') })
    act(() => root.render(createElement('div', null, createElement(BotChatView, { bot }), createElement(ToastHost))))
  }

  it('opens the agent thread named above its message or relayed question; the report of the bot’s own work names none', async () => {
    const source = { ...thread('t-fix', 'Fix the login page'), modelOverride: { llmProvider: 'codex', instanceId: 'codex', model: 'gpt-5', name: 'GPT-5' } } as Thread
    useAppStore.setState({ threads: [source] })
    fake.bots = [bot]
    fake.chats.b1 = [
      message(1, { id: 'work-report', kind: 'run_report', text: 'No new paid users.', fromThread: { threadId: source.id, title: 'Old title' } }),
      message(2, { id: `bm_wake_threadmsg_${source.id}_act_1`, text: 'The tests passed.', fromThread: { threadId: source.id, title: 'Old title' } }),
      message(3, { id: 'question', text: 'Which branch?', question: { questionId: 'q1', choices: [], other: true, status: 'open', thread: { threadId: source.id, title: source.name } } }),
      message(4, { id: 'reply', text: 'Thanks.' })
    ]
    await act(async () => { await useBotsStore.getState().loadChat('b1') })
    act(() => root.render(createElement(BotChatView, { bot })))
    // The report shows in full as the bot's reply, with no thread above it; only the question names its thread.
    expect(host.textContent).toContain('No new paid users.')
    expect(links().map((link) => link.textContent)).toEqual([source.name])
    await click(host.querySelector('.bot-exchange-line button[aria-expanded="false"]')!)
    expect(links().map((link) => link.textContent)).toEqual([source.name, source.name])
    expect(links()[0]?.querySelector('[data-provider-icon="openai"]')).toBeTruthy()
    await click(links()[0]!)
    expect(select).toHaveBeenCalledWith(source.id)
  })

  it('reads as the thread\'s title, and a click opens the thread out of the bot\'s chat', async () => {
    await show('I started mousse://thread/t-fix and [the docs one](mousse://thread/t-docs). Not `mousse://thread/t-fix` in code.')
    expect(links().map((link) => [link.querySelector('.thread-chip-title')!.textContent, link.getAttribute('href')])).toEqual([
      ['Fix the login page', 'mousse://thread/t-fix'],
      ['the docs one', 'mousse://thread/t-docs']
    ])
    expect(host.querySelector('code')?.textContent).toBe('mousse://thread/t-fix')
    useAppStore.setState({ sidebarMode: 'chats', threadsSidebarView: 'chats' })
    const open = vi.spyOn(window, 'open')
    await click(links()[0]!)
    expect(select).toHaveBeenCalledWith('t-fix')
    expect(useAppStore.getState().sidebarMode).toBe('projects')
    expect(useAppStore.getState().threadsSidebarView).toBe('projects')
    expect(open).not.toHaveBeenCalled()
  })

  it('shows the thread\'s card on keyboard focus or a resting pointer: its live status, project and title', async () => {
    useAppStore.setState({ projects: [project], threadActivity: { 't-fix': 'processing' } })
    await show('I started mousse://thread/t-fix.')
    const [link] = links()
    expect(link!.getAttribute('title')).toBeNull()
    expect(card()).toBeNull()
    tabTo(link!)
    expect(card()!.textContent).toContain('Working')
    expect(card()!.textContent).toContain('Mousse app')
    expect(card()!.textContent).toContain('Fix the login page')
    expect(link!.getAttribute('aria-describedby')).toBe(card()!.id)
    // The status follows the thread live.
    act(() => useAppStore.setState({ threadActivity: { 't-fix': 'awaiting_input' } }))
    expect(card()!.textContent).toContain('Input')
    act(() => link!.blur())
    expect(card()).toBeNull()
    // The pointer resting on the link opens it after a moment; leaving or Escape closes it.
    vi.useFakeTimers()
    act(() => { link!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
    expect(card()).toBeNull()
    act(() => { vi.advanceTimersByTime(400) })
    expect(card()!.textContent).toContain('Fix the login page')
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(card()).toBeNull()
    // A click still opens the thread, and closes the card.
    tabTo(link!)
    expect(card()).not.toBeNull()
    vi.useRealTimers()
    await click(link!)
    expect(select).toHaveBeenCalledWith('t-fix')
    expect(card()).toBeNull()
  })

  it('a deleted thread says so in its link, and a click says it again without opening anything', async () => {
    // Not listed, and its service no longer has it.
    installPreload(fake, { threads: { select, get: vi.fn(async () => null) } })
    await show('See <mousse://thread/t-gone>.')
    await act(async () => {})
    const [link] = links()
    expect(said(link!)).toEqual(['A thread', 'Couldn’t find that thread on this computer. It may have been deleted.'])
    expect(link!.getAttribute('aria-label')).toBe('Thread, Deleted')
    expect(link!.getAttribute('aria-disabled')).toBe('true')
    await click(link!)
    expect(select).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Couldn’t find that thread on this computer. It may have been deleted.')
  })

  it.each([false, true])('opens a hidden worker with an engine-only profile (early click: %s)', async (earlyClick) => {
    const self = 'nod_here0000000000000000000000'
    const worker = thread('t-worker', 'Hidden worker')
    const get = vi.fn(async (id: string) => id === worker.id ? worker : null)
    const identity = Promise.withResolvers<unknown>()
    installPreload(fake, { threads: { select, get }, platformRequest: { request: vi.fn(async (method: string) => {
      if (method === 'net.status') return identity.promise
      if (method === 'netEngine.status') return { on: true }
      return { nodes: [{ node: DESK, name: 'Desk', self: false, state: 'closed' }] }
    }) } })

    await show(`Worker: mousse://thread/${self}:${worker.id}\n\nOther computer: mousse://thread/${DESK}:${worker.id}`)
    if (earlyClick) {
      await click(links()[0]!)
      expect(get).not.toHaveBeenCalled()
    }
    await act(async () => identity.resolve({ enabled: false, self: { node: self }, features: { netBridge: false, netBridgeThreads: true } }))
    expect(links()[0]!.textContent).toBe(worker.name)
    if (!earlyClick) await click(links()[0]!)
    expect(get).toHaveBeenCalledWith(worker.id)
    expect(select).toHaveBeenCalledWith(worker.id)
    select.mockClear()
    await click(links()[1]!)
    expect(document.body.textContent).toContain('Desk is not connected')
    expect(select).not.toHaveBeenCalled()
  })

  describe('from a bot of another computer', () => {
    const SELF = 'nod_here0000000000000000000000'
    const mouskey = summary(`${DESK}:b2`, { name: 'Mouskey', lives: { node: DESK, name: 'Desk' } })
    /** `answer`: what the service says to a call other than the computers' reads (undefined: not answered here). */
    async function showRemote(chat: ReturnType<typeof message>[], answer?: (method: string, params: unknown) => unknown) {
      const here = { node: SELF, name: 'Laptop', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: true, revoked: false, state: 'open' }
      const request = vi.fn(async (method: string, params: unknown) => answer?.(method, params) ?? (method === 'net.status'
        ? { enabled: true, self: { node: SELF }, keystore: 'unlocked', features: { netBridge: true, netBridgeThreads: true } }
        : { nodes: [here, { ...here, node: DESK, name: 'Desk', self: false }] }))
      installPreload(fake, { threads: { select }, platformRequest: { request } })
      useAppStore.setState({ threads: [...useAppStore.getState().threads, { ...thread(`${DESK}:t-plan`, 'Plan the trip'), node: DESK }] })
      fake.bots = [mouskey]
      fake.chats[mouskey.id] = chat
      await act(async () => { await useBotsStore.getState().loadChat(mouskey.id) })
      act(() => root.render(createElement('div', null, createElement(BotChatView, { bot: mouskey }), createElement(ToastHost))))
      await act(async () => {})
    }
    const titled = () => links().map((link) => [link.querySelector('.thread-chip-title')!.textContent, link.getAttribute('href')])

    it('a plain link in its reply names the thread on its computer, and a click opens it there', async () => {
      await showRemote([message(1, { text: 'I started mousse://thread/t-plan to check it.' })])
      expect(titled()).toEqual([['Plan the trip', `mousse://thread/${DESK}:t-plan`]])
      await click(links()[0]!)
      expect(select).toHaveBeenCalledWith(`${DESK}:t-plan`)
    })

    it('a link it already named by a computer keeps it, this computer\'s too; the owner\'s own plain link stays a thread here', async () => {
      await showRemote([
        message(1, { author: 'owner', text: 'Look at mousse://thread/t-docs' }),
        message(2, { text: `Read mousse://thread/${SELF}:t-fix and mousse://thread/${DESK}:t-plan.` })
      ])
      expect(titled()).toEqual([
        ['Write the docs', 'mousse://thread/t-docs'],
        ['Fix the login page', 'mousse://thread/t-fix'],
        ['Plan the trip', `mousse://thread/${DESK}:t-plan`]
      ])
      await click(links()[1]!)
      expect(select).toHaveBeenCalledWith('t-fix')
    })

    it('a plain link to a thread this window lists elsewhere names that thread, here or on a third computer', async () => {
      const THIRD = 'nod_thrd0000000000000000000000'
      useAppStore.setState({ threads: [...useAppStore.getState().threads, { ...thread(`${THIRD}:t-mini`, 'Tune the mini'), node: THIRD }] })
      await showRemote([message(1, { text: 'See mousse://thread/t-fix, mousse://thread/t-mini and mousse://thread/t-plan.' })])
      expect(titled()).toEqual([
        ['Fix the login page', 'mousse://thread/t-fix'],
        ['Tune the mini', `mousse://thread/${THIRD}:t-mini`],
        ['Plan the trip', `mousse://thread/${DESK}:t-plan`]
      ])
      await click(links()[0]!)
      expect(select).toHaveBeenLastCalledWith('t-fix')
      await click(links()[1]!)
      expect(select).toHaveBeenLastCalledWith(`${THIRD}:t-mini`)
    })

    it('an older link naming its computer by an id this window doesn’t know opens the thread this window lists with that id', async () => {
      // How a bot wrote a link to a thread of its own computer before links named computers by their computer id: with
      // the old networking's id for itself, which this computer, paired on the new networking, names Desk by another id.
      const OLD = 'nod_3sgqzw1bm3zhskkjv5bza33apt'
      await showRemote([
        message(1, { text: `Done.\n\n[CEO 2-page PDF](mousse://thread/${OLD}:t-plan)` }),
        message(2, { text: `[Old notes](mousse://thread/${OLD}:t-gone)` })
      ])
      expect(titled()).toEqual([['CEO 2-page PDF', `mousse://thread/${DESK}:t-plan`], ['Old notes', `mousse://thread/${OLD}:t-gone`]])
      expect(links()[0]!.dataset.state).toBe('listed')
      await click(links()[0]!)
      expect(select).toHaveBeenCalledWith(`${DESK}:t-plan`)
      // One it lists nowhere can't be placed: it says so plainly, never that a computer is not connected.
      const unplaced = 'Couldn’t tell which of your computers has this thread. Ask for a new link to it.'
      expect(said(links()[1]!)).toEqual(['Old notes', unplaced])
      select.mockClear()
      await click(links()[1]!)
      expect(select).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain(unplaced)
      expect(document.body.textContent).not.toContain('not connected')
    })

    it('a link naming a computer by its computer id opens there through this computer’s pairing with it', async () => {
      // What a bot's thread tools write now: the same link on every device (`cmp_<computer>:<thread>`).
      const DESK_ID = `cmp_${'d'.repeat(26)}`
      await showRemote([message(1, { text: `[CEO 2-page PDF](mousse://thread/${DESK_ID}:t-plan)` })], (method, params) =>
        method === 'refs.openThread' ? ((params as { ref?: string }).ref === `${DESK_ID}:t-plan` ? { threadId: `${DESK}:t-plan` } : { failed: { reason: 'unknown_computer', sentence: 'x' } }) : undefined)
      await act(async () => {})
      expect(titled()).toEqual([['CEO 2-page PDF', `mousse://thread/${DESK_ID}:t-plan`]])
      expect(links()[0]!.dataset.state).toBe('listed')
      await click(links()[0]!)
      expect(select).toHaveBeenCalledWith(`${DESK}:t-plan`)
    })

    it('a step\'s Open shows the thread on its computer', async () => {
      await showRemote([message(1, { text: 'Started it.', chips: [{ icon: 'thread', text: 'messaged thread', thread: 't-plan' }] })])
      await click(host.querySelector('.bot-worked')!)
      await click(host.querySelector('.bot-step-open')!)
      expect(select).toHaveBeenCalledWith(`${DESK}:t-plan`)
    })

    describe('its composer', () => {
      const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
      const dropThread = async (threadId: string, title: string) => {
        const data = JSON.stringify({ id: `thread:${threadId}`, kind: 'thread', title, threadId })
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: { types: [MOUSSE_REFERENCE_MIME, 'text/plain'], files: [], getData: (type: string) => (type === MOUSSE_REFERENCE_MIME ? data : type === 'text/plain' ? title : '') } })
        await act(async () => { box().dispatchEvent(event) })
        await act(async () => {})
        return event
      }
      const sent = () => fake.calls.filter(([name]) => name === 'send').at(-1)?.[2]

      it('takes a dropped sidebar thread as its chip, sent as a link that names this computer', async () => {
        await showRemote([])
        const event = await dropThread('t-fix', 'Fix the login page')
        expect(event.defaultPrevented).toBe(true)
        expect([...host.querySelectorAll('.composer-thread-chip')].map((chip) => chip.textContent!.replace(/[\s⁠⁨⁩]+/g, ' ').trim())).toEqual(['Fix the login page'])
        const send = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.getAttribute('aria-label') === 'Send message')!
        await click(send)
        expect(sent()).toBe(`mousse://thread/${SELF}:t-fix`)
      })

      it('refuses a dropped private thread and says why', async () => {
        useAppStore.setState({ threads: [...useAppStore.getState().threads, { ...thread('t-secret', 'Secret plans'), localOnly: true } as Thread] })
        await showRemote([])
        await dropThread('t-secret', 'Secret plans')
        expect(box().value).toBe('')
        expect(host.textContent).toContain('“Secret plans” is private: bots can\'t read private threads.')
      })
    })
  })
})

describe('a thread link to a thread the window does not list', () => {
  const render = (content: string) => act(() => root.render(createElement('div', null, createElement(Markdown, { content }), createElement(ToastHost))))

  it('asks its service: a thread it still has reads and opens as a listed one', async () => {
    const get = vi.fn(async (id: string) => (id === 't-new' ? thread('t-new', 'Check hole punching') : null))
    installPreload(fake, { threads: { select, get } })
    render('Started mousse://thread/t-new.')
    await act(async () => {})
    const [link] = links()
    expect(link!.textContent).toBe('Check hole punching')
    expect(link!.getAttribute('aria-label')).toBe('Open thread Check hole punching')
    await click(link!)
    expect(select).toHaveBeenCalledWith('t-new')
    expect(useAppStore.getState().threads.some((entry) => entry.id === 't-new')).toBe(true)
  })

  // The link and the toast name the computer the thread was looked for on: this one, or the one its id names.
  it.each([
    ['this computer', 't-far', 'this computer'],
    ['a connected computer', `${DESK}:t-far`, 'Desk']
  ])('one its service on %s cannot read now is neither deleted nor refused, and a click says it can\'t be reached', async (_case, id, where) => {
    installPreload(fake, { threads: { select, get: vi.fn(async () => { throw new Error('offline') }) } })
    if (id.includes(':')) useComputersStore.setState({ loaded: true, byNode: { [DESK]: { name: 'Desk', online: true } } as never })
    render(`Started [the check](mousse://thread/${id}).`)
    await act(async () => {})
    const [link] = links()
    expect(link!.getAttribute('aria-label')).toBe('Open thread the check')
    expect(link!.getAttribute('aria-disabled')).toBeNull()
    expect(link!.getAttribute('title')).toBe(`Couldn’t reach that thread on ${where}. Click to try again.`)
    await click(link!)
    expect(select).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain(`Couldn’t reach that thread on ${where}. Try again in a moment.`)
  })

  /** Each `threads.get` waits until the test answers it. */
  function heldReads() {
    const reads: Array<{ id: string; answer: (thread: Thread | null) => void }> = []
    const get = vi.fn((id: string) => new Promise<Thread | null>((resolve) => { reads.push({ id, answer: resolve }) }))
    return { reads, get }
  }

  it('a read that answers after the profile changed opens nothing, adds nothing, and names nothing there', async () => {
    const { reads, get } = heldReads()
    installPreload(fake, { threads: { select, get } })
    useAppStore.setState({ profileId: 'home' })
    render('Started [the check](mousse://thread/t-late).')
    await act(async () => {})
    await click(links()[0]!)
    // The chip's read and the click's share one read in this profile.
    expect(reads).toHaveLength(1)
    act(() => useAppStore.setState({ profileId: 'work', threads: [] }))
    await act(async () => {})
    // The other profile asks for itself.
    expect(reads).toHaveLength(2)
    await act(async () => { reads[0]!.answer(thread('t-late', 'Home profile thread')) })
    await act(async () => {})
    expect(select).not.toHaveBeenCalled()
    expect(useAppStore.getState().threads).toEqual([])
    expect(links()[0]!.textContent).toBe('the check')
    expect(links()[0]!.getAttribute('aria-label')).toBe('Open thread the check')
    await act(async () => { reads[1]!.answer(null) })
  })

  it('a read that answers after a newer link was clicked, or the window moved on, opens nothing', async () => {
    const { reads, get } = heldReads()
    installPreload(fake, { threads: { select, get } })
    render('[late](mousse://thread/t-late) and [docs](mousse://thread/t-docs)')
    await act(async () => {})
    await click(links()[0]!)
    await click(links()[1]!)
    expect(select).toHaveBeenCalledWith('t-docs')
    await act(async () => { reads[0]!.answer(thread('t-late', 'Late thread')) })
    await act(async () => {})
    expect(select.mock.calls).toEqual([['t-docs']])
    // The same click, then another thread shown before the answer.
    await click(links()[0]!)
    act(() => useAppStore.setState({ activeThreadId: 't-fix' }))
    await act(async () => { reads[1]!.answer(thread('t-late', 'Late thread')) })
    await act(async () => {})
    expect(select).not.toHaveBeenCalledWith('t-late')
  })
})

describe('a live thread link whose thread then fails to open', () => {
  const render = (content: string) => act(() => root.render(createElement('div', null, createElement(Markdown, { content }), createElement(ToastHost))))
  const refused = vi.fn(async () => { throw new Error('Desk did not answer') })

  // The toast names the computer the thread was looked for on: by its name when this computer knows it.
  const GONE = 'Couldn’t find that thread on Desk. It may have been deleted.'
  it.each([
    ['its service could not be asked', async () => { throw new Error('offline') }, 'Couldn’t reach that thread on Desk. Try again in a moment.', true],
    ['its service says it no longer has it', async () => null, GONE, true],
    ['its service says it no longer has it, its computer unnamed here', async () => null, 'Couldn’t find that thread on another computer. It may have been deleted.', false]
  ])('says gone only when its service says so: %s', async (_case, get, said, named) => {
    installPreload(fake, { threads: { select: refused, get: vi.fn(get) } })
    useAppStore.setState({ threads: [{ ...thread(`${DESK}:t-plan`, 'Plan the trip'), node: DESK }] })
    useComputersStore.setState({ loaded: true, byNode: named ? { [DESK]: { name: 'Desk' } } as never : {} })
    render(`mousse://thread/${DESK}:t-plan`)
    await click(links()[0]!)
    await act(async () => {})
    expect(refused).toHaveBeenCalledWith(`${DESK}:t-plan`)
    expect(document.body.textContent).toContain(said)
    if (said !== GONE) expect(document.body.textContent).not.toContain(GONE)
  })
})

describe('a thread link in a thread\'s reply', () => {
  const render = (content: string) => act(() => root.render(createElement('div', null, createElement(Markdown, { content }), createElement(ToastHost))))

  it('is a link with the thread\'s title and live status, and a click opens the thread', async () => {
    useAppStore.setState({ threadActivity: { 't-docs': 'processing' } })
    render('Done, see mousse://thread/t-docs.')
    const [link] = links()
    expect(link!.textContent).toBe('Write the docs')
    expect(link!.getAttribute('aria-label')).toBe('Open thread Write the docs, Working')
    act(() => useAppStore.setState({ threadActivity: { 't-docs': 'paused' } }))
    expect(link!.getAttribute('aria-label')).toBe('Open thread Write the docs, Paused')
    // An archived thread says so, and still opens; one whose latest run ended still says how.
    act(() => useAppStore.setState({ threads: [{ ...thread('t-docs', 'Write the docs'), archivedAt: NOW, lastRun: 'done' }, { ...thread('t-fix', 'Fix the login page'), archivedAt: NOW }], threadActivity: {} }))
    render('Archived: mousse://thread/t-fix and mousse://thread/t-docs')
    expect(links().map((entry) => entry.getAttribute('aria-label'))).toEqual(['Open thread Fix the login page, Archived', 'Open thread Write the docs, Done, archived'])
    tabTo(links()[0]!)
    expect(card()!.textContent).toContain('Archived')
    await click(links()[0]!)
    expect(select).toHaveBeenCalledWith('t-fix')
  })

  it('a right-click offers Copy reference, which copies the thread\'s link and opens nothing', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render('Done, see mousse://thread/t-docs.')
    const [link] = links()
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
    act(() => { link!.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items.map((item) => item.textContent)).toEqual(['Copy reference'])
    expect(document.activeElement).toBe(items[0])
    await click(items[0]!)
    expect(writeText).toHaveBeenCalledWith('mousse://thread/t-docs')
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(select).not.toHaveBeenCalled()
  })

  it('on a computer with another of the user\'s computers, Copy reference names this computer, and that link is the same thread here', async () => {
    const SELF = 'nod_here0000000000000000000000'
    const here = { node: SELF, name: 'Laptop', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: true, revoked: false, state: 'open' }
    const request = vi.fn(async (method: string) => method === 'net.status'
      ? { enabled: true, self: { node: SELF }, keystore: 'unlocked', features: { netBridge: true, netBridgeThreads: true } }
      : { nodes: [here, { ...here, node: DESK, name: 'Desk', self: false }] })
    installPreload(fake, { threads: { select }, platformRequest: { request } })
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const copy = async () => {
      render('Done, see mousse://thread/t-docs.')
      act(() => { links()[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) })
      await click(document.querySelector('[role="menuitem"]')!)
      return writeText.mock.calls.at(-1)?.[0]
    }
    // A phone is no computer to paste into: the link stays plain.
    useComputersStore.setState({ devices: [here, { ...here, node: 'nod_phone000000000000000000000', name: 'Phone', kind: 'phone', self: false }] as never })
    expect(await copy()).toBe('mousse://thread/t-docs')
    // A computer paired one way (this one never calls it, it reads this one's threads) is one.
    useComputersStore.setState({ devices: [here, { ...here, node: DESK, name: 'Desk', self: false, computerStatus: { kind: 'not_used' } }] as never })
    expect(await copy()).toBe(`mousse://thread/${SELF}:t-docs`)
    // Pasted back here, it reads and opens as the thread here; a private one is still kept out of a bot's chat.
    render(`Back: mousse://thread/${SELF}:t-docs`)
    expect(links()[0]!.textContent).toBe('Write the docs')
    await click(links()[0]!)
    expect(select).toHaveBeenCalledWith('t-docs')
    useAppStore.setState({ threads: [...useAppStore.getState().threads, { ...thread('t-secret', 'Payroll'), localOnly: true } as Thread] })
    expect(botThreadReferenceRefusal(`${SELF}:t-secret`)).toContain('private')
  })

  it('Shift+F10 opens the menu from the keyboard, and Escape closes it with focus back on the link', () => {
    render('Done, see mousse://thread/t-docs.')
    const [link] = links()
    act(() => link!.focus())
    act(() => { link!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })) })
    const item = document.querySelector<HTMLElement>('[role="menuitem"]')!
    expect(document.activeElement).toBe(item)
    act(() => { item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(link)
  })

  it('keeps how the latest run ended once the thread is quiet: Failed, and Done after it was seen, in the link and its card', () => {
    const turn = (phase: 'completed' | 'failed') => ({ 't-docs': { threadId: 't-docs', turnId: 'u1', phase, updatedAt: NOW } })
    // A failed run leaves the thread idle, not Done.
    useAppStore.setState({ projects: [project], threadActivity: { 't-docs': 'idle' }, turnStates: turn('failed') })
    render('See mousse://thread/t-docs.')
    const [link] = links()
    expect(link!.getAttribute('aria-label')).toBe('Open thread Write the docs, Failed')
    expect(link!.dataset.status).toBe('failed')
    tabTo(link!)
    expect(card()!.textContent).toContain('Failed')
    // Seeing a finished thread clears its Done activity; the link and card still say Done.
    act(() => useAppStore.setState({ turnStates: turn('completed') }))
    expect(link!.getAttribute('aria-label')).toBe('Open thread Write the docs, Done')
    expect(card()!.textContent).toContain('Done')
    // Live activity comes first.
    act(() => useAppStore.setState({ threadActivity: { 't-docs': 'processing' } }))
    expect(link!.getAttribute('aria-label')).toBe('Open thread Write the docs, Working')
    expect(card()!.textContent).toContain('Working')
    // After a restart the window knows no turn: the thread's metadata kept how its latest run ended.
    act(() => useAppStore.setState({ threadActivity: {}, turnStates: {}, threads: [{ ...thread('t-docs', 'Write the docs'), lastRun: 'done' }] }))
    expect(link!.getAttribute('aria-label')).toBe('Open thread Write the docs, Done')
    expect(card()!.textContent).toContain('Done')
  })

  it('only a link becomes a thread link: a thread id written in prose stays text', () => {
    render('The thread t-docs is done, and so is thread/t-fix. Its link: [docs](mousse://thread/t-docs).')
    expect(links()).toHaveLength(1)
    expect(links()[0]!.textContent).toBe('docs')
    expect(host.textContent).toContain('The thread t-docs is done, and so is thread/t-fix.')
  })

  describe('to a thread of another computer', () => {
    const remote = `${DESK}:t-plan`
    const device = (state: 'open' | 'closed') => ({ node: DESK, name: 'Desk', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state })
    function computers(state: 'open' | 'closed') {
      const request = vi.fn(async (method: string) => method === 'net.status'
        ? { enabled: true, self: { node: 'nod_self' }, keystore: 'unlocked', features: { netBridge: true, netBridgeThreads: true } }
        : { nodes: [device(state)] })
      installPreload(fake, { threads: { select }, platformRequest: { request } })
    }

    it('survives in the reply, and opens when the window lists it', async () => {
      computers('open')
      useAppStore.setState({ threads: [{ ...thread(remote, 'Plan the trip'), node: DESK }] })
      render(`On the desk: mousse://thread/${remote}`)
      await act(async () => {})
      expect(links()[0]!.getAttribute('href')).toBe(`mousse://thread/${remote}`)
      expect(links()[0]!.textContent).toBe('Plan the trip')
      await click(links()[0]!)
      expect(select).toHaveBeenCalledWith(remote)
    })

    it('naming this computer, as another computer writes it, is the thread here', async () => {
      const SELF = 'nod_here0000000000000000000000'
      const here = { ...device('open'), node: SELF, name: 'Laptop', self: true }
      installPreload(fake, { threads: { select }, platformRequest: { request: vi.fn(async (method: string) => method === 'net.status'
        ? { enabled: true, self: { node: SELF }, keystore: 'unlocked', features: { netBridge: true, netBridgeThreads: true } }
        : { nodes: [here, device('open')] }) } })
      render(`Moved to mousse://thread/${SELF}:t-fix`)
      await act(async () => {})
      expect(links()[0]!.textContent).toBe('Fix the login page')
      await click(links()[0]!)
      expect(select).toHaveBeenCalledWith('t-fix')
    })

    it('an older link with networking off says its computer is not connected, as before, never that it can’t tell', async () => {
      const OLD = 'nod_3sgqzw1bm3zhskkjv5bza33apt'
      installPreload(fake, { threads: { select }, platformRequest: { request: vi.fn(async () => ({ enabled: false, features: {} })) } })
      render(`[CEO 2-page PDF](mousse://thread/${OLD}:t-plan)`)
      await act(async () => {})
      expect(links()[0]!.dataset.state).toBe('offline')
      expect(said(links()[0]!)).toEqual(['CEO 2-page PDF', 'Another computer is not connected, so this thread cannot be opened now.'])
    })

    it('says its computer is offline, or not sharing, from what the window already holds', async () => {
      computers('closed')
      // Listed, but its computer is not connected: the row says so.
      useAppStore.setState({ threads: [{ ...thread(remote, 'Plan the trip'), node: DESK, offline: true }] })
      render(`mousse://thread/${remote}`)
      await act(async () => {})
      expect(links()[0]!.getAttribute('aria-label')).toBe('Open thread Plan the trip, Desk is offline')
      tabTo(links()[0]!)
      expect(card()!.textContent).toContain('Desk is offline')
      act(() => links()[0]!.blur())
      // Not listed: the device list says the computer is not connected; a click says so instead of failing.
      act(() => useAppStore.setState({ threads: [] }))
      expect(said(links()[0]!)).toEqual(['A thread on another computer', 'Desk is not connected, so this thread cannot be opened now.'])
    expect(links()[0]!.getAttribute('aria-label')).toBe('Thread on another computer, Desk is offline')
      await click(links()[0]!)
      expect(select).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain('Desk is not connected, so this thread cannot be opened now.')
      // Its computer's other rows say it stopped sharing.
      act(() => useAppStore.setState({ threads: [{ ...thread(`${DESK}:other`, 'Other'), node: DESK, notShared: true }] }))
      expect(said(links()[0]!)).toEqual(['A thread on another computer', 'Desk no longer shares its threads with this computer.'])
    expect(links()[0]!.getAttribute('aria-label')).toBe('Thread on another computer, Desk is not sharing')
    })
  })
})

describe('the thread link scheme', () => {
  it.each([
    ['mousse://thread/t-1', 't-1'],
    ['MOUSSE://thread/t-1/', 't-1'],
    [`mousse://thread/${DESK}:t-1`, `${DESK}:t-1`],
    // A colon joins only a real node id and one thread id.
    ['mousse://thread/desk:t-1', null],
    [`mousse://thread/${DESK}:t-1:t-2`, null],
    ['mousse://thread/', null],
    ['mousse://thread/t 1', null]
  ])('%s names %s', (href, id) => {
    expect(parseThreadLink(href)).toBe(id)
  })
})
