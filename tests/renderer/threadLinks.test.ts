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
import type { Thread } from '../../src/shared/types'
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

let root: Root
let host: HTMLElement
let fake: FakeBots
const select = vi.fn(async () => undefined)
const appInitial = useAppStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const links = () => [...host.querySelectorAll<HTMLAnchorElement>('a.thread-chip')]
/** A link's text, then its tooltip: a thread the window cannot open says why there. */
const said = (link: HTMLAnchorElement) => [link.textContent, link.getAttribute('title')]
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

  describe('from a bot of another computer', () => {
    const SELF = 'nod_here0000000000000000000000'
    const mouskey = summary(`${DESK}:b2`, { name: 'Mouskey', lives: { node: DESK, name: 'Desk' } })
    /** `answer`: what the service says to a call other than the computers' reads (undefined: not answered here). */
    async function showRemote(chat: ReturnType<typeof message>[], answer?: (method: string, params: unknown) => unknown) {
      const here = { node: SELF, name: 'Laptop', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: true, revoked: false, state: 'open' }
      const request = vi.fn(async (method: string, params: unknown) => answer?.(method, params) ?? (method === 'net.status'
        ? { enabled: true, self: { node: SELF }, keystore: 'unlocked' }
        : method === 'bots.secrets.requests.list' ? { requests: [] }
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
})

describe('a thread link in inline code', () => {
  const render = (content: string) => act(() => root.render(createElement('div', null, createElement(Markdown, { content }))))

  it('draws a lone thread link in inline code as a chip, and leaves code blocks and surrounding text as code', () => {
    render([
      'Returned `Rework` (`mousse://thread/t-fix/`).',
      'Double backticks: ``mousse://thread/t-docs``.',
      'With a command: `thread_read mousse://thread/t-docs`.',
      'Double with text: ``thread_read mousse://thread/t-docs``.',
      '```',
      'mousse://thread/t-docs',
      '```'
    ].join('\n\n'))
    expect(links().map((link) => link.querySelector('.thread-chip-title')?.textContent)).toEqual(['Fix the login page', 'Write the docs'])
    expect(links().map((link) => link.getAttribute('href'))).toEqual(['mousse://thread/t-fix', 'mousse://thread/t-docs'])
    const codes = [...host.querySelectorAll('code')].map((code) => code.textContent?.trim())
    expect(codes).toEqual([
      'Rework',
      'thread_read mousse://thread/t-docs',
      'thread_read mousse://thread/t-docs',
      'mousse://thread/t-docs'
    ])
  })
})
