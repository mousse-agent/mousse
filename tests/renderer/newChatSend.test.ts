// @vitest-environment jsdom
/**
 * A new chat's first messages (`lib/newChatSends.ts`), with the composer, the queue and the thread list as the window
 * shows them, over a service that holds, refuses or loses the answer of a create or a send. From the click the chat has
 * its own id, row and message; what goes out goes once and in order, and what does not is back in its chat's box.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { isUnmadeChat } from '../../src/renderer/lib/newChats'
import { parseQualifiedId } from '../../src/shared/threadRef'
import { withThreadRow, type Project, type Thread } from '../../src/shared/types'
import { idOfCreate } from './requestedThread'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create, Fragment: Both } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  const { QueuedMessages } = await import('../../src/renderer/components/QueuedMessages')
  return {
    MousseAgentChatShell: ({ composer, queue }: { composer: never; queue: never }) =>
      create(ComposerNoticeProvider, null, create(Both, null, queue ? create(QueuedMessages, { queue }) : null, composer))
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('@xterm/xterm', () => import('./xtermStub'))
vi.mock('@xterm/addon-fit', () => import('./xtermStub'))
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const PROFILE = 'prf_test'
const project: Project = { id: 'p1', name: 'Orchard', path: '/work/orchard', createdAt: '', order: 0 }
const at = '2026-11-05T10:00:00.000Z'
const other: Thread = { id: 'other', name: 'Other chat', projectId: 'p1', createdAt: at, updatedAt: at, startedAt: at, order: 0 }

let root: Root
let host: HTMLElement
/** Each call the window made, in order: `section.method` and what it was given. */
let calls: Array<{ name: string; args: unknown[] }>
/** The service: the threads it has, the messages it took, and what a test does to its answers. */
let service: {
  threads: Map<string, Thread>
  taken: Array<{ threadId: string; content: string; requestId: string }>
  /** Runs before the service does the call; what it throws is the refusal. */
  before: { create?: () => unknown; send?: (content: string) => unknown }
  /** Runs once the service did it; what it throws is a lost answer. */
  after: { create?: () => unknown; send?: (request: { await?: 'ack' }) => unknown }
  /** Stop: ends the turn of each message that is still being set up, whose send is then refused. */
  stop?: () => void
}
/** What another computer offers a new chat. */
const COMPUTER = {
  providers: [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }],
  defaultModel: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permission: { defaultMode: 'ask' }
}
const lost = () => { throw Object.assign(new Error('No answer came'), { code: 'outcome_uncertain' }) }

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (name: string, answers: Record<string, unknown>): unknown => new Proxy(answers, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (key.startsWith('on')) return () => () => undefined
      const answer = (target[key] ?? pending) as (...args: unknown[]) => unknown
      return (...args: unknown[]) => {
        calls.push({ name: `${name}.${key}`, args })
        return answer(...args)
      }
    }
  })
  const sections: Record<string, unknown> = {
    settings: section('settings', {
      get: async () => ({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permissions: { defaultMode: 'accept_edits' }, integrations: { skills: { enabledSkills: [] } } }),
      getOptions: async () => ({ themes: [], accentColors: [], llmProviders: [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5' }] }], agentTypes: [] })
    }),
    skills: section('skills', { list: async () => ({ skills: [] }) }),
    threads: section('threads', {
      create: async (_name: unknown, projectId: string | undefined, opts: { requestId?: string; started?: boolean; localOnly?: boolean; worktreeEnabled?: boolean }) => {
        await service.before.create?.()
        const id = await idOfCreate(opts)
        const thread = service.threads.get(id) ?? {
          id, name: 'New Chat', createdAt: at, updatedAt: at, order: 0, settingsRevision: 0, worktreeEnabled: opts.worktreeEnabled, ...(projectId ? { projectId } : {}), ...(opts.localOnly ? { localOnly: true } : {}),
          ...(opts.started ? { startedAt: at, firstSendPending: true } : {})
        }
        service.threads.set(id, thread)
        await service.after.create?.()
        return thread
      },
      select: async () => undefined,
      get: async (id: string) => service.threads.get(id) ?? null,
      applyModel: async (id: string, model: Thread['modelOverride'], revision: number) => {
        const thread = { ...service.threads.get(id)!, modelOverride: model, settingsRevision: revision + 1 }
        service.threads.set(id, thread)
        return { ok: true, thread }
      },
      setModel: async (id: string, model: Thread['modelOverride']) => {
        const thread = { ...service.threads.get(id)!, modelOverride: model, settingsRevision: (service.threads.get(id)!.settingsRevision ?? 0) + 1 }
        service.threads.set(id, thread)
        return thread
      },
      archive: async (id: string) => { if (!service.threads.has(id)) throw new Error('Thread not found') },
      delete: async (id: string) => { service.threads.delete(id) },
      attachmentPath: async (file: File) => `/Downloads/${file.name}`,
      keepAttachment: async (threadId: string, path: string) => path.replace('/Downloads/', `/kept/${threadId}/`)
    }),
    fileDrag: section('fileDrag', { pathOf: () => '' }),
    queue: section('queue', { list: async () => [] }),
    orchestrator: section('orchestrator', {
      isTurnActive: async () => false,
      abort: async () => { service.stop?.(); return true },
      sendToThread: async (threadId: string, request: { content: string; requestId: string; await?: 'ack'; expect?: { settingsRevision?: number } }) => {
        await service.before.send?.(request.content)
        if (!service.threads.has(threadId)) throw Object.assign(new Error('Thread not found'), { code: 'thread_not_found' })
        if (request.expect && request.expect.settingsRevision !== service.threads.get(threadId)!.settingsRevision)
          throw Object.assign(new Error('The model changed.'), { code: 'thread_settings_changed' })
        // The same request again is the same message.
        if (!service.taken.some(({ requestId }) => requestId === request.requestId)) service.taken.push({ threadId, content: request.content, requestId: request.requestId })
        await service.after.send?.(request)
        return { message: '', actions: [] }
      }
    }),
    platformRequest: section('platformRequest', {
      request: async (method: string, params: { clientRequestId?: string }) =>
        method === 'bridge.hub.composerOptions' ? COMPUTER : method === 'orchestrator.sendAccepted' ? { accepted: service.taken.some(({ requestId }) => requestId === params.clientRequestId) } : pending()
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section(key, {})
      return target[key]
    }
  })
}

const app = async () => (await import('../../src/renderer/stores/appStore')).useAppStore
const settle = async (rounds = 25) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
/** The box of the chat on screen. */
const input = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
const rows = () => [...host.querySelectorAll('[data-thread-id]')].map((row) => row.getAttribute('data-thread-id')!)
const queued = () => [...host.querySelectorAll('.queued-message')].map((row) => row.textContent)
const created = () => calls.filter(({ name }) => name === 'threads.create').map(({ args }) => args[2] as { requestId: string })

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const enter = () => act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
async function send(text: string): Promise<void> {
  await type(text)
  await enter()
  await settle(3)
}

/** Makes the service hold its answers to `what` until the returned function runs. */
function hold(what: 'create' | 'send'): () => Promise<void> {
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  service.before[what] = () => held
  return async () => {
    release()
    delete service.before[what]
    await settle()
  }
}

/** Has the service take each message and set up its worktree, until a Stop or `fail` refuses it: no turn started. */
function setUp(): { shown: (id: string) => Promise<void>; fail: (error: Error) => Promise<void> } {
  let refuse: Array<(error: Error) => void> = []
  const end = (error: Error) => { for (const each of refuse.splice(0)) each(error) }
  // A send that asked only for its acknowledgement (`await`) is answered before the setup.
  service.after.send = (request) => request.await ? undefined : new Promise((_resolve, reject) => { refuse = [...refuse, reject] })
  service.stop = () => end(Object.assign(new Error('The thread was stopped before this message started.'), { code: 'thread_stopped' }))
  return {
    shown: async (id) => {
      const store = await app()
      await act(async () => store.getState().setTurnState({ threadId: id, phase: 'queued', turnId: 'r1', updatedAt: at }))
      await settle()
    },
    fail: async (error) => { await act(async () => end(error)); await settle() }
  }
}
async function quickAction(payload: string): Promise<void> {
  const { executeQuickAction } = await import('../../src/renderer/lib/executeQuickAction')
  const { createQuickAction } = await import('../../src/renderer/lib/quickActions')
  return executeQuickAction(createQuickAction({ label: 'Review', kind: 'send-current', payload }), PROFILE)
}
/** The Actions list: `press` clicks an action there, which goes as the one run at a time that list allows. */
async function actionsList() {
  const { createQuickAction } = await import('../../src/renderer/lib/quickActions')
  const { useQuickActionsStore } = await import('../../src/renderer/stores/quickActionsStore')
  return {
    action: (payload: string, kind: 'send-current' | 'send-new-chat' = 'send-current') => createQuickAction({ label: payload, kind, payload }),
    press: async (action: ReturnType<typeof createQuickAction>) => {
      await act(async () => { void useQuickActionsStore.getState().runAction(action, PROFILE) })
      await settle()
      return useQuickActionsStore.getState().runs[PROFILE]
    }
  }
}
const stop = async () => { await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label^="Stop"]')!.click() }); await settle() }
async function attach(name: string): Promise<void> {
  const file = new File(['%PDF'], name, { type: 'application/pdf' })
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }], files: [file], types: [], getData: () => '' } })
  await act(async () => { input().dispatchEvent(paste) })
  await settle()
}
const selected = (id: string) => calls.filter(({ name, args }) => name === 'threads.select' && args[0] === id).length

