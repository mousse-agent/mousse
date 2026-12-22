// @vitest-environment jsdom
/**
 * The Side chats panel and its tab: the list shows the open thread's side chats only, "New side chat" forks the
 * thread and opens the new chat in the panel, the tab then carries the chat's title behind a back chevron, and the
 * tab takes the panel back to the list.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useThreadQueue } from '../../src/renderer/hooks/useThreadQueue'
import { useChatsStore } from '../../src/renderer/stores/chatsStore'
import { setSidePanelSettings } from '../../src/renderer/lib/sidePanelSettings'
import { useSideThreadStore } from '../../src/renderer/stores/sideThreadStore'
import { MainViewTabs } from '../../src/renderer/components/MainViewTabs'
import { SideChatsPanel } from '../../src/renderer/components/sideChats/SideChatsPanel'
import { AppletCard } from '../../src/renderer/components/applets/AppletCard'
import { DocumentPanel } from '../../src/renderer/components/DocumentPanel'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'
import { OrchestratorChat } from '../../src/renderer/components/OrchestratorChat'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useSideChatsStore } from '../../src/renderer/stores/sideChatsStore'
import { useBotsStore } from '../../src/renderer/stores/botsStore'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { getDefaultSettings } from '../../src/shared/settings'
import { newId } from '../../src/shared/net'
import type { ChatMessage, PendingUserQuestions, QueuedMessage, Thread, ThreadLineage } from '../../src/shared/types'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A bridge whose every call stays pending and every subscription is a no-op, with `overrides` on top. */
function bridge(overrides: Record<string, Record<string, unknown>>): unknown {
  const pending: Record<string, unknown> = {}
  pending.then = () => pending
  pending.catch = () => pending
  pending.finally = () => pending
  const node = (path: string[]): unknown => new Proxy(() => {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined
      const own = path.length === 1 ? overrides[path[0]]?.[String(key)] : undefined
      return own ?? node([...path, String(key)])
    },
    apply: (_target, _this, args) => (path.at(-1)?.startsWith('on') ? () => {} : (void args, pending))
  })
  return node([])
}

let root: Root
let host: HTMLElement
const initialState = useAppStore.getState()

const thread = (id: string, name: string, lineage?: ThreadLineage, over: Partial<Thread> = {}): Thread => ({
  id, name, projectId: null, createdAt: '2026-11-18T10:00:00.000Z', updatedAt: '2026-11-18T10:00:00.000Z', ...(lineage ? { lineage } : {}), ...over
}) as Thread
const sideOf = (parentThreadId: string): ThreadLineage => ({ parentThreadId, rootThreadId: parentThreadId, relationship: 'side' })
const text = (node: Element | null | undefined) => node?.textContent?.trim()

const newSideChat = vi.fn<(threadId: string) => Promise<{ threadId: string }>>()
const focus = vi.fn<(threadId: string, focused: boolean) => Promise<void>>()
const getMessages = vi.fn<(threadId: string) => Promise<unknown[]>>()
const platformRequest = vi.fn<(method: string, params?: unknown) => Promise<unknown>>()
const sendToThread = vi.fn<(threadId: string, request: { content: string }) => Promise<unknown>>()
const listQueue = vi.fn<(threadId: string) => Promise<QueuedMessage[]>>()
const removeQueued = vi.fn<(threadId: string, itemId: string) => Promise<void>>()
const queueListeners = new Set<(event: { threadId: string; items: QueuedMessage[] }) => void>()
const never = () => new Promise<never>(() => undefined)

