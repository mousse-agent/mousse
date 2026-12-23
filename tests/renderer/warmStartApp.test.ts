// @vitest-environment jsdom
/**
 * The warm start, through the window itself: before the service answers, the window shows what its profile showed
 * last time (the sidebar's threads and the open thread's messages) from its first render; the service's own lists and
 * transcript then take their place without anything on screen changing that did not change (badges, icons, the
 * transcript's scroll position, a new chat's greeting and composer), a window bound to another profile drops it, and a
 * message sent meanwhile goes once when connected.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WarmStartView } from '../../src/shared/warmStart'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/downloads/DownloadsIndicator', () => ({ DownloadsIndicator: () => null }))
vi.mock('../../src/renderer/components/TitleBar', () => ({ TitleBar: () => null }))
vi.mock('../../src/renderer/components/LinuxWindowResizeHandles', () => ({ LinuxWindowResizeHandles: () => null }))
vi.mock('../../src/renderer/components/CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('../../src/renderer/components/ThreadRenameDialog', () => ({ ThreadRenameDialog: () => null }))
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => ({ ...(await importOriginal<object>()), ToastHost: () => null }))
vi.mock('../../src/renderer/components/AutomationsPage', () => ({ AutomationsPage: () => null }))
vi.mock('../../src/renderer/components/chats/ChatWorkspace', () => ({ ChatWorkspace: () => null }))
vi.mock('../../src/renderer/components/MainViewTabs', () => ({ MainViewTabs: () => null }))
vi.mock('../../src/renderer/components/MainViewPanel', () => ({ MainViewPanel: () => null }))
vi.mock('../../src/renderer/components/sideCard/ThreadSideCard', () => ({ ThreadSideCard: () => null }))
vi.mock('../../src/renderer/components/QuickActionEditor', () => ({ QuickActionEditorHost: () => null }))
vi.mock('../../src/renderer/commands/useAppCommands', () => ({ useAppCommands: () => {} }))
vi.mock('../../src/renderer/commands/useCommandShortcuts', () => ({ useCommandShortcuts: () => {} }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const WARM_PROFILE = 'prf_warm'
const OTHER_PROFILE = 'prf_other'
const T = '2026-11-20T10:00:00.000Z'
const thread = (id: string, name: string) => ({ id, name, createdAt: T, updatedAt: T, startedAt: T, order: 0 })
const say = (id: string, role: 'user' | 'assistant', content: string, extra: object = {}) => ({ id, role, content, timestamp: T, ...extra })
const profile = (id: string, displayName: string) => ({ id, displayName, color: '#336699', status: 'active', revision: 1, isDefault: id === WARM_PROFILE })

const warmView: WarmStartView = {
  profileId: WARM_PROFILE,
  profile: profile(WARM_PROFILE, 'Work') as never,
  threads: [thread('t-release', 'Release notes'), thread('t-login', 'Fix the login')] as never,
  projects: [],
  activeThreadId: 't-release',
  // The reply was still being written when the window closed.
  messages: [say('m1', 'user', 'Ship the warm start'), say('m2', 'assistant', 'Writing the cache now', { streaming: true })] as never
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** Every call the window made, with its arguments, in order. */
let calls: Array<{ method: string; args: unknown[] }>
/** The main process's events the window listens to, by `section.onName`. */
let listeners: Record<string, (...args: unknown[]) => void>
let profilesList: ReturnType<typeof deferred<unknown>>
let profilesStatus: ReturnType<typeof deferred<unknown>>
let initialize: ReturnType<typeof deferred<void>>

let extraAnswers: Record<string, (...args: unknown[]) => unknown> = {}

function stubBridge(view: WarmStartView | null): void {
  // Never settles; callable too, for the calls whose answer is an unsubscribe function.
  const never: Record<string, unknown> & (() => void) = Object.assign(() => undefined, {})
  never.then = () => never
  never.catch = () => never
  never.finally = () => never
  const pending = () => never
  const settings = { provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permissions: { defaultMode: 'accept_edits' }, integrations: { skills: { enabledSkills: [] } } }
  const answers: Record<string, (...args: unknown[]) => unknown> = {
    // Main hands the warm start to the preload synchronously, before the window's first frame.
    'app.warmStartView': () => view,
    'profiles.list': () => profilesList.promise,
    'profiles.status': () => profilesStatus.promise,
    'threads.initialize': () => initialize.promise,
    'settings.get': () => Promise.resolve(settings),
    'settings.getOptions': () => Promise.resolve({ themes: [], accentColors: [], agentTypes: [], llmProviders: [{ id: 'claude-subscription', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }] }),
    'skills.list': () => Promise.resolve({ skills: [] }),
    'orchestrator.isTurnActive': () => Promise.resolve(false),
    'threads.get': (id) => Promise.resolve(thread(String(id), 'Release notes')),
    'threads.select': () => Promise.resolve(),
    'queue.list': () => Promise.resolve([]),
    ...extraAnswers
  }
  const section = (name: string): unknown => new Proxy({}, {
    get: (_target, key) => {
      if (typeof key !== 'string' || key === 'then') return undefined
      const method = `${name}.${key}`
      if (key.startsWith('on')) return (listener: (...args: unknown[]) => void) => { listeners[method] = listener; return () => undefined }
      return (...args: unknown[]) => {
        calls.push({ method, args })
        return (answers[method] ?? pending)(...args)
      }
    }
  })
  const sections: Record<string, unknown> = { platform: 'win32' }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section(key)
      return target[key]
    }
  })
}

