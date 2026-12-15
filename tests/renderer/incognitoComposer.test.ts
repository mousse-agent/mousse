// @vitest-environment jsdom
/**
 * Incognito in the new chat's composer (issue #3164): the toggle makes the chat an incognito chat. On, the project,
 * computer, branch and Archive after pickers go, the placeholder and heading say it is incognito, and Send makes the
 * chat with `incognito` and nothing of a project. Off again, the project comes back. A started incognito chat keeps
 * the toggle pressed, and it does nothing yet.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Thread } from '../../src/shared/types'
import { stubImageWorker, wholePng } from './imageWorkerStub'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', () => ({
  MousseAgentChatShell: ({ composer }: { composer: unknown }) => composer
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { usePendingThreadRows } = await import('../../src/renderer/lib/pendingThreadRows')
const { useGitStatusStore } = await import('../../src/renderer/stores/gitStatusStore')
const { useIncognitoSupport } = await import('../../src/renderer/lib/incognitoList')

let root: Root
let host: HTMLElement
let frames: FrameRequestCallback[]
let create: ReturnType<typeof vi.fn>
let sendToThread: ReturnType<typeof vi.fn>
/** Where the app moved staged files (`threads.moveStagedFiles`): each `new` path under the chat's id. */
let moveStagedFiles: ReturnType<typeof vi.fn>
/** The app writing a pasted file to the temporary folder (`threads.attachmentPath`). */
let attachmentPath: ReturnType<typeof vi.fn>
/** Main ending incognito browser sessions (`browser.discardIncognito`). */
let discardIncognito: ReturnType<typeof vi.fn>