const ASKED = { id: 'u1', role: 'user' as const, content: 'Fix the build', timestamp: '2026-11-18T10:00:00.000Z' }

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  newSideChat.mockReset()
  focus.mockReset().mockResolvedValue(undefined)
  getMessages.mockReset().mockImplementation(never)
  platformRequest.mockReset().mockImplementation(never)
  sendToThread.mockReset().mockResolvedValue({})
  listQueue.mockReset().mockResolvedValue([])
  removeQueued.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    threads: { newSideChat, focus, select: vi.fn(async () => undefined) },
    queue: { list: listQueue, remove: removeQueued, onUpdated: (listener: Parameters<typeof queueListeners.add>[0]) => {
      queueListeners.add(listener)
      return () => queueListeners.delete(listener)
    } },
    orchestrator: { getMessages, sendToThread, pendingQuestions: async () => [] },
    settings: { get: async () => getDefaultSettings(), getOptions: async () => ({ llmProviders: [] }) },
    platformRequest: { request: platformRequest }
  })
  useAppStore.setState({
    activeThreadId: 'parent',
    profileReady: true,
    workspaceReady: true,
    threads: [
      thread('parent', 'Fix the build'),
      thread('mine', 'Why is CI slow', sideOf('parent'), { lastReply: 'The cache misses.' } as Partial<Thread>),
      thread('ended', 'Old question', sideOf('parent'), { archivedAt: '2026-11-18T11:00:00.000Z' }),
      thread('theirs', 'Elsewhere', sideOf('other'))
    ],
    // The thread's first run has ended: there is something to fork.
    messages: [ASKED],
    openedSurfaceKinds: ['sideChats'],
    mainView: 'sideChats',
    mainAreaOpen: true,
    documentTabs: []
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(initialState, true)
  useChatsStore.setState({ activeBotId: null, botThread: null })
  queueListeners.clear()
  useSideChatsStore.setState({ openByParent: {}, transcripts: {}, loaded: {}, loadErrors: {} })
  useSideThreadStore.getState().clear()
  setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: true })
  vi.unstubAllGlobals()
})

const render = () => act(() => root.render(createElement(Fragment, null, createElement(MainViewTabs), createElement(SideChatsPanel))))
const tab = () => [...host.querySelectorAll('.main-view-tab')].find((item) => item.querySelector('.main-view-tab-label'))!

it('streams a reply in the open side thread while the parent transcript stays in place', async () => {
  type Event = { threadId: string; message: ChatMessage }
  let added!: (value: Event) => void
  let updated!: (value: Event) => void
  window.mousse = bridge({
    threads: { focus },
    orchestrator: {
      getMessages,
      pendingQuestions: async () => [],
      onThreadMessage: (listener: typeof added) => { added = listener; return () => undefined },
      onThreadMessageUpdated: (listener: typeof updated) => { updated = listener; return () => undefined }
    }
  }) as typeof window.mousse
  getMessages.mockResolvedValue([])
  useSideChatsStore.getState().open('parent', 'mine')
  await act(async () => root.render(createElement(SideChatsPanel)))
  const reply: ChatMessage = { id: 'live', role: 'assistant', content: 'Reading the log', timestamp: ASKED.timestamp, streaming: true }
  await act(async () => added({ threadId: 'mine', message: reply }))
  expect(host.textContent).toContain('Reading the log')
  await act(async () => {
    updated({ threadId: 'mine', message: { ...reply, content: 'Reading the log for errors' } })
    await new Promise<void>((done) => requestAnimationFrame(() => done()))
  })
  expect(host.textContent).toContain('Reading the log for errors')
  expect(useAppStore.getState().messages).toEqual([ASKED])
  expect(useAppStore.getState().activeThreadId).toBe('parent')
})