let host: HTMLDivElement
let root: Root
let useAppStore: typeof import('../../src/renderer/stores/appStore').useAppStore

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

/** The window's code, fresh, as after a restart; nothing rendered yet. */
async function load(): Promise<typeof import('../../src/renderer/App').default> {
  vi.resetModules()
  const { default: App } = await import('../../src/renderer/App')
  ;({ useAppStore } = await import('../../src/renderer/stores/appStore'))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return App
}

/** Opens a window: the app starts fresh, as after a restart. */
async function launch(): Promise<void> {
  const App = await load()
  await act(async () => root.render(createElement(App)))
  await settle()
}

/** The service answers: the window's trusted binding, then its lists and the open thread's view. */
async function bind(boundProfile: string): Promise<void> {
  profilesList.resolve({ defaultProfileId: WARM_PROFILE, profiles: [profile(WARM_PROFILE, 'Work'), profile(OTHER_PROFILE, 'Home')] })
  profilesStatus.resolve({ binding: { profileId: boundProfile, epoch: 1 } })
  await settle()
}

async function connect(boundProfile: string, fresh: { threads: unknown[]; messages: unknown[]; projects?: unknown[]; threadId?: string }): Promise<void> {
  await bind(boundProfile)
  const threadId = fresh.threadId ?? 't-release'
  await act(async () => {
    listeners['projects.onUpdated']!(fresh.projects ?? [])
    listeners['threads.onUpdated']!(fresh.threads, { epoch: 'service', seq: 1, generation: 1 })
    listeners['threads.onSelected']!({ id: threadId })
    listeners['threads.onView']!({ threadId, messages: fresh.messages, agents: [], tasks: [] })
  })
  initialize.resolve()
  await settle(20)
}

const sidebarText = () => host.querySelector('[data-mousse="sidebar"]')?.textContent ?? ''
const chatText = () => host.querySelector('[data-mousse="chat"]')?.textContent ?? ''
const composer = () => host.querySelector<HTMLTextAreaElement>('[data-mousse="chat"] .composer-input')!
const callsNaming = (id: string) => calls.filter((call) => JSON.stringify(call.args).includes(id))
const sends = () => calls.filter((call) => call.method === 'orchestrator.sendToThread' || call.method === 'orchestrator.send')

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function typeAndSend(text: string): Promise<void> {
  await type(text)
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await settle()
}