/** Opens the app on an empty new chat in the project, beside one other chat. */
async function open(workspace: Record<string, unknown> = {}, projects = [project]) {
  const store = await app()
  store.setState({
    projects, threads: [other], activeThreadId: null, messages: [], composerWorkspaceDrafts: { __blank__: { projectId: 'p1', worktreeEnabled: false, ...workspace } }
  })
  await showApp()
  return store
}

async function showApp(): Promise<void> {
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
  const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
  await act(async () => root.render(createElement(Fragment, null, createElement(ThreadsSidebar), createElement(OrchestratorChat), createElement(ToastHost))))
  await settle()
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => {
  await import('../../src/renderer/components/OrchestratorChat')
  await import('../../src/renderer/components/ThreadsSidebar')
}, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  window.localStorage.clear()
  calls = []
  service = { threads: new Map([[other.id, other]]), taken: [], before: {}, after: {} }
  stubBridge()
  const store = await app()
  store.getState().activateProfile(PROFILE)
  store.setState({ profileReady: true, workspaceReady: true, loading: false, newChats: {}, threads: [], composerDrafts: {}, pendingPromptSends: {}, turnStates: {}, threadActivity: {}, sendsAwaitingReconnect: {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  // Another profile ends what a test left waiting.
  const store = await app()
  await act(async () => store.getState().activateProfile('prf_elsewhere'))
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('Send in a new chat', () => {
  it('gives the chat its id, row and message in the click, asks nothing about it, and keeps all three once it is made', async () => {
    const release = hold('create')
    const store = await open()
    await type('Plan the release notes')
    await enter()
    const id = store.getState().activeThreadId!
    const [shown] = store.getState().messages
    expect(shown).toMatchObject({ role: 'user', content: 'Plan the release notes' })
    expect(rows()).toEqual([id, 'other'])
    expect(host.querySelector(`[data-thread-id="${id}"]`)!.textContent).toContain('Plan the release notes')
    expect(input().value).toBe('')
    await settle()
    expect(await idOfCreate(created()[0])).toBe(id)
    expect(calls.filter(({ args }) => JSON.stringify(args)?.includes(id))).toEqual([])

    await release()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Plan the release notes' })])
    expect(store.getState().activeThreadId).toBe(id)
    // One copy, the one shown at the click: the same row, and the same time to count Working from.
    expect(store.getState().messages).toEqual([expect.objectContaining({ id: shown!.id, timestamp: shown!.timestamp })])
    expect(store.getState().newChats).toEqual({})
  })

  it('sends three messages in a row in their order, each once, with the later ones in the queue until the first is taken', async () => {
    const releaseCreate = hold('create')
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    await send('Second')
    await send('Third')
    expect(input().value).toBe('')
    expect(store.getState().messages.map(({ content }) => content)).toEqual(['First'])
    expect(queued().map((text) => ['Second', 'Third'].find((word) => text!.includes(word)))).toEqual(['Second', 'Third'])
    expect(created()).toHaveLength(1)

    const releaseSend = hold('send')
    await releaseCreate()
    // The service has the chat, not its first message: nothing passes it.
    expect(calls.filter(({ name }) => name === 'orchestrator.sendToThread')).toHaveLength(1)
    await releaseSend()
    expect(service.taken.map(({ threadId, content }) => [threadId, content])).toEqual([[id, 'First'], [id, 'Second'], [id, 'Third']])
  })

  it('goes to its own chat when another one is opened meanwhile, and nothing moves on screen as it does', async () => {
    const release = hold('create')
    const store = await open()
    await send('Plan the release notes')
    const id = store.getState().activeThreadId!
    await act(async () => store.getState().switchToThread('other'))
    await type('Half a thought')
    await release()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Plan the release notes' })])
    expect(store.getState().activeThreadId).toBe('other')
    expect(input().value).toBe('Half a thought')
    expect(store.getState().messages).toEqual([])
    expect(rows()).toContain(id)
  })

  it('has panels that ask nothing about it until it is made, and show no error', async () => {
    const release = hold('create')
    const store = await open()
    const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
    const { ChangesPanel } = await import('../../src/renderer/components/changes/ChangesPanel')
    const { PullRequestPanel } = await import('../../src/renderer/components/PullRequestPanel')
    const { ThreadSideCard } = await import('../../src/renderer/components/sideCard/ThreadSideCard')
    const { ProjectTerminalPanel } = await import('../../src/renderer/components/ProjectTerminalPanel')
    await send('Plan the release notes')
    const id = store.getState().activeThreadId!
    const panels = document.body.appendChild(document.createElement('div'))
    const panelRoot = createRoot(panels)
    const asked = () => calls.filter(({ args }) => JSON.stringify(args)?.includes(id)).map(({ name, args }) => name === 'platformRequest.request' ? String(args[0]) : name)
    store.setState({ sideCardFits: true, sideCardOn: true, mainAreaOpen: false })
    await act(async () => panelRoot.render(createElement(Fragment, null, ...[FilesPanel, ChangesPanel, PullRequestPanel, ThreadSideCard, ProjectTerminalPanel].map((Panel, key) => createElement(Panel as () => never, { key })))))
    await settle()
    expect(asked()).toEqual([])
    expect(panels.textContent).not.toMatch(/not found|couldn’t|could not|failed/i)
    await release()
    // Once it is there each reads it, as for any chat.
    expect(asked().length).toBeGreaterThan(5)
    act(() => panelRoot.unmount())
  })

  it('keeps what is done in its panels with it while it is not made: the side card’s pick, an opened file and Changes', async () => {
    service.before.create = () => { throw new Error('The disk is full.') }
    const store = await open()
    const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
    const { ChangesPanel } = await import('../../src/renderer/components/changes/ChangesPanel')
    const { ThreadSideCard } = await import('../../src/renderer/components/sideCard/ThreadSideCard')
    const { routeLink } = await import('../../src/renderer/utils/chatLinks')
    const { fileWorkspaceScope, useFileWorkspaceStore } = await import('../../src/renderer/stores/filesStore')
    const { useChangesStore } = await import('../../src/renderer/stores/changesStore')
    const { createQuickAction } = await import('../../src/renderer/lib/quickActions')
    const { useQuickActionsStore } = await import('../../src/renderer/stores/quickActionsStore')
    useQuickActionsStore.setState({ profileId: PROFILE, actions: [createQuickAction({ label: 'Review the orchard', kind: 'send-current', payload: 'Review it', projectId: 'p1' })] })
    await send('Plan the release notes')
    await settle()
    const id = store.getState().activeThreadId!
    expect(isUnmadeChat(store.getState(), id)).toBe(true)
    const panels = document.body.appendChild(document.createElement('div'))
    const panelRoot = createRoot(panels)
    store.setState({ sideCardFits: true, sideCardOn: true, mainAreaOpen: false })
    await act(async () => panelRoot.render(createElement(Fragment, null, createElement(FilesPanel), createElement(ChangesPanel), createElement(ThreadSideCard))))
    await settle()

    await act(async () => panels.querySelector<HTMLButtonElement>('.side-card-device-button')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((row) => row.textContent!.includes('New worktree'))!.click())
    expect(store.getState().composerWorkspaceDrafts[id]).toMatchObject({ projectId: 'p1', worktreeEnabled: true })
    expect(store.getState().composerWorkspaceDrafts.__blank__?.worktreeEnabled).not.toBe(true)
    // Its project's quick actions, run from there.
    expect(panels.querySelector('.side-card-action-list')?.textContent).toContain('Review the orchard')

    await act(async () => { routeLink('docs/notes.md') })
    await settle()
    expect(useFileWorkspaceStore.getState().workspaces[fileWorkspaceScope(PROFILE, id, 'p1')]?.openPaths).toEqual(['/work/orchard/docs/notes.md'])
    expect(panels.textContent).toContain('notes.md')

    // The link's menu names the same file, and nothing selects the chat there.
    expect(await (await import('../../src/renderer/components/FileLinkMenu')).localLinkPath('docs/notes.md')).toBe('/work/orchard/docs/notes.md')
    await act(async () => (await import('../../src/renderer/lib/threadActions')).selectOrSettle(id))

    await act(async () => useChangesStore.getState().openUncommitted(id))
    await settle()
    // The panel took the request, as the chat's own.
    expect(useChangesStore.getState().byThread[id]).toMatchObject({ scopeId: 'uncommitted' })
    expect(useChangesStore.getState().byThread[id]?.requested).toBeUndefined()
    expect(calls.filter(({ name, args }) => name !== 'threads.create' && JSON.stringify(args)?.includes(id))).toEqual([])
    act(() => panelRoot.unmount())
  })

  it('says that its folder on another computer is unavailable when a file link is opened before it is made there', async () => {
    service.before.create = () => { throw new Error('The disk is full.') }
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const store = await open({ projectId: `${node}:repo`, node, worktreeEnabled: false }, [project, { ...project, id: `${node}:repo`, node }])
    await send('Plan the release notes')
    await settle()
    const id = store.getState().activeThreadId!
    const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
    const { routeLink } = await import('../../src/renderer/utils/chatLinks')
    const panels = document.body.appendChild(document.createElement('div'))
    const panelRoot = createRoot(panels)
    await act(async () => panelRoot.render(createElement(FilesPanel)))
    await act(async () => { routeLink('docs/notes.md') })
    await settle()
    expect(document.body.textContent).toMatch(/The thread’s folder on .* is unavailable\./)
    expect(calls.filter(({ args }) => JSON.stringify(args)?.includes(parseQualifiedId(id)!.id))).toEqual([])
    act(() => panelRoot.unmount())
  })

  it.each([['made', 'create'], ['taken', 'send']] as const)('keeps a model picked before it is %s for the next message', async (_until, what) => {
    const release = hold(what)
    const store = await open()
    await send('First')
    await settle()
    const id = store.getState().activeThreadId!
    await act(async () => { host.querySelector<HTMLButtonElement>('.composer-model-btn')!.click() })
    const row = [...document.querySelectorAll<HTMLElement>('.model-picker-row')].find((entry) => entry.textContent!.includes('Sonnet 5'))!
    await act(async () => { row.querySelector<HTMLButtonElement>('.model-picker-row-main')!.click() })
    await settle()
    expect(calls.filter(({ name }) => name === 'threads.setModel')).toEqual([])
    await release()
    // The first goes on the model it was sent on; the chat is then on the picked one.
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'First' })])
    const [sent, picked] = calls.filter(({ name }) => ['orchestrator.sendToThread', 'threads.setModel'].includes(name))
    expect(sent!.args[1]).toMatchObject({ expect: { model: { model: 'opus' } } })
    expect(picked!.args).toEqual([id, expect.objectContaining({ model: 'sonnet' })])
    expect(host.querySelector('.composer-model-btn')!.getAttribute('aria-label')).toBe('Model: Sonnet 5')
  })

  it.each([['made', 'create'], ['taken', 'send']] as const)('refuses a quick action until its own first message is %s', async (_until, what) => {
    const release = hold(what)
    await open()
    await send('Plan the release notes')
    await settle()
    const { threadForTerminal, WorkspaceBusyError } = await import('../../src/renderer/lib/executeQuickAction')
    await expect(threadForTerminal(PROFILE, () => undefined)).rejects.toBeInstanceOf(WorkspaceBusyError)
    await expect(quickAction('Review this')).rejects.toBeInstanceOf(WorkspaceBusyError)
    await release()
    expect(created()).toHaveLength(1)
  })

  it.each([['its message', 'send'], ['its terminal', 'terminal']] as const)('lets a quick action run after its create failed: %s goes to that same chat, and the words stay in the box', async (_what, kind) => {
    service.before.create = () => { throw new Error('The disk is full.') }
    const store = await open()
    await send('Plan the release notes')
    await settle()
    const id = store.getState().activeThreadId!
    delete service.before.create
    if (kind === 'send') await act(async () => quickAction('Review this'))
    else {
      const { threadForTerminal } = await import('../../src/renderer/lib/executeQuickAction')
      await act(async () => { expect(await threadForTerminal(PROFILE, () => { throw new Error('The chat keeps its id.') })).toBe(id) })
    }
    await settle()
    expect([...service.threads.keys()]).toEqual(['other', id])
    expect(service.taken.map(({ threadId, content }) => [threadId, content])).toEqual(kind === 'send' ? [[id, 'Review this']] : [])
    expect(input().value).toBe('Plan the release notes')
  })

  it('sends what is typed behind a quick action after it, and one Stop gives both back in their order', async () => {
    const release = hold('create')
    const store = await open()
    let running!: Promise<void>
    await act(async () => { running = quickAction('Review this') })
    await settle(3)
    const id = store.getState().activeThreadId!
    expect(rows()).toContain(id)
    await send('And the tests')
    expect(queued()).toEqual([expect.stringContaining('And the tests')])
    await stop()
    expect(input().value).toBe('Review this\n\nAnd the tests')
    await release()
    await running
    expect(service.taken).toEqual([])
    await enter()
    await settle()
    expect(created()).toHaveLength(1)
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Review this\n\nAnd the tests' })])
  })
})