const at = new Date().toISOString()
const project: Project = { id: 'p1', name: 'Mousse', path: '/work/mousse', createdAt: '', order: 0 }
const madeThread = (id: string, over: Partial<Thread> = {}): Thread => ({
  id, name: 'New Thread', createdAt: at, updatedAt: at, startedAt: at, order: -1, settingsRevision: 0, firstSendPending: true, ...over
})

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
    settings: section({
      get: async () => ({ provider: { llmProvider: 'claude-subscription', model: 'opus' }, permissions: { defaultMode: 'accept_edits' }, integrations: { skills: { enabledSkills: [] } } }),
      getOptions: async () => ({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    skills: section({ list: async () => ({ skills: [] }) }),
    browser: section({ discardIncognito }),
    git: section({ status: async () => ({ isRepo: true, branch: 'master' }), branches: async () => ({ current: 'master', branches: ['master'] }) }),
    threads: section({
      create, select: async () => undefined, get: async (id: string) => madeThread(id, { localOnly: true, incognito: true }),
      // A pasted file has no path of its own: the app writes it under the thread's folder, `new` before it is made.
      attachmentPath,
      moveStagedFiles,
      applySettings: async (id: string, _setup: unknown, revision: number) => ({ ok: true, thread: { ...madeThread(id), settingsRevision: revision + 1 } })
    }),
    orchestrator: section({ sendToThread, isTurnActive: async () => false }),
    fileDrag: section({ pathOf: () => '' }),
    clipboard: section({ originalImage: async () => null })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function drawFrame(): Promise<void> {
  const queued = frames.splice(0)
  for (const callback of queued) callback(performance.now())
  await settle(2)
}

const input = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-label="Incognito"]')
const projectPicker = () => host.querySelector('button[aria-label="Project"]')
const archiveAfter = () => host.querySelector('button[aria-label="Archive this thread after a while"]')

function type(text: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function showChat(state: Partial<ReturnType<typeof useAppStore.getState>>): Promise<void> {
  stubBridge()
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false,
    projects: [project], threads: [], activeThreadId: null, messages: [], workspacePending: {}, composerDrafts: {},
    composerWorkspaceDrafts: { __blank__: { projectId: 'p1', worktreeEnabled: false } }, incognitoDraft: null, incognitoSessions: {},
    ...state
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  frames = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length })
  create = vi.fn(async () => madeThread('t1', { localOnly: true, incognito: true }))
  sendToThread = vi.fn(() => new Promise(() => undefined))
  moveStagedFiles = vi.fn(async (paths: string[], threadId: string) => paths.map((path) => path.replace('/new/', `/${threadId}/`)))
  attachmentPath = vi.fn(async (file: File, threadId: string | null) => `/tmp/mousse-attachments/${threadId ?? 'new'}/1a2b3c4d-${file.name}`)
  stubImageWorker()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() }))
  usePendingThreadRows.setState({ rows: [], rowKeys: new Map() })
  // The connected service makes incognito chats (`INCOGNITO_THREADS_CAPABILITY`), unless a test says otherwise.
  useIncognitoSupport.setState({ supported: true })
  discardIncognito = vi.fn(async () => undefined)
  useGitStatusStore.setState({ entries: {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  await drawFrame()
})

describe('Incognito in a new chat', () => {
  it('hides the project, computer, branch and Archive after pickers, and says the chat is deleted when left', async () => {
    await showChat({})
    expect(projectPicker()).not.toBeNull()
    expect(archiveAfter()).not.toBeNull()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false')

    await act(async () => toggle()!.click())
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    expect(projectPicker()).toBeNull()
    expect(archiveAfter()).toBeNull()
    expect(host.querySelector('[aria-label="Runs on this computer"], [aria-label="Run on"]')).toBeNull()
    expect(host.querySelector('button[aria-label^="Where to work"]')).toBeNull()
    expect(input().placeholder).toBe('Ask anything. Deleted when you leave.')
    expect(host.querySelector('h1.chat-empty-title')?.getAttribute('aria-label')).toBe('Mousse, incognito')

    // Off again, the chat is in its project as before.
    await act(async () => toggle()!.click())
    expect(projectPicker()?.getAttribute('data-project-id')).toBe('p1')
    expect(input().placeholder).not.toBe('Ask anything. Deleted when you leave.')
  })

  it('makes an incognito chat with no project, worktree, branch or expiry when its first message is sent', async () => {
    await showChat({ composerWorkspaceDrafts: { __blank__: { projectId: 'p1', worktreeEnabled: true, baseBranch: 'feat/x', expiryMs: 3_600_000 } } })
    await act(async () => toggle()!.click())
    type('What is a monad?')
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await drawFrame()
    await settle()
    expect(create).toHaveBeenCalledTimes(1)
    const [name, projectId, opts] = create.mock.calls[0] as [unknown, unknown, Record<string, unknown>]
    expect(name).toBeUndefined()
    expect(projectId).toBeUndefined()
    // Asked private too: a service that did not know `incognito` would still keep it off other devices.
    expect(opts).toMatchObject({ incognito: true, localOnly: true, worktreeEnabled: false })
    for (const key of ['node', 'baseBranch', 'expiresAt']) expect(opts).not.toHaveProperty(key)
    // Its draft key goes with it: main gives the draft's browser session to the chat made (once).
    expect(opts.incognitoDraft).toMatch(/^incognito-draft-/)
  })

  // Never an ordinary thread's id: Incognito turned on in an empty thread moves the composer to a draft of its own.
  it('turned on in an empty thread, leaves that thread as it was, and sends under a draft key of its own', async () => {
    const empty = madeThread('empty', { name: 'New Chat', startedAt: undefined, firstSendPending: undefined })
    const emptyWorkspace = { projectId: 'p1', worktreeEnabled: true }
    await showChat({ threads: [empty], activeThreadId: 'empty', composerDrafts: { empty: 'ordinary words' }, composerWorkspaceDrafts: { empty: emptyWorkspace } })
    expect(input().value).toBe('ordinary words')
    await act(async () => toggle()!.click())
    await settle()
    let state = useAppStore.getState()
    expect(state.activeThreadId).toBeNull()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    expect(input().value).toBe('')
    expect(state.composerWorkspaceDrafts.empty).toEqual(emptyWorkspace)
    expect(state.composerDrafts.empty).toBe('ordinary words')
    const draftKey = state.incognitoDraft?.key
    expect(state.composerWorkspaceDrafts[draftKey!]?.incognitoDraft).toBe(draftKey)
    expect(draftKey).toMatch(/^incognito-draft-/)

    // Off: the empty thread is back, with its own words and choices.
    await act(async () => toggle()!.click())
    await settle()
    state = useAppStore.getState()
    expect(state.activeThreadId).toBe('empty')
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
    expect(input().value).toBe('ordinary words')
    expect(state.composerWorkspaceDrafts.empty).toEqual(emptyWorkspace)

    // On again and sent: the chat is made new, never in the empty thread, under a new draft key.
    await act(async () => toggle()!.click())
    await settle()
    const again = useAppStore.getState().incognitoDraft?.key
    expect(again).toMatch(/^incognito-draft-/)
    expect(again).not.toBe(draftKey)
    type('a secret question')
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await drawFrame()
    await settle()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]![2]).toMatchObject({ incognito: true, incognitoDraft: again })
    expect(useAppStore.getState().composerDrafts.empty).toBe('ordinary words')
    expect(useAppStore.getState().composerWorkspaceDrafts.empty).toEqual(emptyWorkspace)
  })
})