const freshThreads = [thread('t-release', 'Release notes, final'), thread('t-login', 'Fix the login')]
const freshMessages = [say('m1', 'user', 'Ship the warm start'), say('m2', 'assistant', 'The cache is written and read at launch')]

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } })
  window.localStorage.clear()
  // The person's flat thread list for that profile, as saved on this computer.
  window.localStorage.setItem(`mousse-profile-${WARM_PROFILE}-workspace`, JSON.stringify({ threadsSidebarView: 'threads', lastThreadListView: 'threads' }))
  calls = []
  listeners = {}
  extraAnswers = {}
  profilesList = deferred()
  profilesStatus = deferred()
  initialize = deferred()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('the window before the service answers', () => {
  it('shows the last thread list and the open thread\'s messages, and asks nothing with the profile it came from', async () => {
    stubBridge(warmView)
    await launch()
    expect(sidebarText()).toContain('Release notes')
    expect(sidebarText()).toContain('Fix the login')
    expect(chatText()).toContain('Ship the warm start')
    expect(chatText()).toContain('Writing the cache now')
    expect(callsNaming(WARM_PROFILE)).toEqual([])
    expect(calls.map((call) => call.method)).toContain('profiles.status')
  })

  it('drops what it showed when the window is bound to another profile', async () => {
    stubBridge(warmView)
    await launch()
    profilesList.resolve({ defaultProfileId: WARM_PROFILE, profiles: [profile(WARM_PROFILE, 'Work'), profile(OTHER_PROFILE, 'Home')] })
    profilesStatus.resolve({ binding: { profileId: OTHER_PROFILE, epoch: 1 } })
    await settle()
    expect(useAppStore.getState().profileId).toBe(OTHER_PROFILE)
    expect(sidebarText()).not.toContain('Release notes')
    expect(host.textContent).not.toContain('Ship the warm start')
    expect(callsNaming(WARM_PROFILE)).toEqual([])
  })

  it('opens by itself when the service answers after the start failed, and tries once each time it does', async () => {
    stubBridge(warmView)
    await launch()
    const tries = () => calls.filter((call) => call.method === 'profiles.status').length
    const fail = async () => {
      const [list, status] = [profilesList, profilesStatus]
      profilesList = deferred()
      profilesStatus = deferred()
      status.promise.catch(() => undefined)
      list.reject(new Error('MMS reconnect timed out after 30000ms'))
      status.reject(new Error('MMS reconnect timed out after 30000ms'))
      await settle()
    }
    const service = async (state: string) => {
      await act(async () => listeners['app.onServiceConnectionChanged']!(state))
      await settle()
    }
    await fail()
    expect(chatText()).toContain('Could not connect to workspace')
    // Nothing answers yet: the window does not keep asking.
    await service('connecting')
    expect(tries()).toBe(1)

    await service('ready')
    expect(tries()).toBe(2)
    expect(chatText()).not.toContain('Could not connect to workspace')
    // Fails for another reason: said, with Retry, and not tried over and over.
    await fail()
    expect(chatText()).toContain('Could not connect to workspace')
    expect(tries()).toBe(2)

    await service('ready')
    expect(tries()).toBe(3)
    await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages })
    expect(chatText()).toContain('The cache is written and read at launch')
    // A connection that comes back later leaves the open workspace alone.
    const opened = calls.filter((call) => call.method === 'threads.initialize').length
    await service('ready')
    expect(calls.filter((call) => call.method === 'threads.initialize')).toHaveLength(opened)
    expect(chatText()).toContain('The cache is written and read at launch')
  })

  it('sends a message typed before the window connected once, when it connects', async () => {
    stubBridge(warmView)
    await launch()
    await typeAndSend('Also cover the quit')
    expect(sends()).toEqual([])
    expect(chatText()).toContain('Sends when connected')

    await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages })
    expect(sends()).toHaveLength(1)
    expect(JSON.stringify(sends()[0]!.args)).toContain('Also cover the quit')
    await settle(20)
    expect(sends()).toHaveLength(1)
  })

  describe('what is typed while it says Connecting', () => {
    const saved = (id: string) => JSON.parse(window.localStorage.getItem(`mousse-profile-${id}-workspace`) ?? '{}') as { composerDrafts?: Record<string, string>; threadsSidebarView?: string }
    /** The window reloads: its page goes, and only what was saved stays. */
    async function reload(): Promise<void> {
      await act(async () => { window.dispatchEvent(new Event('pagehide')) })
      act(() => root.unmount())
      host.remove()
      await launch()
    }

    it('is there again after a reload, and once the window is connected', async () => {
      stubBridge(warmView)
      await launch()
      await type('Also cover the quit')
      await reload()
      expect(composer().value).toBe('Also cover the quit')
      await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages })
      expect(composer().value).toBe('Also cover the quit')
      expect(sends()).toEqual([])
    })

    it('comes back to the composer when it was held to be sent', async () => {
      stubBridge(warmView)
      await launch()
      await typeAndSend('Also cover the quit')
      await reload()
      expect(composer().value).toBe('Also cover the quit')
    })

    it('keeps the rest of the saved workspace, another window\'s newer drafts among it', async () => {
      stubBridge(warmView)
      await launch()
      const other = { threadsSidebarView: 'pinned', composerDrafts: { 't-login': 'Typed in another window' } }
      window.localStorage.setItem(`mousse-profile-${WARM_PROFILE}-workspace`, JSON.stringify(other))
      await type('Also cover the quit')
      await act(async () => { window.dispatchEvent(new Event('pagehide')) })
      expect(saved(WARM_PROFILE)).toEqual({ ...other, composerDrafts: { 't-login': 'Typed in another window', 't-release': 'Also cover the quit' } })
    })

    it('stays with its own profile when the window is bound to another one', async () => {
      stubBridge(warmView)
      await launch()
      await type('Also cover the quit')
      await bind(OTHER_PROFILE)
      expect(useAppStore.getState().profileId).toBe(OTHER_PROFILE)
      expect(saved(WARM_PROFILE).composerDrafts).toEqual({ 't-release': 'Also cover the quit' })
      expect(saved(OTHER_PROFILE).composerDrafts ?? {}).toEqual({})
    })
  })
})