describe('a message that cannot go', () => {
  it('returns to its chat’s box with the ones after it, in their order, and the reason; Send then makes that same chat', async () => {
    let fail!: () => void
    service.before.create = () => new Promise((_resolve, reject) => { fail = () => reject(new Error('The service did not answer.')) })
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    await send('Second')
    await type('And a third')
    await act(async () => fail())
    await settle()
    expect(input().value).toBe('First\n\nSecond\n\nAnd a third')
    expect(host.textContent).toContain('The service did not answer.')
    expect(store.getState().messages).toEqual([])
    expect(queued()).toEqual([])
    expect(service.taken).toEqual([])
    // Still a chat of the window, though the service has none.
    expect(rows()).toEqual([id, 'other'])

    delete service.before.create
    await enter()
    await settle()
    expect(created().map(({ requestId }) => requestId)).toEqual(Array(2).fill(created()[0]!.requestId))
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'First\n\nSecond\n\nAnd a third' })])
  })

  it('returns to its own chat, not to the one on screen, and says so there, with its files', async () => {
    let fail!: () => void
    service.before.create = () => new Promise((_resolve, reject) => { fail = () => reject(new Error('The service did not answer.')) })
    const store = await open()
    await attach('report.pdf')
    await send('Sum this up')
    const id = store.getState().activeThreadId!
    expect(host.querySelector('.composer-frame, form')?.textContent ?? '').not.toContain('report.pdf')
    await act(async () => store.getState().switchToThread('other'))
    await act(async () => fail())
    await settle()
    expect(input().value).toBe('')
    expect(document.body.textContent).toContain('The service did not answer.')
    await act(async () => store.getState().switchToThread(id))
    await settle()
    expect(input().value).toBe('Sum this up')
    delete service.before.create
    await enter()
    await settle()
    // The file goes as the copy kept with the chat, which exists only since the chat does.
    expect(service.taken.map(({ content }) => content)).toEqual([`Sum this up\n\n[Attached files: report.pdf (/kept/${id}/report.pdf)]`])
  })

  it('returns when the chat was made but its message refused, and goes on that chat when sent again', async () => {
    service.before.send = () => { throw new Error('The model is not available.') }
    const store = await open()
    await send('Plan the release notes')
    await settle()
    const id = store.getState().activeThreadId!
    expect(input().value).toBe('Plan the release notes')
    expect(host.textContent).toContain('The model is not available.')
    delete service.before.send
    await enter()
    await settle()
    expect(created()).toHaveLength(1)
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id })])
  })
})