it('answers an approval already waiting when the side chat opens and drops one cleared elsewhere', async () => {
  const pending = (requestId: string): PendingUserQuestions => ({
    requestId,
    threadId: 'mine',
    questions: [{
      id: 'permission',
      prompt: 'Allow the side chat to read a file?',
      options: [
        { id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' },
        { id: 'reject', label: 'Reject', decision: 'reject' }
      ]
    }],
    approval: { answerPath: 'live' }
  })
  const readPending = vi.fn(async () => [pending('waiting')])
  const answer = vi.fn(async () => ({ ok: true }))
  const asking = new Set<(value: PendingUserQuestions) => void>()
  const clearing = new Set<(value: { threadId: string; requestId: string }) => void>()
  const listen = <T,>(listeners: Set<(event: T) => void>) => (listener: (event: T) => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  window.mousse = bridge({
    threads: { focus },
    orchestrator: {
      getMessages,
      pendingQuestions: readPending,
      answerQuestionsDetailed: answer,
      onQuestionsPending: listen(asking),
      onQuestionsCleared: listen(clearing)
    }
  }) as typeof window.mousse
  getMessages.mockResolvedValue([ASKED])
  useSideChatsStore.getState().open('parent', 'mine')
  await act(async () => root.render(createElement(SideChatsPanel)))
  const allow = () => [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Approve')
  expect(allow()).toBeDefined()
  await act(async () => { allow()!.click() })
  expect(answer).toHaveBeenCalledExactlyOnceWith('waiting', { permission: 'allow' }, 'mine')
  expect(useAppStore.getState().activeThreadId).toBe('parent')
  expect(allow()).toBeUndefined()

  act(() => asking.forEach((listener) => listener(pending('live'))))
  expect(allow()).toBeDefined()
  act(() => clearing.forEach((listener) => listener({ threadId: 'mine', requestId: 'live' })))
  expect(allow()).toBeUndefined()
})

it('shows the default model of a side chat and keeps a different pick in that chat', async () => {
  const current = useAppStore.getState().threads.find((entry) => entry.id === 'mine')!
  const provider = { id: 'codex', instanceId: 'codex', label: 'Codex', models: [
    { id: 'first', label: 'First Model' }, { id: 'second', label: 'Second Model' }
  ] }
  let saved!: (thread: Thread) => void
  const setModel = vi.fn((_id: string, _model: Thread['modelOverride']) => new Promise<Thread>((done) => { saved = done }))
  window.mousse = bridge({
    threads: { focus, setModel },
    orchestrator: { getMessages, sendToThread, pendingQuestions: async () => [] },
    queue: { list: listQueue },
    settings: {
      get: async () => ({ ...getDefaultSettings(), provider: { instanceId: 'codex', llmProvider: 'codex', model: 'first' } }),
      getOptions: async () => ({ llmProviders: [provider] })
    }
  }) as typeof window.mousse
  getMessages.mockResolvedValue([ASKED])
  useSideChatsStore.getState().open('parent', 'mine')
  await act(async () => root.render(createElement(SideChatsPanel)))
  const modelButton = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Model:"]')!
  expect(modelButton().getAttribute('aria-label')).toBe('Model: First Model')
  await act(async () => { modelButton().click() })
  const second = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.includes('Second Model'))
  expect(second).toBeDefined()
  await act(async () => { second!.click() })
  expect(setModel).toHaveBeenCalledExactlyOnceWith('mine', { instanceId: 'codex', llmProvider: 'codex', model: 'second' })
  expect(modelButton().getAttribute('aria-label')).toBe('Model: Second Model')
  await act(async () => {
    useAppStore.getState().setComposerDraft('mine', 'Check the log')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!
  expect(send).not.toBeNull()
  await act(async () => { send.click() })
  expect(sendToThread).not.toHaveBeenCalled()
  await act(async () => { saved({ ...current, modelOverride: { instanceId: 'codex', llmProvider: 'codex', model: 'second' } }) })
  await vi.waitFor(() => expect(sendToThread).toHaveBeenCalledWith('mine', expect.objectContaining({ content: 'Check the log' })))
  expect(useAppStore.getState().activeThreadId).toBe('parent')
})

it('shows and removes the side thread’s queued follow-up', async () => {
  listQueue.mockResolvedValue([{ id: 'queued-1', threadId: 'mine', content: 'Try again after the build',
    enqueuedAt: ASKED.timestamp, order: 0, intent: 'normal', state: 'pending' }])
  useSideChatsStore.getState().open('parent', 'mine')
  render()
  await vi.waitFor(() => expect(host.querySelector('[aria-label="Queued messages"]')?.textContent).toContain('Try again after the build'))
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Remove queued message"]')!.click() })
  expect(removeQueued).toHaveBeenCalledWith('mine', 'queued-1')
  expect(useAppStore.getState().activeThreadId).toBe('parent')
})

it('recovers parent and side queued edits in their own composers', async () => {
  const recoverParent = vi.fn()
  function ParentQueue() {
    useThreadQueue({ threadId: 'parent', onDraftToComposer: recoverParent })
    return null
  }
  useSideChatsStore.getState().open('parent', 'mine')
  await act(async () => root.render(createElement(Fragment, null, createElement(ParentQueue), createElement(SideChatsPanel))))
  const parentImage = { name: 'parent.png', mimeType: 'image/png', data: 'cGl4ZWw=' }
  await act(async () => {
    useAppStore.getState().setQueueEditDraft('parent', { itemId: 'p', base: 'Previous parent message', draft: 'Edited parent', width: 200, images: [parentImage] })
    useAppStore.getState().setQueueEditDraft('mine', { itemId: 's', base: 'Previous side message', draft: 'Edited side', width: 200 })
    for (const listener of queueListeners) {
      listener({ threadId: 'parent', items: [] })
      listener({ threadId: 'mine', items: [] })
    }
  })
  expect(recoverParent).toHaveBeenCalledExactlyOnceWith('parent', expect.objectContaining({ text: 'Edited parent', images: [parentImage] }))
  expect(useAppStore.getState().composerDrafts.mine).toBe('Edited side')
  expect(host.textContent).not.toContain('parent.png')
})

describe('an applet in a side chat', () => {
  const applet = (id: string, title: string) => ({ appletId: id, revisionId: `${id}-r1`, sourceHash: `${id}-hash`, title, description: '' })
  const reply = (id: string, reference: ReturnType<typeof applet>) => ({
    id, role: 'assistant', content: '', timestamp: '2026-11-18T10:01:00.000Z', presentationParts: [{ type: 'applet', reference }]
  }) as ChatMessage
  const mainApplet = applet('a-main', 'Build times')
  const sideApplet = applet('a-side', 'Speech settings')
  const mount = vi.fn<(input: { threadId: string; appletId: string }) => Promise<unknown>>()

  /** Which thread each applet was asked from, as `applet@thread`. */
  const asked = () => mount.mock.calls.map(([input]) => `${input.appletId}@${input.threadId}`)
  const card = (title: string) => host.querySelector(`section[aria-label="Applet: ${title}"]`)!
  const button = (within: Element, label: string) => [...within.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!
  const click = (element: Element) => act(async () => (element as HTMLElement).click())

  beforeEach(() => {
    // Every applet is on screen as soon as it is drawn.
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly report: (entries: unknown[]) => void) {}
      observe(target: Element) { this.report([{ target, isIntersecting: true }]) }
      unobserve() {}
      disconnect() {}
    })
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    mount.mockReset().mockRejectedValue(new Error('The applet stopped.'))
    ;(window as unknown as { mousse: unknown }).mousse = bridge({
      threads: { focus },
      orchestrator: { getMessages, pendingQuestions: async () => [] },
      queue: { list: listQueue },
      settings: { get: async () => getDefaultSettings(), getOptions: async () => ({ llmProviders: [] }) },
      platformRequest: { request: platformRequest },
      applets: { mount, onEvent: () => () => undefined }
    })
    getMessages.mockResolvedValue([ASKED, reply('m-side', sideApplet)])
    useAppStore.setState({ messages: [ASKED, reply('m-main', mainApplet)], composerDrafts: {} })
    useSideChatsStore.getState().open('parent', 'mine')
  })

  /** The open thread with its side panel, as the window shows them. */
  function Window() {
    const view = useAppStore((state) => state.mainView)
    return createElement(Fragment, null, createElement(OrchestratorChat), createElement(view === 'documents' ? DocumentPanel : SideChatsPanel))
  }

  it('is asked from the side chat, and its repair text goes to the side chat\'s draft, beside the open thread\'s own applet', async () => {
    await act(async () => root.render(createElement(Window)))
    await vi.waitFor(() => expect(asked().sort()).toEqual(['a-main@parent', 'a-side@mine']))

    await click(button(card('Speech settings'), 'Ask the assistant to fix this'))
    expect(useAppStore.getState().composerDrafts.mine).toContain('a-side')
    expect(useAppStore.getState().composerDrafts.parent).toBeUndefined()

    await click(button(card('Build times'), 'Ask the assistant to fix this'))
    expect(useAppStore.getState().composerDrafts.parent).toContain('a-main')
    expect(useAppStore.getState().composerDrafts.mine).not.toContain('a-main')
  })

  it('opens in the open thread\'s Documents tab as the side chat\'s, and its repair text leads back to the side chat', async () => {
    await act(async () => root.render(createElement(Window)))
    await vi.waitFor(() => expect(asked()).toContain('a-side@mine'))
    mount.mockClear()

    await click(button(card('Speech settings'), 'Speech settings'))
    const panel = host.querySelector('.document-panel')!
    await vi.waitFor(() => expect(asked()).toContain('a-side@mine'))
    expect(asked()).not.toContain('a-side@parent')

    await click(button(panel, 'Ask the assistant to fix this'))
    expect(useAppStore.getState().composerDrafts.mine).toContain('a-side')
    expect(useAppStore.getState().composerDrafts.parent).toBeUndefined()
    expect(useAppStore.getState().mainView).toBe('sideChats')
  })

  it.each(['deleted', 'archived'])('offers no fix request once its side chat is %s, in the chat or the Documents tab', async (how) => {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(TranscriptThread.Provider, { value: 'mine' }, createElement(AppletCard, { reference: sideApplet })), createElement(DocumentPanel))))
    await act(async () => { useAppStore.getState().openAppletDocument('mine', sideApplet) })
    const fixes = () => [...host.querySelectorAll('button')].filter((item) => item.textContent?.trim() === 'Ask the assistant to fix this').length
    await vi.waitFor(() => expect(fixes()).toBe(2))

    await act(async () => useAppStore.setState(({ threads }) => ({
      threads: how === 'deleted'
        ? threads.filter((thread) => thread.id !== 'mine')
        : threads.map((thread) => thread.id === 'mine' ? { ...thread, archivedAt: '2026-11-18T11:00:00.000Z' } : thread)
    })))
    expect(host.textContent).toContain('The applet stopped.')
    expect(fixes()).toBe(0)
  })

  it('is never asked from the thread its list shows next, while its row is on the way out', async () => {
    const list = (threadId: string) => createElement(TranscriptThread.Provider, { value: threadId }, createElement(AppletCard, { reference: sideApplet }))
    await act(async () => root.render(list('mine')))
    expect(asked()).toEqual(['a-side@mine'])
    await act(async () => root.render(list('theirs')))
    expect(asked()).toEqual(['a-side@mine'])
  })
})