describe('a file pasted into a new incognito chat', () => {
  it("moves into the chat's own folder when the send makes the chat, and the message names it there", async () => {
    await showChat({})
    await act(async () => toggle()!.click())
    const file = new File([new Uint8Array([1, 2])], 'notes.pdf', { type: 'application/pdf' })
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }], files: [file], types: [], getData: () => '' } })
    await act(async () => { input().dispatchEvent(event) })
    type('Summarise this')
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await drawFrame()
    await settle()
    expect(moveStagedFiles).toHaveBeenCalledWith(['/tmp/mousse-attachments/new/1a2b3c4d-notes.pdf'], 't1')
    const [threadId, request] = sendToThread.mock.calls[0] as [string, { content: string }]
    expect(threadId).toBe('t1')
    expect(request.content).toContain('[Attached files: notes.pdf (/tmp/mousse-attachments/t1/1a2b3c4d-notes.pdf)]')
    expect(request.content).not.toContain('/new/')
  })
})

describe('a screenshot pasted into a new chat with Incognito on', () => {
  const pasteFile = async (file: File) => {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }], files: [file], types: [], getData: () => '' } })
    await act(async () => { input().dispatchEvent(event) })
    await settle()
  }
  const chips = () => host.querySelectorAll('.composer-attachments [title]').length
  const screenshot = () => new File([wholePng(32, 32)], 'shot.png', { type: 'image/png' })

  // Nothing of it waits on disk to outlive a reload or a crash: the send stages it, and moves it into the chat's folder.
  it('stays in memory until the send; an ordinary new chat writes it at once', async () => {
    await showChat({})
    await pasteFile(screenshot())
    expect(chips()).toBe(1)
    expect(attachmentPath).toHaveBeenCalledTimes(1)
    await act(async () => { host.querySelector<HTMLButtonElement>('.composer-attachments button[aria-label^="Remove"]')?.click() })
    attachmentPath.mockClear()

    await act(async () => toggle()!.click())
    await pasteFile(screenshot())
    expect(chips()).toBeGreaterThan(0)
    expect(attachmentPath).not.toHaveBeenCalled()
  })

  // A started incognito chat too: a reload refocuses it, and nothing it was sent removes an unsent paste.
  it('stays in memory until the send in a started incognito chat too; a started ordinary thread writes it at once', async () => {
    const chat = madeThread('inc', { name: 'A question', localOnly: true, incognito: true, firstSendPending: undefined })
    const plain = madeThread('plain', { name: 'Fix it', firstSendPending: undefined })
    const sent = [{ id: 'm1', role: 'user', content: 'What is a monad?', timestamp: at } as never]
    await showChat({ threads: [chat, plain], activeThreadId: 'plain', messages: sent })
    await pasteFile(screenshot())
    expect(attachmentPath).toHaveBeenCalledWith(expect.any(File), 'plain')
    attachmentPath.mockClear()
    await act(async () => { useAppStore.setState({ activeThreadId: 'inc', messages: sent }) })
    await settle()
    await pasteFile(screenshot())
    expect(chips()).toBeGreaterThan(0)
    expect(attachmentPath).not.toHaveBeenCalled()
  })

  // A side pane never shows the toggle, but a side chat of an incognito chat is one too.
  it("stays in memory until the send in a side chat of an incognito chat; an ordinary side chat writes it at once", async () => {
    const side = (id: string, root: string, incognitoToo: boolean) => madeThread(id, {
      name: 'Aside', firstSendPending: undefined, lineage: { parentThreadId: root, rootThreadId: root, relationship: 'side' },
      ...(incognitoToo ? { localOnly: true, incognito: true } : {})
    })
    const chat = madeThread('inc', { name: 'A question', localOnly: true, incognito: true, firstSendPending: undefined })
    const plain = madeThread('plain', { name: 'Fix it', firstSendPending: undefined })
    stubBridge()
    useAppStore.setState({
      profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, projects: [project],
      threads: [chat, plain, side('inc-side', 'inc', true), side('plain-side', 'plain', false)], activeThreadId: 'inc',
      messages: [], workspacePending: {}, composerDrafts: {}, composerWorkspaceDrafts: {}
    })
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    for (const [sideThreadId, writesAtOnce] of [['plain-side', true], ['inc-side', false]] as const) {
      attachmentPath.mockClear()
      await act(async () => root.render(createElement(OrchestratorChat, { key: sideThreadId, sideThreadId })))
      await settle()
      await pasteFile(screenshot())
      expect(chips()).toBeGreaterThan(0)
      if (writesAtOnce) expect(attachmentPath).toHaveBeenCalledWith(expect.any(File), sideThreadId)
      else expect(attachmentPath).not.toHaveBeenCalled()
    }
  })

  it('goes, with what was typed, when Incognito is turned off before sending; the blank composer comes back as it was', async () => {
    await showChat({ composerDrafts: { __blank__: 'ordinary words' } })
    expect(input().value).toBe('ordinary words')
    await act(async () => toggle()!.click())
    await settle()
    const key = useAppStore.getState().incognitoDraft!.key
    expect(input().value).toBe('')
    await pasteFile(screenshot())
    type('a secret question')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    expect(useAppStore.getState().composerDrafts[key]).toBe('a secret question')
    expect(useAppStore.getState().composerDrafts.__blank__).toBe('ordinary words')
    await act(async () => toggle()!.click())
    await settle()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
    expect(input().value).toBe('ordinary words')
    expect(useAppStore.getState().composerDrafts[key]).toBeUndefined()
    expect(useAppStore.getState().composerDrafts.__blank__).toBe('ordinary words')
    expect(chips()).toBe(0)
  })

  it('goes with the draft when it is left, so a New chat that reuses the draft starts without it', async () => {
    const { watchIncognitoLeaves } = await import('../../src/renderer/lib/incognitoChats')
    const stop = watchIncognitoLeaves()
    try {
      const started = madeThread('t', { name: 'Fix it', firstSendPending: undefined })
      await showChat({ threads: [started] })
      await act(async () => toggle()!.click())
      await pasteFile(screenshot())
      expect(chips()).toBe(1)
      // Left for another thread, then back to the blank new chat, which reuses the draft.
      await act(async () => { useAppStore.setState({ activeThreadId: 't', messages: [{ id: 'm1', role: 'user', content: 'Fix it', timestamp: at } as never] }) })
      await settle()
      await act(async () => { useAppStore.setState({ activeThreadId: null, messages: [] }) })
      await settle()
      expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
      expect(chips()).toBe(0)
    } finally {
      stop()
    }
  })
})