describe('messages that come back', () => {
  it('leave the box when a quick action that failed twice works, and what was typed stays', async () => {
    service.before.create = () => { throw new Error('The disk is full.') }
    await open()
    await type('Half a thought')
    await act(async () => { await quickAction('Review this').catch(() => undefined) })
    await act(async () => { await quickAction('Review this').catch(() => undefined) })
    expect(input().value).toBe('Review this\n\nHalf a thought')
    delete service.before.create
    await act(async () => quickAction('Review this'))
    await settle()
    expect(service.taken).toEqual([expect.objectContaining({ content: 'Review this' })])
    expect(input().value).toBe('Half a thought')
  })

  it('leave the box when the action they are from runs after a restart, which put them there', async () => {
    const store = await open()
    await act(async () => store.getState().setComposerDraft(null, 'Review this'))
    await act(async () => quickAction('Review this'))
    await settle()
    expect(service.taken).toEqual([expect.objectContaining({ content: 'Review this' })])
    expect(input().value).toBe('')
  })

  it('are both in the box when they have the same words', async () => {
    let refuse!: (error: Error) => void
    service.before.create = () => new Promise((_resolve, reject) => { refuse = reject })
    await open()
    await send('Hi')
    await send('Hi')
    await act(async () => refuse(new Error('The disk is full.')))
    await settle()
    expect(input().value).toBe('Hi\n\nHi')
  })

  it('leave what was typed since as it was, also when it begins as an earlier one did', async () => {
    const { withWordsBack } = await import('../../src/renderer/lib/newChatSends')
    expect(withWordsBack('t1', 1, 'Hi', '')).toBe('Hi')
    // Sent again and taken; then another one comes back ahead of new words.
    expect(withWordsBack('t1', 2, 'Read it', 'High tide is at nine')).toBe('Read it\n\nHigh tide is at nine')
  })
})

describe('a message the service took and then did not run', () => {
  it('is back in the box with its file after a Stop while its worktree is set up, and goes again as the first of that chat', async () => {
    const setup = setUp()
    const store = await open()
    await attach('report.pdf')
    await send('Sum this up')
    await settle()
    const id = store.getState().activeThreadId!
    await setup.shown(id)
    // The service has it: the next message may follow.
    expect(store.getState().newChats).toEqual({})
    await stop()
    expect(input().value).toBe('Sum this up')
    expect(host.textContent).toContain('report.pdf')
    expect(store.getState().messages).toEqual([])
    service.after = {}
    await act(async () => store.getState().setTurnState({ threadId: id, phase: 'cancelled', turnId: 'r1', updatedAt: at }))
    service.taken = []
    await enter()
    await settle()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: expect.stringContaining('report.pdf') })])
    expect(calls.findLast(({ name }) => name === 'orchestrator.sendToThread')!.args[1]).toHaveProperty('expect')
    expect(created()).toHaveLength(1)
  })

  it('is back in its own chat, with the reason, when another one is open by then', async () => {
    const setup = setUp()
    const store = await open()
    await send('Sum this up')
    await settle()
    const id = store.getState().activeThreadId!
    await setup.shown(id)
    await act(async () => store.getState().switchToThread('other'))
    await setup.fail(new Error('The disk is full.'))
    expect(document.body.textContent).toContain('The disk is full.')
    expect(input().value).toBe('')
    expect(store.getState().composerDrafts[id]).toBe('Sum this up')
  })
})

