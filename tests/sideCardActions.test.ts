import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActionsSection } from '../src/renderer/components/sideCard/ActionsSection'
import { ERROR_FEEDBACK_MS, createRunController, type RunFeedback } from '../src/renderer/components/sideCard/actionsRunLogic'
import type { QuickAction } from '../src/renderer/lib/quickActions'
import { ProfileQuickActions } from '../src/mms/quickActions/ProfileQuickActions'
import type { QuickActionChange } from '../src/shared/quickActions'
import { useAppStore } from '../src/renderer/stores/appStore'
import { startQuickActionsSync, useQuickActionsStore } from '../src/renderer/stores/quickActionsStore'

const labels = () => useQuickActionsStore.getState().actions.map((action) => action.label)
const input = (label: string, payload = 'echo hi') => ({ label, kind: 'bash' as const, payload })

const setProfile = (profileId: string) => useAppStore.setState({ profileId })

const serviceFolder = mkdtempSync(join(tmpdir(), 'side-card-actions-'))
afterAll(() => rmSync(serviceFolder, { recursive: true, force: true }))
let serviceFiles = 0

/**
 * This computer's service as a window reaches it: each profile's actions for every project kept by the service's own
 * store (`ProfileQuickActions`), and every window told when they change (`quickActions:updated`). The window is bound to
 * the app's active profile.
 */