describe('/sidechat in the thread\'s composer', () => {
  const mainComposer = () => [...host.querySelectorAll<HTMLTextAreaElement>('textarea.composer-input')].find((node) => !node.closest('[data-side-chat]'))!
  const sideComposer = () => host.querySelector<HTMLTextAreaElement>('[data-side-chat] textarea.composer-input')
  const press = (key: string) => act(async () => { mainComposer().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  // Typed and sent with Enter; Escape first closes the `/` list a bare command opens.
  const send = async (value: string) => {
    await act(async () => {
      const node = mainComposer()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value)
      node.setSelectionRange(value.length, value.length)
      node.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await press('Escape')
    await press('Enter')
  }
  // The new side chat reaches the thread list after it is made, as it does from the service.
  const listed = () => act(async () => useAppStore.setState((state) => ({ threads: [...state.threads, thread('fresh', 'New chat', sideOf('parent'))] })))

  beforeEach(() => {
    Element.prototype.scrollIntoView ??= () => undefined
    getMessages.mockResolvedValue([])
    newSideChat.mockResolvedValue({ threadId: 'fresh' })
    useAppStore.setState({ openedSurfaceKinds: [], mainView: 'files', mainAreaOpen: false })
  })

  const mount = () => act(async () => root.render(createElement(Fragment, null, createElement(OrchestratorChat), createElement(SideChatsPanel))))

  it('opens a new side chat in the panel with the question sent as its first message, and sends nothing to the thread', async () => {
    await mount()
    await send('/sidechat what does X mean?')
    expect(newSideChat).toHaveBeenCalledExactlyOnceWith('parent')
    await listed()
    await vi.waitFor(() => expect(sendToThread).toHaveBeenCalledWith('fresh', expect.objectContaining({ content: 'what does X mean?' })))
    expect(sendToThread).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState()).toMatchObject({ mainView: 'sideChats', mainAreaOpen: true, activeThreadId: 'parent', messages: [ASKED] })
    expect(mainComposer().value).toBe('')
    expect(document.activeElement).toBe(sideComposer())
  })

  it('opens an empty side chat with its box focused when no question is given', async () => {
    await mount()
    await send('/sidechat')
    await listed()
    await vi.waitFor(() => expect(document.activeElement).toBe(sideComposer()))
    expect(sideComposer()!.value).toBe('')
    expect(sendToThread).not.toHaveBeenCalled()
  })

  it('keeps the typed text and says why when the thread has nothing to fork yet', async () => {
    newSideChat.mockRejectedValue(Object.assign(new Error('no run'), { code: 'no_forkable_run' }))
    await mount()
    await send('/sidechat why?')
    expect(host.textContent).toContain('Nothing to fork yet: send this thread a message first.')
    expect(mainComposer().value).toBe('/sidechat why?')
    expect(sideComposer()).toBeNull()
    expect(sendToThread).not.toHaveBeenCalled()
  })
})

describe('the Side chats panel of a thread on another computer', () => {
  const NODE = newId('node')
  const PARENT = `${NODE}:parent`
  const SIDE = `${NODE}:side`
  const there = (id: string, name: string, lineage?: ThreadLineage, over: Partial<Thread> = {}) => thread(id, name, lineage, { node: NODE, ...over })

  it('forks the thread there, and holds an open side chat in view before reading it, on that computer\'s models', async () => {
    // That computer's models; this computer has none of them.
    platformRequest.mockImplementation((method) => method === 'bridge.hub.composerOptions'
      ? Promise.resolve({ providers: [{ id: 'studio-pi', instanceId: 'pi:studio-pi', label: 'Pi on Studio', models: [{ id: 'big', label: 'Big Model' }] }], defaultModel: null })
      : never())
    useAppStore.setState({ activeThreadId: PARENT, threads: [there(PARENT, 'Fix the build')] })
    useAppStore.getState().openSurfaceKind('sideChats')
    render()
    expect(text(host.querySelector('.side-chats-empty > p'))).toBe('Ask on the side. Nothing here joins this thread.')

    newSideChat.mockResolvedValue({ threadId: SIDE })
    let hold!: () => void
    focus.mockImplementationOnce(() => new Promise<void>((resolve) => { hold = resolve }))
    getMessages.mockResolvedValue([])
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.side-chats-new')!.click()
    })
    expect(newSideChat).toHaveBeenCalledWith(PARENT)
    // It opens once that computer's list carries it.
    await act(async () => useAppStore.setState((state) => ({
      threads: [...state.threads, there(SIDE, 'New chat', sideOf(PARENT), { modelOverride: { instanceId: 'pi:studio-pi', llmProvider: 'studio-pi', model: 'big' } })]
    })))
    expect(host.querySelector('[data-side-chat]')).not.toBeNull()
    expect(focus).toHaveBeenCalledWith(SIDE, true)
    expect(getMessages).not.toHaveBeenCalled()
    await act(async () => { hold() })
    expect(getMessages).toHaveBeenCalledWith(SIDE)
    expect(host.querySelector('.composer-model-btn')?.getAttribute('aria-label')).toBe('Model: Big Model')

    // Back to the list: the side chat is let go.
    act(() => tab().querySelector<HTMLButtonElement>('.main-view-tab-select')!.click())
    expect(host.querySelector('[data-side-chat]')).toBeNull()
    expect(focus).toHaveBeenLastCalledWith(SIDE, false)
  })

  it("tags the owner's bots with @ by the ids that name them on that computer, as a thread's composer does", async () => {
    const SELF = 'nod_sidechatdesk00000000000000'
    Element.prototype.scrollIntoView ??= () => undefined
    const look = { colour: 'teal', accessory: 'cap' }
    useBotsStore.setState({ bots: [
      { id: 'alpha', name: 'Alpha', description: 'Reviews pull requests.', look },
      { id: `${NODE}:far`, name: 'Comet', description: 'Plans trips.', look, lives: { node: NODE, name: 'Studio' } }
    ] as never, loaded: true })
    useComputersStore.setState({ devices: [{ node: SELF, name: 'Desk', self: true }] } as never)
    getMessages.mockResolvedValue([])
    useAppStore.setState({ activeThreadId: PARENT, threads: [there(PARENT, 'Fix the build'), there(SIDE, 'Why', sideOf(PARENT))] })
    useSideChatsStore.setState({ openByParent: { [PARENT]: SIDE }, transcripts: { [SIDE]: [] } })
    render()
    await act(async () => undefined)
    const composer = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), value)
      composer().setSelectionRange(value.length, value.length)
      composer().dispatchEvent(new Event('input', { bubbles: true }))
    })
    const press = (key: string) => act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    const rows = () => [...host.querySelectorAll('#composer-command-suggestions [role="option"] .composer-suggestion-text')].map((row) => row.textContent)

    await type('ask @')
    expect(host.querySelector('#composer-command-suggestions')?.getAttribute('aria-label')).toBe('Bots to tag')
    expect(rows()).toEqual(['AlphaReviews pull requests.', 'CometStudio · Plans trips.'])
    await type('ask @Alpha')
    await press('Enter')
    await type(`${composer().value}and @Comet`)
    await press('Enter')
    await type(`${composer().value}now`)
    await press('Enter')
    await act(async () => undefined)
    // This computer's bot by this computer's node; the side chat's own computer's bot by its own id there.
    expect(sendToThread).toHaveBeenCalledWith(SIDE, expect.objectContaining({ content: `ask [@Alpha](mousse://bot/${SELF}:alpha) and [@Comet](mousse://bot/${NODE}:far) now` }))
  })
})