describe('a quick action the service took and then did not run', () => {
  it('has its words back in the box after a Stop while the worktree is set up, with no message left, and they go again from there', async () => {
    const setup = setUp()
    const store = await open({ worktreeEnabled: true })
    const { action, press } = await actionsList()
    await press(action('Review this'))
    const id = store.getState().activeThreadId!
    await setup.shown(id)
    // The service has it: the run is over, and the next message may follow.
    expect(store.getState().newChats).toEqual({})
    await type('Half a thought')
    await stop()
    expect(input().value).toBe('Review this\n\nHalf a thought')
    expect(store.getState().messages).toEqual([])
    service.after = {}
    service.taken = []
    await act(async () => store.getState().setTurnState({ threadId: id, phase: 'cancelled', turnId: 'r1', updatedAt: at }))
    await enter()
    await settle()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Review this\n\nHalf a thought' })])
    expect(created()).toHaveLength(1)
  })

  it('is back in its own chat, with the reason, when another one is open by then', async () => {
    const setup = setUp()
    const store = await open({ worktreeEnabled: true })
    const { action, press } = await actionsList()
    await press(action('Review this'))
    const id = store.getState().activeThreadId!
    await setup.shown(id)
    await act(async () => store.getState().switchToThread('other'))
    await setup.fail(new Error('The branch is gone.'))
    expect(document.body.textContent).toContain('The branch is gone.')
    expect(input().value).toBe('')
    expect(store.getState().composerDrafts[id]).toBe('Review this')
  })
})

describe('a quick action in a chat that has started', () => {
  it('ends its run once the service has the message, shows it at once, and gives it back when a Stop came before its turn', async () => {
    const setup = setUp()
    const store = await open()
    const { action, press } = await actionsList()
    await act(async () => store.getState().switchToThread('other'))
    await type('Half a thought')
    expect(await press(action('Review this'))).toMatchObject({ phase: 'running' })
    expect(store.getState().messages.map(({ content }) => content)).toEqual(['Review this'])
    await setup.shown('other')
    const { useQuickActionsStore } = await import('../../src/renderer/stores/quickActionsStore')
    expect(useQuickActionsStore.getState().runs[PROFILE]).toMatchObject({ phase: 'done' })
    await stop()
    expect(input().value).toBe('Review this\n\nHalf a thought')
    expect(store.getState().messages).toEqual([])
  })

  it.each([['a started chat', true], ['a new chat', false]])('stopped in %s before the service has shown a turn, has its words back and did not fail', async (_where, started) => {
    setUp()
    const store = await open()
    const { action, press } = await actionsList()
    if (started) await act(async () => store.getState().switchToThread('other'))
    expect(await press(action('Review this'))).toMatchObject({ phase: 'running' })
    await stop()
    expect(input().value).toBe('Review this')
    const { useQuickActionsStore } = await import('../../src/renderer/stores/quickActionsStore')
    expect(useQuickActionsStore.getState().runs[PROFILE]).toMatchObject({ phase: 'done' })
  })

  it('cannot be pressed until the chat that sends it is on screen', async () => {
    const store = await open()
    const { ThreadSideCard } = await import('../../src/renderer/components/sideCard/ThreadSideCard')
    const { useQuickActionsStore } = await import('../../src/renderer/stores/quickActionsStore')
    const { action } = await actionsList()
    useQuickActionsStore.setState({ profileId: PROFILE, actions: [action('Review this')] })
    store.setState({ sideCardFits: true, sideCardOn: true, mainAreaOpen: false, workspaceReady: false })
    const card = document.body.appendChild(document.createElement('div'))
    const cardRoot = createRoot(card)
    await act(async () => cardRoot.render(createElement(ThreadSideCard)))
    await settle()
    const button = () => card.querySelector('.side-card-action-run')!
    expect(button().closest('[inert]')).not.toBeNull()
    await act(async () => store.setState({ workspaceReady: true }))
    expect(button().closest('[inert]')).toBeNull()
    act(() => cardRoot.unmount())
  })

  it('refused says why above the box, where its words are, and in its row', async () => {
    service.before.send = () => { throw Object.assign(new Error('The model changed.'), { code: 'thread_settings_changed' }) }
    const store = await open()
    const { action, press } = await actionsList()
    await act(async () => store.getState().switchToThread('other'))
    expect(await press(action('Review this'))).toMatchObject({ phase: 'error', message: 'Not sent: settings changed. Check and send again.' })
    expect(host.textContent).toContain('Not sent: settings changed. Check and send again.')
    expect(input().value).toBe('Review this')
  })

  it('that makes a chat of its own shows its message there as sent, also when the person is back in a chat being compacted by then', async () => {
    const releaseCreate = hold('create')
    const releaseSend = hold('send')
    const store = await open()
    const { action, press } = await actionsList()
    await act(async () => store.getState().switchToThread('other'))
    await press(action('Review this', 'send-new-chat'))
    const id = store.getState().activeThreadId!
    await act(async () => {
      store.getState().switchToThread('other')
      store.setState({ messages: [{ id: 'c1', role: 'assistant', content: '', timestamp: at, kind: 'context_compaction', streaming: true, compaction: { manual: true } } as never] })
    })
    await releaseCreate()
    await act(async () => store.getState().switchToThread(id))
    await settle()
    expect(store.getState().messages.map(({ content }) => content)).toEqual(['Review this'])
    expect(queued()).toEqual([])
    await releaseSend()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Review this' })])
  })
})