function fakeService() {
  const stores = new Map<string, ProfileQuickActions>()
  const storeOf = (profileId: string) => {
    let store = stores.get(profileId)
    if (!store) stores.set(profileId, (store = new ProfileQuickActions(join(serviceFolder, `${profileId}-${serviceFiles++}.json`))))
    return store
  }
  const listeners = new Set<(update: unknown) => void>()
  const tell = (version: number) => { for (const listener of [...listeners]) listener({ version }) }
  /** A read to hold back: it answers with the list as it was when asked, once let go. */
  let held: Promise<void> | undefined
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    const profileId = useAppStore.getState().profileId
    if (method === 'quickActions.get' || method === 'quickActions.change') {
      // As the service: a request for another profile than the connection's is refused.
      if (params.profileId !== profileId) throw Object.assign(new Error('Request profile does not match the connection'), { code: 'profile_mismatch' })
    }
    const store = storeOf(profileId)
    if (method === 'quickActions.get') {
      const snapshot = store.snapshot()
      const wait = held
      held = undefined
      if (wait) await wait
      return snapshot
    }
    if (method === 'quickActions.change') {
      const { snapshot, changed } = store.change(params.change as QuickActionChange)
      if (changed) tell(snapshot.version)
      return snapshot
    }
    return { ok: true }
  })
  vi.stubGlobal('window', {
    mousse: {
      platformRequest: { request },
      quickActions: {
        onUpdated: (listener: (update: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener) }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  })
  useAppStore.setState({ profileReady: true, projects: [] })
  /** Another window, or an agent, changed a profile's list in the service. */
  const changeElsewhere = (profileId: string, change: QuickActionChange) => {
    const { snapshot, changed } = storeOf(profileId).change(change)
    if (changed) tell(snapshot.version)
  }
  /** Holds the next read back until the returned function lets it go. */
  const holdNextRead = () => {
    let release!: () => void
    held = new Promise<void>((resolve) => { release = resolve })
    return release
  }
  return { request, storeOf, changeElsewhere, holdNextRead }
}

/** The store, on the active profile, once it has read that profile's list from the service. */
const loaded = async () => {
  await useQuickActionsStore.getState().refresh()
  return useQuickActionsStore.getState()
}
const action = (id: string, label: string, extra: Partial<QuickAction> = {}): QuickAction =>
  ({ id, label, kind: 'bash', payload: 'echo hi', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...extra })

// Server rendering reads a store's initial state, so the seed goes there too.
const initialApp = { ...useAppStore.getInitialState() }
const initialActions = { ...useQuickActionsStore.getInitialState() }
const seedRender = (appProfile: string) => {
  Object.assign(useAppStore.getInitialState(), { profileId: appProfile })
  const { profileId, actions } = useQuickActionsStore.getState()
  Object.assign(useQuickActionsStore.getInitialState(), { profileId, actions })
}
const render = () => renderToStaticMarkup(createElement(ActionsSection, { threadId: 't1', projectId: null }))

beforeEach(() => {
  useQuickActionsStore.setState({ profileId: null, actions: [], version: -1, projectActions: {} })
  setProfile('alice')
})

afterEach(() => {
  vi.unstubAllGlobals()
  useAppStore.setState({ profileId: 'default', profileReady: false, projects: [] })
  useQuickActionsStore.setState({ profileId: null, actions: [], version: -1, projectActions: {} })
  Object.assign(useAppStore.getInitialState(), initialApp)
  Object.assign(useQuickActionsStore.getInitialState(), initialActions)
})

describe('quick actions store', () => {
  it('reads each profile’s list from the service, the built-in action first, and keeps profiles apart', async () => {
    fakeService()
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    await useQuickActionsStore.getState().add(input('Alice only'), 'alice')
    expect(labels()).toEqual(['Commit and push', 'Alice only'])

    setProfile('bob')
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    setProfile('alice')
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Alice only'])
  })

  it('adds, edits and removes through the service', async () => {
    const service = fakeService()
    await loaded()
    await useQuickActionsStore.getState().add(input('Status', 'git status'), 'alice')
    const added = useQuickActionsStore.getState().actions.find((entry) => entry.label === 'Status')
    expect(added).toMatchObject({ kind: 'bash', payload: 'git status' })

    await useQuickActionsStore.getState().update(added!.id, { label: '  Status short  ', kind: 'send-current', payload: 'Show status' }, 'alice')
    expect(useQuickActionsStore.getState().actions.find((entry) => entry.id === added!.id)).toMatchObject({ label: 'Status short', kind: 'send-current', payload: 'Show status' })
    expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Status short'])

    await useQuickActionsStore.getState().remove(added!.id, 'alice')
    expect(labels()).toEqual(['Commit and push'])
    expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.label)).toEqual(['Commit and push'])
  })

  it('sends nothing when an action is saved as it was, so a built-in one stays built in', async () => {
    const service = fakeService()
    const builtIn = (await loaded()).actions[0]!
    service.request.mockClear()
    await useQuickActionsStore.getState().update(builtIn.id, { label: builtIn.label, kind: builtIn.kind, payload: builtIn.payload }, 'alice')
    expect(service.request.mock.calls.map(([method]) => method)).not.toContain('quickActions.change')
  })

  it('ignores add, update and remove made for a profile that is no longer active', async () => {
    const service = fakeService()
    const builtIn = (await loaded()).actions[0]!
    // The editor was opened in alice's profile, then the user switched to bob.
    setProfile('bob')
    const stale = useQuickActionsStore.getState()
    await stale.update(builtIn.id, { label: 'Edited in alice', kind: 'bash', payload: 'echo alice' }, 'alice')
    await stale.add(input('Added in alice'), 'alice')
    await stale.remove(builtIn.id, 'alice')
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    expect(service.storeOf('alice').snapshot().version).toBe(0)
    expect(service.storeOf('bob').snapshot().version).toBe(0)
  })

  it('still applies an edit made for the active profile after another profile was open', async () => {
    const service = fakeService()
    const builtIn = (await loaded()).actions[0]!
    setProfile('bob')
    await loaded()
    await useQuickActionsStore.getState().update(builtIn.id, { label: 'Bob edit', kind: 'bash', payload: 'echo bob' }, 'bob')
    expect(labels()).toEqual(['Bob edit'])
    expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.label)).toEqual(['Commit and push'])
  })

  it('keeps the new-action draft when the editor closes and drops it on a profile switch', () => {
    const store = useQuickActionsStore.getState()
    store.syncProfile()
    store.openEditor({ mode: 'add' }, 'alice')
    store.setDraft({ label: 'Half written', kind: 'bash', payload: 'git status' })
    store.closeEditor()
    expect(useQuickActionsStore.getState().draft).toEqual({ label: 'Half written', kind: 'bash', payload: 'git status' })

    // Reopening "Add action" offers the draft again; it is still not an action.
    useQuickActionsStore.getState().openEditor({ mode: 'add' }, 'alice')
    expect(useQuickActionsStore.getState().draft).not.toBeNull()

    setProfile('bob')
    useQuickActionsStore.getState().syncProfile()
    expect(useQuickActionsStore.getState().draft).toBeNull()
  })

})

