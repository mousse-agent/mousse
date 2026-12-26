// @vitest-environment jsdom
/**
 * The warm start, through the window itself: before the service answers, the window shows what its profile showed
 * last time (the sidebar's threads and the open thread's messages) from its first render; the service's own lists and
 * transcript then take their place without anything on screen changing that did not change (badges, icons, the
 * transcript's scroll position, a new chat's greeting and composer), a window bound to another profile drops it, and a
 * message sent meanwhile goes once when connected.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WarmStartView } from '../../src/shared/warmStart'
import { act } from './testAct'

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
const build = vi.hoisted(() => ({ groups: false }))
vi.mock('../../src/shared/groupsPreview', () => ({ get GROUPS_PREVIEW() { return build.groups } }))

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

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/App') }, 120_000)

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
  vi.useRealTimers()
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

  it('shows the account it was signed in with from the first frame, and keeps it once bound', async () => {
    stubBridge({ ...warmView, account: { configured: true, state: 'connected', profile: { username: 'ada.l', revision: 1 } } })
    await launch()
    const shown = () => host.querySelector('.profile-sidebar-trigger strong')?.textContent
    expect(shown()).toBe('ada.l')
    await bind(WARM_PROFILE)
    expect(shown()).toBe('ada.l')
  })

  it('keeps two checkouts of a repository as one project while the service has not read them yet', async () => {
    window.localStorage.setItem(`mousse-profile-${WARM_PROFILE}-workspace`, JSON.stringify({ threadsSidebarView: 'projects', lastThreadListView: 'projects' }))
    const checkout = (id: string, name: string, order: number) => ({ id, name, path: `/code/${name}`, createdAt: T, order })
    const listed = [checkout('p1', 'atlas', 0), checkout('p2', 'atlas-fix', 1)]
    const repositoryOrigin = `origin_${'a'.repeat(64)}`
    stubBridge({ ...warmView, projects: listed.map((project) => ({ ...project, repositoryOrigin })) as never })
    await launch()
    const names = () => ['atlas-fix', 'atlas'].filter((name) => [...host.querySelectorAll('[data-mousse="sidebar"] span')].some((span) => span.textContent === name))
    expect(names()).toEqual(['atlas'])
    await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages, projects: listed })
    expect(names()).toEqual(['atlas'])
    await act(async () => { listeners['projects.onUpdated']!([{ ...listed[0], repositoryOrigin }, { ...listed[1], repositoryOrigin: null }]) })
    await settle()
    expect(names()).toEqual(['atlas-fix', 'atlas'])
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

  describe('when connecting takes long', () => {
    const LIMIT_MS = 30_000
    const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
    const error = () => host.querySelector('[role="alert"]')?.textContent ?? ''
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true }) })

    it.each([['the saved view', warmView], ['the full page', null]])('says so at the limit in %s, then opens by itself', async (_where, view) => {
      stubBridge(view)
      await launch()
      await pass(LIMIT_MS - 5_000)
      expect(error()).toBe('')
      await pass(5_000)
      expect(error()).toContain('Could not connect to workspace')
      expect(error()).toContain('Retry')
      expect(calls.filter((call) => call.method === 'profiles.status')).toHaveLength(1)

      await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages })
      expect(error()).toBe('')
      expect(useAppStore.getState().workspaceReady).toBe(true)
      expect(chatText()).toContain('The cache is written and read at launch')
    })

    it('has one limit for the binding and the lists after it', async () => {
      stubBridge(warmView)
      await launch()
      await pass(LIMIT_MS - 5_000)
      await bind(WARM_PROFILE)
      expect(error()).toBe('')
      await pass(5_000)
      expect(error()).toContain('Could not connect to workspace')
    })

    it('asks again by itself when the app connects after it had given up', async () => {
      stubBridge(warmView)
      await launch()
      await act(async () => { profilesList.reject(new Error('gave up')) })
      await settle()
      expect(error()).toContain('Could not connect to workspace')
      profilesList = deferred()
      await act(async () => { listeners['app.onServiceConnectionChanged']!('ready') })
      expect(error()).toBe('')
      await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages })
      expect(useAppStore.getState().workspaceReady).toBe(true)
    })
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

/**
 * Groups by build (`GROUPS_PREVIEW`), for a person who had a Group and a half-made one before this build: a window asks
 * for Groups by itself then, before Chats is opened.
 */
describe('Groups in the window', () => {
  const GROUP = { groupId: 'a'.repeat(32), name: 'Atlas', revision: '1', myMemberId: 'e'.repeat(32), role: 'owner', membersCanAddChannels: true, membersCanInvite: true, channels: [{ channelId: 'c'.repeat(32), name: 'general', isGeneral: true, unread: 2 }] }
  const SAVED = { [`mousse.groups.had.${WARM_PROFILE}`]: '1', [`mousse-group-creation:scope:${'d'.repeat(32)}`]: JSON.stringify({ scope: 'scope', at: 1, request: { opId: 'd'.repeat(32), name: 'Half made' } }) }
  const asked = () => calls.filter((call) => call.method === 'platformRequest.request').map((call) => String(call.args[0])).filter((method) => method.startsWith('groups.'))
  const sections = () => [...host.querySelectorAll('.chats-sidebar-content > section')].map((section) => section.getAttribute('aria-label'))

  async function open(groups: boolean): Promise<void> {
    build.groups = groups
    for (const [key, value] of Object.entries(SAVED)) window.localStorage.setItem(key, value)
    const answers: Record<string, unknown> = { 'groups.capabilities': { capabilities: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send'] }, 'groups.list': { groups: [GROUP] } }
    extraAnswers['platformRequest.request'] = (method) => String(method) in answers ? Promise.resolve(answers[String(method)]) : Promise.reject(new Error('offline'))
    stubBridge(warmView)
    await launch()
    await connect(WARM_PROFILE, { threads: freshThreads, messages: freshMessages })
  }
  const openChats = async () => {
    const tab = [...host.querySelectorAll<HTMLElement>('[data-mousse="sidebar"] button')].find((button) => button.textContent?.trim() === 'Chats')!
    await act(async () => tab.click())
    await settle()
  }
  afterEach(() => { build.groups = false })

  it('are not shown or asked for in a build without them, and what was saved of them stays', async () => {
    await open(false)
    await openChats()
    expect(sections()).toEqual(['Bots'])
    expect(asked()).toEqual([])
    // A notification or a dialog left open from elsewhere has nothing to open either.
    await act(async () => { listeners['app.onOpenGroup']!({ groupId: GROUP.groupId, channelId: GROUP.channels[0]!.channelId }) })
    await settle()
    expect(asked()).toEqual([])
    expect(host.textContent).not.toContain('Atlas')
    for (const [key, value] of Object.entries(SAVED)) expect(window.localStorage.getItem(key)).toBe(value)
  })

  it('are listed in a build with them, before Chats is opened', async () => {
    await open(true)
    expect(asked()).toContain('groups.list')
    await openChats()
    expect(sections()).toEqual(['Bots', 'Groups'])
    expect(host.querySelector('section[aria-label="Groups"]')!.textContent).toContain('Atlas')
  })
})