describe('a quick action to a computer that does not answer', () => {
  const node = 'nod_0123456789abcdefghjkmnpqrs'
  const there: Thread = { ...other, id: `${node}:there`, name: 'There', projectId: `${node}:repo`, node }
  const sends = (content: string) => calls.filter(({ name, args }) => name === 'orchestrator.sendToThread' && (args[1] as { content: string }).content === content)
  /** The app with that computer offline: it neither answers a send nor says whether it has one, until `online`. */
  async function offline(took: boolean) {
    const store = await open({ projectId: `${node}:repo`, node, worktreeEnabled: false }, [project, { ...project, id: `${node}:repo`, node }])
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    const status = (kind: string) => act(async () => useComputersStore.setState({ statuses: { [node]: { kind } } } as never))
    const bridge = (window as unknown as { mousse: { platformRequest: { request: (method: string, params: object) => Promise<unknown> } } }).mousse.platformRequest
    const request = bridge.request
    let answers = false
    bridge.request = async (method, params) => {
      if (method !== 'orchestrator.sendAccepted') return request(method, params)
      if (!answers) throw new Error('Offline')
      // Another profile knows nothing of it.
      return store.getState().profileId === PROFILE ? request(method, params) : { accepted: false }
    }
    service.threads.set(there.id, there)
    const wait = () => { if (parseQualifiedId(store.getState().activeThreadId ?? '')) lost() }
    if (took) service.after.send = wait
    else service.before.send = wait
    await status('offline')
    await act(async () => store.getState().setThreads([other, there]))
    return {
      store,
      online: async () => {
        answers = true
        service.before = {}
        service.after = {}
        await status('online')
        await settle()
      }
    }
  }

  it('holds back no other one, and pressed again meanwhile it goes once', async () => {
    const { store, online } = await offline(true)
    const { action, press } = await actionsList()
    await act(async () => store.getState().switchToThread(there.id))
    const review = action('Review this')
    expect(await press(review)).toMatchObject({ id: review.id, phase: 'error', message: expect.stringMatching(/^No answer from .* yet\. Mousse is checking if your message arrived\.$/) })
    await act(async () => store.getState().switchToThread('other'))
    expect(await press(action('Run the tests'))).toMatchObject({ phase: 'done' })
    await act(async () => store.getState().switchToThread(there.id))
    await press(review)
    expect(service.taken.map(({ threadId, content }) => [threadId, content])).toEqual([[there.id, 'Review this'], ['other', 'Run the tests']])
    await online()
    expect(input().value).toBe('')
    expect(service.taken).toHaveLength(2)
  })

  it('that turns out not to have it: the words are back once in that chat’s box, however often it was pressed', async () => {
    const { store, online } = await offline(false)
    const { action, press } = await actionsList()
    await act(async () => store.getState().switchToThread(there.id))
    await type('Half a thought')
    const review = action('Review this')
    await press(review)
    await press(review)
    expect(new Set(sends('Review this').map(({ args }) => (args[1] as { requestId: string }).requestId)).size).toBe(1)
    await online()
    expect(input().value).toBe('Review this\n\nHalf a thought')
    expect(store.getState().messages).toEqual([])
    expect(service.taken).toEqual([])
  })

  it.each(['send-current', 'send-new-chat'] as const)('in a new chat (%s): it makes one chat while that is not known, and another action runs', async (kind) => {
    const { store, online } = await offline(false)
    const { action, press } = await actionsList()
    const review = action('Review this', kind)
    await press(review)
    const id = store.getState().activeThreadId!
    expect(await press(review)).toMatchObject({ id: review.id, phase: 'error' })
    expect(sends('Review this')).toHaveLength(1)
    expect(created().filter((opts) => !(opts as { prepare?: true }).prepare)).toHaveLength(1)
    await act(async () => store.getState().switchToThread('other'))
    expect(await press(action('Run the tests'))).toMatchObject({ phase: 'done' })
    await act(async () => store.getState().switchToThread(id))
    await online()
    expect(input().value).toBe('Review this')
    expect(store.getState().newChats).toEqual({})
    // Known now: pressed again it goes.
    await press(review)
    expect(sends('Review this')).toHaveLength(2)
  })

  // The same for a typed first message: both wait in the line of their chat.
  it.each([
    ['typed', true], ['a quick action', true], ['typed', false], ['a quick action', false]
  ] as const)('as the first message of a new chat (%s; that computer took it: %s), settled while another profile is open, does not hold back the next one', async (how, took) => {
    const { store, online } = await offline(took)
    if (how === 'typed') await send('First')
    else await (await actionsList()).press((await actionsList()).action('First'))
    await settle()
    const id = store.getState().activeThreadId!
    // Each profile has a chat component of its own (`App`).
    await act(async () => { store.getState().activateProfile('prf_other'); root.render(null) })
    await online()
    await act(async () => {
      store.getState().activateProfile(PROFILE)
      store.setState({ profileReady: true, workspaceReady: true })
      store.getState().setThreads([other, there, service.threads.get(id)!])
      store.getState().switchToThread(id)
    })
    await showApp()
    expect(input().value).toBe(took ? '' : 'First')
    await send(took ? 'Hello' : 'First\n\nHello')
    await settle()
    expect(service.taken.map(({ threadId, content }) => [threadId, content])).toEqual((took ? ['First', 'Hello'] : ['First\n\nHello']).map((content) => [id, content]))
  })
})

describe('Stop in a new chat', () => {
  it.each([['waited in line', true], ['was sent once the first was taken', false]] as const)('gives back a message that %s and is refused after the first one came back, in the order they were sent', async (_when, waits) => {
    const setup = setUp()
    const store = await open()
    await send('First')
    await settle()
    const id = store.getState().activeThreadId!
    let refuse!: (error: Error) => void
    service.before.send = () => new Promise((_resolve, reject) => { refuse = reject })
    if (waits) await send('Second')
    await setup.shown(id)
    if (!waits) await send('Second')
    await settle()
    await stop()
    expect(input().value).toBe('First')
    await act(async () => refuse(Object.assign(new Error('Send it again.'), { code: 'first_send_unbound' })))
    await settle()
    expect(input().value).toBe('First\n\nSecond')
  })

  it('stops the message that left and takes back the one that waits, in one press', async () => {
    // It left, and the service has not said yet that it took it.
    setUp()
    await open()
    await send('First')
    await settle()
    await send('Second')
    expect(calls.filter(({ name }) => name === 'orchestrator.sendToThread')).toHaveLength(1)
    await stop()
    expect(calls.filter(({ name }) => name === 'orchestrator.abort')).toHaveLength(1)
    expect(input().value).toBe('First\n\nSecond')
    expect(queued()).toEqual([])
    expect(calls.filter(({ name }) => name === 'orchestrator.sendToThread')).toHaveLength(1)
  })

  it('stops the message that left also when Stop came to the service before it', async () => {
    const setup = setUp()
    const end = service.stop
    // Nothing runs there yet.
    service.stop = undefined
    const release = hold('send')
    const store = await open()
    await send('First')
    await settle()
    const id = store.getState().activeThreadId!
    await stop()
    expect(input().value).toBe('')
    service.stop = end
    await release()
    await setup.shown(id)
    expect(input().value).toBe('First')
    expect(store.getState().messages).toEqual([])
  })

  it('leaves the chat opened in main once it is made, so what its agent asks shows, however it was sent again', async () => {
    const release = hold('create')
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    await stop()
    expect(selected(id)).toBe(0)
    await release()
    expect(selected(id)).toBe(1)
    await enter()
    await settle()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'First' })])
  })

  it('and Discard after it was sent again while the first create still runs leave nothing on the service', async () => {
    const release = hold('create')
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    await stop()
    await enter()
    await settle(1)
    const { discardNewChat } = await import('../../src/renderer/lib/newChatSends')
    await act(async () => discardNewChat(id))
    await release()
    expect([...service.threads.keys()]).toEqual(['other'])
    expect(service.taken).toEqual([])
  })
})