describe('a started incognito chat', () => {
  it('keeps the toggle pressed; it does nothing yet, and its tooltip says why', async () => {
    const chat = madeThread('inc', { name: 'A question', localOnly: true, incognito: true, firstSendPending: undefined })
    await showChat({
      threads: [chat], activeThreadId: 'inc',
      messages: [{ id: 'm1', role: 'user', content: 'What is a monad?', timestamp: at } as never]
    })
    expect(projectPicker()).toBeNull()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    expect(toggle()!.getAttribute('aria-disabled')).toBe('true')
    expect(toggle()!.title).toMatch(/deleted when you leave/)
    const drafts = useAppStore.getState().composerWorkspaceDrafts
    await act(async () => toggle()!.click())
    expect(useAppStore.getState().composerWorkspaceDrafts).toBe(drafts)
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    expect(input().placeholder).toBe('Ask anything. Deleted when you leave.')
  })

  it('shows no toggle in an ordinary started thread', async () => {
    await showChat({
      threads: [madeThread('t', { name: 'Fix it', projectId: 'p1', firstSendPending: undefined })], activeThreadId: 't',
      messages: [{ id: 'm1', role: 'user', content: 'Fix it', timestamp: at } as never]
    })
    expect(toggle()).toBeNull()
  })
})

describe('New incognito chat (Mod+Shift+N)', () => {
  it('opens New chat with Incognito on, from a started thread', async () => {
    const started = madeThread('t', { name: 'Fix it', projectId: 'p1', firstSendPending: undefined })
    const empty = madeThread('empty', { startedAt: undefined, firstSendPending: undefined })
    await showChat({ threads: [started, empty], activeThreadId: 't', messages: [{ id: 'm1', role: 'user', content: 'Fix it', timestamp: at } as never] })
    const { createAndSelectIncognitoChat } = await import('../../src/renderer/lib/threadActions')
    await act(async () => { await createAndSelectIncognitoChat() })
    await settle()
    // The blank composer, under a draft key of its own: no thread is made or taken for it (not even an empty one).
    expect(useAppStore.getState().activeThreadId).toBeNull()
    expect(useAppStore.getState().incognitoDraft?.key).toMatch(/^incognito-draft-/)
    expect(useAppStore.getState().composerWorkspaceDrafts.empty).toBeUndefined()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    expect(toggle()!.getAttribute('aria-disabled')).toBeNull()
    expect(projectPicker()).toBeNull()
    // Send makes the incognito chat.
    expect(create).not.toHaveBeenCalled()
  })
})