describe('live quick actions', () => {
  it('shows a change another window or an agent made, as soon as the service says so', async () => {
    const service = fakeService()
    const stop = startQuickActionsSync()
    try {
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push']))
      service.changeElsewhere('alice', { op: 'save', action: action('qa-elsewhere', 'From another window') })
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push', 'From another window']))
      service.changeElsewhere('alice', { op: 'remove', id: 'built-in-commit-push' })
      await vi.waitFor(() => expect(labels()).toEqual(['From another window']))
    } finally {
      stop()
    }
  })

  it('reads again for a change told while a read was on its way, and keeps the newer list', async () => {
    const service = fakeService()
    const stop = startQuickActionsSync()
    try {
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push']))
      const release = service.holdNextRead()
      const first = useQuickActionsStore.getState().refresh()
      try {
        service.changeElsewhere('alice', { op: 'save', action: action('qa-new', 'Added meanwhile') })
        await vi.waitFor(() => expect(labels()).toEqual(['Commit and push', 'Added meanwhile']))
      } finally {
        release()
        await first
      }
      expect(labels()).toEqual(['Commit and push', 'Added meanwhile'])
    } finally {
      stop()
    }
  })

  it('does not take another profile’s change for the active one', async () => {
    const service = fakeService()
    const stop = startQuickActionsSync()
    try {
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push']))
      service.changeElsewhere('bob', { op: 'save', action: action('qa-bob', 'Bob only') })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(labels()).toEqual(['Commit and push'])
    } finally {
      stop()
    }
  })

  it('loads linked checkout actions when its list revision changes, including deletions', async () => {
    const local = { id: 'local', path: '/project', name: 'Project', createdAt: '', order: 0 }
    const remote = { id: 'nod_remote:remote', node: 'nod_remote', checkoutOf: local.id, path: '/checkout', name: 'Project', createdAt: '', order: 1 }
    const action = { id: 'test-action', ...input('Run on either checkout'), createdAt: '', updatedAt: '' }
    const snapshots = [{ version: 1, actions: [action] }, { version: 2, actions: [] }]
    const request = vi.fn(async (method: string) => (method === 'projects.quickActions' ? snapshots.shift() : undefined))
    vi.stubGlobal('window', { mousse: { platformRequest: { request } } })
    useAppStore.setState({ profileReady: true, projects: [local, { ...remote, quickActionsVersion: 1 }] })
    const stop = startQuickActionsSync()
    try {
      await vi.waitFor(() => expect(useQuickActionsStore.getState().projectActions[remote.id]?.actions).toEqual([action]))
      expect(request).toHaveBeenCalledWith('projects.quickActions', { projectId: remote.id })

      useAppStore.setState({ projects: [local, { ...remote, quickActionsVersion: 2 }] })
      await vi.waitFor(() => expect(useQuickActionsStore.getState().projectActions[remote.id]?.actions).toEqual([]))
    } finally {
      stop()
      useAppStore.setState({ profileReady: false, projects: [] })
    }
  })

})

describe('running actions', () => {
  const action = (id: string): QuickAction => ({
    id, label: id, kind: 'bash', payload: 'echo', createdAt: '2026-10-24T10:00:00Z', updatedAt: '2026-10-24T10:00:00Z'
  })
  const deferred = () => {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('ignores a slow action that finishes after it was cancelled, and clears the feedback', async () => {
    const slow = deferred()
    const seen: Array<RunFeedback | null> = []
    // One controller per profile; the store cancels the departing profile's.
    const forAlice = createRunController({ execute: () => slow.promise, onFeedback: (feedback) => seen.push(feedback) })
    const pending = forAlice.run(action('a'), 'alice')
    forAlice.cancel()
    const bobSeen: Array<RunFeedback | null> = []
    const forBob = createRunController({ execute: () => new Promise<void>(() => undefined), onFeedback: (feedback) => bobSeen.push(feedback) })
    void forBob.run(action('b'), 'bob')

    slow.resolve()
    await pending
    vi.advanceTimersByTime(ERROR_FEEDBACK_MS)
    expect(seen).toEqual([{ id: 'a', phase: 'running' }, null])
    expect(bobSeen).toEqual([{ id: 'b', phase: 'running' }])
  })

  it('does not start a second run while one is still in flight', async () => {
    const first = deferred()
    const seen: Array<RunFeedback | null> = []
    const execute = vi.fn(() => first.promise)
    const runs = createRunController({ execute, onFeedback: (feedback) => seen.push(feedback) })
    const older = runs.run(action('a'), 'alice')
    expect(runs.isRunning()).toBe(true)
    await runs.run(action('a'), 'alice')
    await runs.run(action('b'), 'alice')
    expect(execute).toHaveBeenCalledTimes(1)
    first.resolve()
    await older
    expect(seen).toEqual([{ id: 'a', phase: 'running' }, { id: 'a', phase: 'done' }])
    expect(runs.isRunning()).toBe(false)
    await runs.run(action('b'), 'alice')
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('stays blocked after cancel until the action itself settles', async () => {
    const slow = deferred()
    const execute = vi.fn(() => slow.promise)
    const runs = createRunController({ execute, onFeedback: () => undefined })
    const pending = runs.run(action('a'), 'alice')
    runs.cancel()
    expect(runs.isRunning()).toBe(true)
    await runs.run(action('a'), 'alice')
    expect(execute).toHaveBeenCalledTimes(1)
    slow.resolve()
    await pending
    expect(runs.isRunning()).toBe(false)
  })
})

describe('actions section rendering', () => {
  it('renders no list while the store still holds another profile', async () => {
    fakeService()
    await loaded()
    seedRender('bob')
    const html = render()
    expect(html).not.toContain('Commit and push')
    expect(html).toContain('Add action')
  })
})