describe('an answer that is lost', () => {
  it('of the create: the words are back, and Send again makes no second chat and one message', async () => {
    service.after.create = lost
    const store = await open()
    await send('Plan the release notes')
    await settle()
    const id = store.getState().activeThreadId!
    expect(service.threads.has(id)).toBe(true)
    expect(service.taken).toEqual([])
    expect(input().value).toBe('Plan the release notes')
    delete service.after.create
    await enter()
    await settle()
    expect([...service.threads.keys()].sort()).toEqual([id, 'other'].sort())
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Plan the release notes' })])
    expect(rows()).toEqual([id, 'other'])
    expect(input().value).toBe('')
  })

  it.each([
    ['Archive after', { expiryMs: 3_600_000 }, { expiryMs: 86_400_000 }],
    ['stop at expiry', { expiryMs: 3_600_000 }, { expiryMs: 3_600_000, expiryStopsRun: true }],
    ['Private', {}, { localOnly: true }],
    ['the worktree', { worktreeEnabled: true }, { worktreeEnabled: false }],
    ['its branch', { worktreeEnabled: true }, { worktreeEnabled: true, baseBranch: 'next' }]
  ] as const)('of the create, and then %s is changed: Send makes the chat as it is now, and the one made before goes', async (_what, before, after) => {
    service.after.create = lost
    const store = await open(before)
    await send('Plan the release notes')
    await settle()
    const first = store.getState().activeThreadId!
    expect(service.threads.has(first)).toBe(true)
    delete service.after.create
    await act(async () => store.getState().setComposerWorkspaceDraft(first, { projectId: 'p1', worktreeEnabled: false, ...after }))
    await enter()
    await settle()
    const id = store.getState().activeThreadId!
    expect(created()).toHaveLength(2)
    expect(created()[1]).toMatchObject(after)
    expect([...service.threads.keys()].sort()).toEqual([id, 'other'].sort())
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'Plan the release notes' })])
  })

  it('is not needed to go on: refused for good after a create that broke off, the next Send makes another chat', async () => {
    service.before.create = () => { throw new Error('The disk is full.') }
    const store = await open()
    await send('Plan the release notes')
    await settle()
    service.before.create = () => { throw Object.assign(new Error('This chat could not be started. Send it again.'), { code: 'create_request_used' }) }
    await enter()
    await settle()
    expect(input().value).toBe('Plan the release notes')
    expect(host.textContent).toContain('This chat could not be started. Send it again.')
    delete service.before.create
    await enter()
    await settle()
    expect(created().map(({ requestId }) => requestId === created()[0].requestId)).toEqual([true, true, false])
    expect(rows().sort()).toEqual([store.getState().activeThreadId, 'other'].sort())
    expect(service.taken).toEqual([expect.objectContaining({ content: 'Plan the release notes', threadId: store.getState().activeThreadId })])
  })

  it('of a chat made early on another computer: Send asks for that one, Send again uses it, and nothing asks about it before', async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    service.after.create = lost
    const store = await open({ projectId: `${node}:repo`, node, worktreeEnabled: true }, [project, { ...project, id: `${node}:repo`, node }])
    await send('Plan the release notes')
    await settle()
    const id = store.getState().activeThreadId!
    expect(input().value).toBe('Plan the release notes')
    expect(calls.filter(({ args }) => JSON.stringify(args)?.includes(parseQualifiedId(id)!.id))).toEqual([])
    delete service.after.create
    // That computer made it, and its list says so before the person sends again.
    await act(async () => store.getState().setThreads([other, { ...service.threads.get(id)!, node }]))
    await settle()
    // It is on screen and made, whoever said so: main opens it.
    expect(selected(id)).toBe(1)
    await enter()
    await settle()
    // Made early, asked for again by the Send: one request throughout.
    expect(created().map((opts) => (opts as { prepare?: true }).prepare)).toEqual([true, undefined])
    expect(new Set(created().map(({ requestId }) => requestId)).size).toBe(1)
    expect(await idOfCreate(created()[0])).toBe(id)
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id })])
  })

  it('of the send, after the service took it: it goes once, and the one after it follows', async () => {
    const release = hold('create')
    service.after.send = () => { if (service.taken.length === 1) lost() }
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    await send('Second')
    await release()
    await vi.waitFor(async () => { await settle(1); expect(service.taken.map(({ content }) => content)).toEqual(['First', 'Second']) }, { timeout: 10_000 })
    expect(calls.filter(({ name, args }) => name === 'orchestrator.sendToThread' && (args[1] as { content: string }).content === 'First')).toHaveLength(1)
    expect(service.taken.every(({ threadId }) => threadId === id)).toBe(true)
    expect(input().value).toBe('')
  })

  it('of the send, before the service took it: both messages are back with the reason, none was sent', async () => {
    const release = hold('create')
    service.before.send = lost
    await open()
    await send('First')
    await send('Second')
    await release()
    await vi.waitFor(async () => { await settle(1); expect(input().value).toBe('First\n\nSecond') }, { timeout: 10_000 })
    expect(service.taken).toEqual([])
    expect(calls.filter(({ name }) => name === 'orchestrator.sendToThread')).toHaveLength(1)
    expect(host.textContent).toContain('back in the message box')
  })
})