describe('a service too old for incognito chats', () => {
  it('offers no Incognito toggle, and New incognito chat makes nothing and says why', async () => {
    useIncognitoSupport.setState({ supported: false })
    await showChat({})
    expect(projectPicker()).not.toBeNull()
    expect(toggle()).toBeNull()
    const { createAndSelectIncognitoChat } = await import('../../src/renderer/lib/threadActions')
    const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
    const toasts = document.body.appendChild(document.createElement('div'))
    const toastRoot = createRoot(toasts)
    act(() => toastRoot.render(createElement(ToastHost)))
    await act(async () => { await createAndSelectIncognitoChat() })
    expect(create).not.toHaveBeenCalled()
    expect(useAppStore.getState().composerWorkspaceDrafts.__blank__?.incognito).toBeUndefined()
    expect(document.body.textContent).toContain('Incognito chats need an updated Mousse service')
    act(() => toastRoot.unmount())
  })

  it('offers the toggle once the service answers that it makes them', async () => {
    useIncognitoSupport.setState({ supported: false })
    await showChat({})
    expect(toggle()).toBeNull()
    const { readIncognitoSupport } = await import('../../src/renderer/lib/incognitoList')
    ;(window as unknown as { mousse: { threads: Record<string, unknown> } }).mousse.threads.incognitoSupported = async () => true
    await act(async () => { await readIncognitoSupport() })
    expect(toggle()).not.toBeNull()
  })
})

// The new chat with Incognito on keeps everything under its own key: the ordinary blank composer (its text, and the tab
// kept in every thread it selected) is never touched by it, through a sign-in, a closed tab and a send, and comes back
// exactly as it was. Its browser session goes with its key: to the chat its send makes, never to the next new chat.
describe('the ordinary blank composer around a new chat with Incognito on, end to end', () => {
  it('stays as it was through Incognito, a sign-in, a closed tab and a send; the next incognito chat starts signed out', async () => {
    const profileId = 'prf_incognito_e2e'
    const saved = () => JSON.parse(window.localStorage.getItem(`mousse-profile-${profileId}-workspace`) ?? '{}') as {
      composerDrafts?: Record<string, string>; browserActiveTabByThread?: Record<string, string>; browserTabs?: Array<{ id: string }>
    }
    const pinned = { id: 'pinned', ownerThreadId: null, url: 'https://docs.example', title: 'Docs', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' as const }
    act(() => { useAppStore.getState().activateProfile(profileId) })
    await showChat({
      profileId, composerDrafts: { __blank__: 'ordinary words' },
      browserTabs: [pinned], browserActiveTabByThread: { __standalone__: 'pinned' }
    })
    act(() => { useAppStore.getState().setLastNewThreadProjectId(null) })
    expect(input().value).toBe('ordinary words')
    expect(saved().composerDrafts?.__blank__).toBe('ordinary words')
    expect(saved().browserActiveTabByThread?.__standalone__).toBe('pinned')

    // Incognito on: a draft of its own; what the window saves still holds the blank composer's text and pinned selection.
    await act(async () => toggle()!.click())
    await settle()
    const first = useAppStore.getState().incognitoDraft!.key
    expect(input().value).toBe('')
    expect(saved().composerDrafts?.__blank__).toBe('ordinary words')
    expect(saved().browserActiveTabByThread?.__standalone__).toBe('pinned')

    // Sign in on a page in the draft's own tab, then close that tab: its session stays the draft's.
    const { openSurface } = await import('../../src/renderer/lib/surfaces')
    act(() => { openSurface('browser') })
    const signIn = useAppStore.getState().browserTabs.at(-1)!
    expect(signIn.ownerThreadId).toBe(first)
    const signedIn = signIn.incognitoKey!
    expect(signedIn.startsWith(`${first}.`)).toBe(true)
    expect(useAppStore.getState().browserActiveTabByThread).toEqual({ __standalone__: 'pinned', [first]: signIn.id })
    act(() => { useAppStore.getState().closeBrowserTab(signIn.id) })
    expect(useAppStore.getState().browserActiveTabByThread.__standalone__).toBe('pinned')

    // Send: the chat takes the draft and its session; the blank composer's text and pinned selection stay.
    type('a secret question')
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await drawFrame()
    await settle()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]![2]).toMatchObject({ incognito: true, incognitoDraft: first })
    let state = useAppStore.getState()
    expect(state.activeThreadId).toBe('t1')
    expect(state.incognitoSessions).toEqual({ t1: signedIn })
    expect(state.incognitoDraft).toBeNull()
    expect(state.composerDrafts.__blank__).toBe('ordinary words')
    expect(state.browserActiveTabByThread.__standalone__).toBe('pinned')
    expect(saved().composerDrafts?.__blank__).toBe('ordinary words')
    expect(saved().browserActiveTabByThread?.__standalone__).toBe('pinned')
    expect(JSON.stringify(saved())).not.toContain('a secret question')

    // The next new incognito chat starts signed out: a session of its own, never the one the sent chat took.
    const { createAndSelectIncognitoChat } = await import('../../src/renderer/lib/threadActions')
    await act(async () => { await createAndSelectIncognitoChat() })
    await settle()
    const second = useAppStore.getState().incognitoDraft!.key
    expect(second).not.toBe(first)
    act(() => { openSurface('browser') })
    const fresh = useAppStore.getState().browserTabs.at(-1)!
    expect(fresh.ownerThreadId).toBe(second)
    expect(fresh.incognitoKey!.startsWith(`${second}.`)).toBe(true)
    expect(fresh.incognitoKey).not.toBe(signedIn)

    // Off: what it held goes, its session cleared; the blank composer is back with its text and pinned selection.
    await act(async () => toggle()!.click())
    await settle()
    state = useAppStore.getState()
    expect(state.incognitoDraft).toBeNull()
    expect(discardIncognito).toHaveBeenCalledWith([fresh.incognitoKey])
    expect(discardIncognito).not.toHaveBeenCalledWith(expect.arrayContaining([signedIn]))
    expect(input().value).toBe('ordinary words')
    expect(state.composerDrafts.__blank__).toBe('ordinary words')
    expect(state.browserActiveTabByThread.__standalone__).toBe('pinned')
    expect(state.browserTabs.map((entry) => entry.id)).toEqual(['pinned'])
  })
})