describe('a chat not made yet', () => {
  it('stays through a full list from the service, a sort and a row that changes, and once it is made is listed once', async () => {
    const release = hold('create')
    const store = await open()
    await send('Plan the release notes')
    const id = store.getState().activeThreadId!
    await act(async () => store.getState().setThreads([{ ...other, name: 'Renamed' }]))
    expect(rows()).toEqual([id, 'other'])
    await act(async () => store.getState().setThreads([other, { ...other, id: 'newer', name: 'Newer', order: -50 }]))
    await act(async () => store.getState().upsertThread({ ...other, order: -60 }))
    // One row changed: the app puts it in the list the window holds (`App.tsx`), the new chat's own row included.
    await act(async () => store.getState().setThreads(withThreadRow(store.getState().threads, { thread: { ...other, name: 'Renamed' } })))
    await act(async () => store.getState().setThreads([other, { ...other, id: 'newer', name: 'Newer', order: -50 }]))
    expect(rows().sort()).toEqual([id, 'newer', 'other'].sort())
    expect(isUnmadeChat(store.getState(), id)).toBe(true)
    await release()
    await act(async () => store.getState().setThreads([other, service.threads.get(id)!]))
    expect(rows().filter((row) => row === id)).toHaveLength(1)
    expect(store.getState().threads.filter((thread) => thread.id === id)).toHaveLength(1)
  })

  it.each([
    ['before the service made it', 'before'],
    ['after the service made it, when the answer is late', 'after']
  ] as const)('discarded %s leaves the list with its words for good: nothing is sent, and nothing stays there', async (_when, moment) => {
    let answer!: () => void
    service[moment].create = () => new Promise<void>((resolve) => { answer = resolve })
    const store = await open()
    await send('First')
    await send('Second')
    const id = store.getState().activeThreadId!
    const { discardNewChat } = await import('../../src/renderer/lib/newChatSends')
    await act(async () => discardNewChat(id))
    await settle()
    expect(rows()).toEqual(['other'])
    expect(input().value).toBe('')
    // A list that already has it does not bring it back.
    await act(async () => store.getState().setThreads([other, { ...other, id, name: 'First' }]))
    expect(rows()).toEqual(['other'])
    await act(async () => answer())
    await settle()
    expect([...service.threads.keys()]).toEqual(['other'])
    expect(service.taken).toEqual([])
    expect(store.getState().activeThreadId).not.toBe(id)
  })

  it('discarded while another computer still makes it from before the Send is deleted there once it did', async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const release = hold('create')
    const store = await open({ projectId: `${node}:repo`, node, worktreeEnabled: true }, [project, { ...project, id: `${node}:repo`, node }])
    await type('First')
    // Its files are still read, so the Send has not asked for it itself.
    const { newChatPlace, startedChat, discardNewChat } = await import('../../src/renderer/lib/newChatSends')
    const { takeRemoteChat } = await import('../../src/renderer/lib/remoteChatPreparation')
    const workspace = { projectId: `${node}:repo`, node: node as never, worktreeEnabled: true }
    await settle()
    const early = takeRemoteChat('__blank__', workspace, () => undefined)!
    expect(newChatPlace(workspace)).toBeTruthy()
    await act(async () => store.getState().startNewChat(startedChat({ target: early, text: 'First', threads: [], workspace, permissionMode: 'ask' })))
    await act(async () => discardNewChat(early.id))
    await settle()
    expect(calls.filter(({ name }) => name === 'threads.archive')).toEqual([])
    await release()
    expect(created()).toHaveLength(1)
    expect([...service.threads.keys()]).toEqual(['other'])
  })

  it('discarded, and made while another profile is open, is deleted in its own profile', async () => {
    const release = hold('create')
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    const { discardNewChat } = await import('../../src/renderer/lib/newChatSends')
    await act(async () => discardNewChat(id))
    await act(async () => store.getState().activateProfile('prf_other'))
    await release()
    const asked = () => calls.filter(({ name }) => ['threads.archive', 'threads.delete'].includes(name)).map(({ name, args }) => [name, args[0]])
    expect(asked()).toEqual([])
    await act(async () => store.getState().activateProfile(PROFILE))
    await settle()
    expect(asked()).toEqual([['threads.archive', id], ['threads.delete', id]])
    expect([...service.threads.keys()]).toEqual(['other'])
  })

  it('discarded from a menu opened before it was made, while its message still goes, is deleted all the same', async () => {
    const release = hold('send')
    const store = await open()
    await send('First')
    await settle()
    const id = store.getState().activeThreadId!
    expect(isUnmadeChat(store.getState(), id)).toBe(false)
    const { discardNewChat } = await import('../../src/renderer/lib/newChatSends')
    await act(async () => discardNewChat(id))
    await release()
    expect([...service.threads.keys()]).toEqual(['other'])
    expect(rows()).toEqual(['other'])
  })

  it('is a draft with its messages after the app quits, listed as before, and nothing goes by itself', async () => {
    hold('create')
    const store = await open()
    await send('First')
    const id = store.getState().activeThreadId!
    await send('Second')
    await type('Half a thought')
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    const saved = window.localStorage.getItem(`mousse-profile-${PROFILE}-workspace`)!

    act(() => root.unmount())
    vi.resetModules()
    calls = []
    delete service.before.create
    window.localStorage.clear()
    window.localStorage.setItem(`mousse-profile-${PROFILE}-workspace`, saved)
    const next = await app()
    next.getState().activateProfile(PROFILE)
    next.setState({ profileReady: true, workspaceReady: true, projects: [project], activeThreadId: id, messages: [] })
    next.getState().setThreads([other])
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    root = createRoot(host)
    await act(async () => root.render(createElement(OrchestratorChat)))
    await settle()
    expect(input().value).toBe('First\n\nSecond\n\nHalf a thought')
    expect(next.getState().threads.map((thread) => thread.id).sort()).toEqual([id, 'other'].sort())
    expect(calls.filter(({ name }) => ['threads.create', 'orchestrator.sendToThread'].includes(name))).toEqual([])
    await enter()
    await settle()
    expect(await idOfCreate(created()[0])).toBe(id)
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'First\n\nSecond\n\nHalf a thought' })])
  }, 60_000)

  it('is not sent to after the person went to another profile: its words wait in the first one', async () => {
    const release = hold('create')
    const store = await open()
    await attach('report.pdf')
    const reference = { id: 'ref-1', kind: 'thread' as const, title: 'Other chat', threadId: 'other' }
    await act(async () => store.getState().addComposerReference(null, reference))
    await send('First')
    const id = store.getState().activeThreadId!
    await act(async () => store.getState().activateProfile('prf_other'))
    await release()
    expect(service.taken).toEqual([])
    expect(host.textContent).not.toContain('report.pdf')
    await act(async () => { store.getState().activateProfile(PROFILE); store.getState().setThreads([other]); store.getState().switchToThread(id) })
    await settle()
    expect(input().value).toBe('First')
    // With what was attached to them.
    expect(host.textContent).toContain('report.pdf')
    expect(store.getState().composerReferences[id]).toEqual([expect.objectContaining({ title: 'Other chat' })])
    expect(service.taken).toEqual([])
  })

  it.each([['after the person is back', true], ['while the other profile is open', false]] as const)('has the message that left back in its box when it is refused %s', async (_when, backFirst) => {
    let refuse!: (error: Error) => void
    service.before.send = () => new Promise((_resolve, reject) => { refuse = reject })
    const store = await open()
    await send('First')
    await settle()
    const id = store.getState().activeThreadId!
    const refused = async () => { await act(async () => refuse(new Error('The model is not available.'))); await settle() }
    const back = async () => {
      await act(async () => { store.getState().activateProfile(PROFILE); store.setState({ profileReady: true, workspaceReady: true }); store.getState().setThreads([other, service.threads.get(id)!]); store.getState().switchToThread(id) })
      await settle()
    }
    await act(async () => store.getState().activateProfile('prf_other'))
    if (!backFirst) await refused()
    expect(Object.values(store.getState().composerDrafts)).toEqual([])
    await back()
    if (backFirst) await refused()
    expect(input().value).toBe('First')
    delete service.before.send
    await enter()
    await settle()
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id, content: 'First' })])
  })

  it('takes its messages back to the box on Stop, and sends none of them', async () => {
    const release = hold('create')
    await open()
    await send('First')
    await send('Second')
    await stop()
    expect(input().value).toBe('First\n\nSecond')
    // The service has nothing of it to stop.
    expect(calls.filter(({ name }) => name === 'orchestrator.abort')).toEqual([])
    await release()
    expect(service.taken).toEqual([])
  })

  it('has no Pin, Archive, Rename or new title until it is made', async () => {
    const release = hold('create')
    const store = await open()
    await send('Plan the release notes')
    const id = store.getState().activeThreadId!
    const { archiveOpenThread, openStartedThread, togglePinOpenThread } = await import('../../src/renderer/lib/threadActions')
    expect(openStartedThread()).toBeNull()
    await togglePinOpenThread()
    await archiveOpenThread()
    expect(calls.filter(({ name }) => ['threads.pin', 'threads.archive'].includes(name))).toEqual([])
    await release()
    expect(openStartedThread()?.id).toBe(id)
  })

  it('is asked for as private in its one create', async () => {
    const store = await open({ localOnly: true })
    const release = hold('create')
    await send('The surprise party')
    const id = store.getState().activeThreadId!
    expect(store.getState().threads.find((thread) => thread.id === id)?.localOnly).toBe(true)
    await release()
    expect(created()).toEqual([expect.objectContaining({ localOnly: true, started: true })])
    expect(service.taken).toEqual([expect.objectContaining({ threadId: id })])
  })
})
