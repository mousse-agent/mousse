import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QuickActionDialog } from '../src/renderer/components/QuickActionEditor'
import { ActionsSection } from '../src/renderer/components/sideCard/ActionsSection'
import {
  DONE_FEEDBACK_MS,
  ERROR_FEEDBACK_MS,
  createRunController,
  type RunFeedback
} from '../src/renderer/components/sideCard/actionsRunLogic'
import type { QuickAction } from '../src/renderer/lib/quickActions'
import { quickActionsMoved, saveQuickActions } from '../src/renderer/lib/quickActions'
import { ProfileQuickActions } from '../src/mms/quickActions/ProfileQuickActions'
import type { QuickActionChange } from '../src/shared/quickActions'
import { migrateLegacyProfilePreferences, profilePreferenceKey } from '../src/renderer/lib/profilePreferences'
import { useAppStore } from '../src/renderer/stores/appStore'
import { startQuickActionsSync, useQuickActionsStore } from '../src/renderer/stores/quickActionsStore'

const storage = new Map<string, string>()
const stored = (profileId: string) =>
  JSON.parse(storage.get(profilePreferenceKey(profileId, 'quickActions.v1')) ?? 'null') as Array<{ id: string; label: string }> | null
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
  /** The profile the window's connection is bound to in the service; the app's active one unless a test moves it. */
  let bound: string | undefined
  /** A read to hold back: it answers with the list as it was when asked, once let go. */
  let held: Promise<void> | undefined
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    const profileId = bound ?? useAppStore.getState().profileId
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
  let created: ((raw: unknown) => void) | undefined
  /** The service's profiles, as the profile menu reads them: alice is the installation's default. */
  const listProfiles = vi.fn(async () => ({
    defaultProfileId: 'alice',
    profiles: [{ id: 'alice', isDefault: true, status: 'active' }, { id: 'bob', isDefault: false, status: 'active' }]
  }))
  vi.stubGlobal('window', {
    mousse: {
      platformRequest: { request },
      profiles: { list: listProfiles },
      quickActions: {
        onUpdated: (listener: (update: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
        onCreated: (listener: (raw: unknown) => void) => { created = listener; return () => { created = undefined } }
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
  return { request, listProfiles, storeOf, changeElsewhere, created: (raw: unknown) => created?.(raw), bindTo: (profileId: string | undefined) => { bound = profileId }, holdNextRead }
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

/** Keys storage refuses to write, as when it is full. */
const refused = new Set<string>()

beforeEach(() => {
  storage.clear()
  refused.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (refused.has(key)) throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' })
      storage.set(key, value)
    }
  })
  useQuickActionsStore.setState({ profileId: null, actions: [], version: -1, legacy: [] })
  setProfile('alice')
})

afterEach(() => {
  vi.unstubAllGlobals()
  useAppStore.setState({ profileId: 'default', profileReady: false, projects: [] })
  useQuickActionsStore.setState({ profileId: null, actions: [], version: -1, legacy: [] })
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
    // Nothing is kept in the window's own storage any more.
    expect(stored('alice')).toBeNull()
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
    // So another window's old list, merged later, that removed it still removes it.
    service.changeElsewhere('alice', { op: 'adopt', actions: [], removed: ['built-in-commit-push'] })
    expect(service.storeOf('alice').snapshot().actions).toEqual([])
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

  it('adds an action an agent handed the windows once, and ignores malformed ones', async () => {
    const service = fakeService()
    await loaded()
    const created = { id: 'agent-1', label: 'Run tests', kind: 'bash', payload: 'npm test' }
    useQuickActionsStore.getState().receiveCreated(created)
    await vi.waitFor(() => expect(labels()).toEqual(['Commit and push', 'Run tests']))
    useQuickActionsStore.getState().receiveCreated(created)
    useQuickActionsStore.getState().receiveCreated({ label: '', kind: 'bash', payload: 'x' })
    useQuickActionsStore.getState().receiveCreated(null)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(service.storeOf('alice').snapshot().actions.filter((entry) => entry.id === 'agent-1')).toHaveLength(1)
  })
})

describe('moving a window’s own actions into the service', () => {
  it('hands an empty service this window’s list once, then keeps only its entries made for a project', async () => {
    const service = fakeService()
    saveQuickActions([
      action('built-in-commit-push', 'Commit', { kind: 'send-current', isBuiltIn: true }),
      action('qa-lint', 'Lint'),
      action('qa-old', 'Old project entry', { projectId: 'p1' })
    ], 'alice')
    const store = await loaded()
    expect(store.actions.map((entry) => entry.label)).toEqual(['Commit', 'Lint'])
    expect(store.legacy.map((entry) => entry.id)).toEqual(['qa-old'])
    expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.label)).toEqual(['Commit', 'Lint'])
    expect(stored('alice')?.map((entry) => entry.id)).toEqual(['qa-old'])
    expect(quickActionsMoved('alice')).toBe(true)
    // Done once: the service's list is read from now on.
    await loaded()
    expect(service.request.mock.calls.filter(([method, params]) => method === 'quickActions.change' && (params as { change: { op: string } }).change.op === 'adopt')).toHaveLength(1)
  })

  it('merges this window’s list in after an agent’s action came first, with its change to the built-in action', async () => {
    const service = fakeService()
    service.storeOf('alice').change({ op: 'save', action: action('agent-1', 'From the agent') })
    saveQuickActions([
      action('built-in-commit-push', 'Commit', { kind: 'send-current', isBuiltIn: true }),
      action('qa-lint', 'Lint'),
      action('qa-old', 'Old project entry', { projectId: 'p1' })
    ], 'alice')
    const store = await loaded()
    expect(store.actions.map((entry) => entry.label)).toEqual(['Commit', 'From the agent', 'Lint'])
    expect(stored('alice')?.map((entry) => entry.id)).toEqual(['qa-old'])
    expect(quickActionsMoved('alice')).toBe(true)
  })

  it('keeps the built-in action removed when this window had removed it, also after an agent’s action came first', async () => {
    const service = fakeService()
    service.storeOf('alice').change({ op: 'save', action: action('agent-1', 'From the agent') })
    // This window's list began with the built-in action; without it, it was removed here.
    saveQuickActions([action('qa-lint', 'Lint')], 'alice')
    const store = await loaded()
    expect(store.actions.map((entry) => entry.label)).toEqual(['From the agent', 'Lint'])
    expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.id)).toEqual(['agent-1', 'qa-lint'])
  })

  it('hands over a list too long for one request in parts, each within the limit, keeping every action', async () => {
    const service = fakeService()
    const long = Array.from({ length: 150 }, (_, index) => action(`qa-${index}`, `Action ${index}`, { payload: 'x'.repeat(4000) }))
    saveQuickActions(long, 'alice')
    const store = await loaded()
    const adopts = service.request.mock.calls.filter(([method, params]) => method === 'quickActions.change' && (params as { change: { op: string } }).change.op === 'adopt')
    expect(adopts.length).toBeGreaterThan(1)
    for (const [, params] of adopts) expect(new TextEncoder().encode(JSON.stringify(params)).length).toBeLessThan(512 * 1024)
    // The built-in action this list lacks goes once, with the first part.
    expect(adopts.map(([, params]) => (params as { change: { removed?: string[] } }).change.removed)).toEqual([['built-in-commit-push'], ...Array(adopts.length - 1).fill(undefined)])
    expect(store.actions.map((entry) => entry.id)).toEqual(long.map((entry) => entry.id))
    expect(stored('alice')).toEqual([])
  })

  it('sends its whole list again after a move stopped partway, even once another window merged its own, adding nothing twice', async () => {
    const service = fakeService()
    // The first entry has no id in storage: it gets one, kept for every try.
    const long = [{ ...action('', 'No id'), id: '' }, ...Array.from({ length: 100 }, (_, index) => action(`qa-${index}`, `Action ${index}`, { payload: 'x'.repeat(4000) }))]
    saveQuickActions([action('built-in-commit-push', 'Commit and push', { kind: 'send-current', isBuiltIn: true }), ...long], 'alice')
    const request = service.request.getMockImplementation()!
    let adopts = 0
    service.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'quickActions.change' && (params.change as { op: string }).op === 'adopt' && ++adopts === 2)
        throw Object.assign(new Error('The connection to the service closed'), { code: 'connection_closed' })
      return request(method, params)
    })
    await loaded()
    // Stopped after the first part: the copy stays, and the move is not done.
    expect(quickActionsMoved('alice')).toBe(false)
    expect(stored('alice')).toHaveLength(long.length + 1)
    // Another window merges its own list meanwhile.
    service.changeElsewhere('alice', { op: 'adopt', actions: [action('qa-other', 'From the other window')] })
    const store = await loaded()
    expect(quickActionsMoved('alice')).toBe(true)
    expect(stored('alice')).toEqual([])
    const labelsThere = service.storeOf('alice').snapshot().actions.map((entry) => entry.label)
    expect(labelsThere.filter((label) => label === 'No id')).toHaveLength(1)
    expect(labelsThere).toContain('From the other window')
    expect(labelsThere).toHaveLength(long.length + 2)
    expect(store.actions).toHaveLength(long.length + 2)
  })

  it('never moves one profile’s list into another the window’s connection moved to first, nor lets go of it', async () => {
    const service = fakeService()
    saveQuickActions([action('qa-alice', 'Alice’s own')], 'alice')
    // The service has bound this window to bob; the window has not switched yet.
    service.bindTo('bob')
    await expect(useQuickActionsStore.getState().refresh()).rejects.toMatchObject({ code: 'profile_mismatch' })
    expect(service.storeOf('bob').snapshot().actions.map((entry) => entry.id)).toEqual(['built-in-commit-push'])
    expect(labels()).toEqual([])
    expect(stored('alice')?.map((entry) => entry.id)).toEqual(['qa-alice'])
    expect(quickActionsMoved('alice')).toBe(false)
    // Back on alice, the move goes to alice.
    service.bindTo(undefined)
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Alice’s own'])
    expect(quickActionsMoved('alice')).toBe(true)
  })

  // Too large for a request, or a newer Mousse's list in the service (read but never changed).
  it.each(['platform_params_too_large', 'read_only'])('still reads the service’s list when the move is refused (%s), keeping the window’s copy', async (code) => {
    const service = fakeService()
    saveQuickActions([action('qa-lint', 'Lint')], 'alice')
    const request = service.request.getMockImplementation()!
    service.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'quickActions.change' && (params.change as { op: string }).op === 'adopt')
        throw Object.assign(new Error('The service refused the list'), { code })
      return request(method, params)
    })
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    // A list the service can never take is not sent again, and stays here.
    expect(quickActionsMoved('alice')).toBe(true)
    expect(stored('alice')?.map((entry) => entry.id)).toEqual(['qa-lint'])
  })

  it('takes a stored list of only broken entries for the built-in actions, as this window did, removing nothing', async () => {
    const service = fakeService()
    storage.set(profilePreferenceKey('alice', 'quickActions.v1'), JSON.stringify([{ label: '', kind: 'bash', payload: 'x' }]))
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    expect(service.request.mock.calls.map(([method]) => method)).not.toContain('quickActions.change')
  })

  it('moves a list kept under the key from before profiles, before the profile menu copies it', async () => {
    const service = fakeService()
    // Only the key from before profiles: the person removed the built-in action and added their own.
    storage.set('mousse.quickActions.v1', JSON.stringify([action('qa-lint', 'Lint')]))
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Lint'])
    expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.id)).toEqual(['qa-lint'])
    expect(quickActionsMoved('alice')).toBe(true)
    expect(stored('alice')).toEqual([])
    // The profile menu's copy later finds the profile's key there, and copies nothing over it.
    migrateLegacyProfilePreferences({ id: 'alice', isDefault: true })
    expect(stored('alice')).toEqual([])
  })

  it('marks nothing moved while it cannot tell whether that list is this profile’s, and leaves it to the default profile', async () => {
    const service = fakeService()
    storage.set('mousse.quickActions.v1', JSON.stringify([action('qa-lint', 'Lint')]))
    service.listProfiles.mockRejectedValueOnce(new Error('The service is restarting'))
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    expect(quickActionsMoved('alice')).toBe(false)
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Lint'])
    // Another profile is not the default: that list is not its, so it has nothing to move.
    setProfile('bob')
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    expect(quickActionsMoved('bob')).toBe(true)
    expect(service.storeOf('bob').snapshot().version).toBe(0)
  })

  it('keeps its copy when storage refuses the mark, so a later read never takes the emptied list for removals', async () => {
    const service = fakeService()
    saveQuickActions([action('built-in-commit-push', 'Commit and push', { kind: 'send-current', isBuiltIn: true, payload: 'Commit and push your changes feature wise' }), action('qa-lint', 'Lint')], 'alice')
    refused.add(profilePreferenceKey('alice', 'quickActions.movedToService'))
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Lint'])
    expect(quickActionsMoved('alice')).toBe(false)
    expect(stored('alice')?.map((entry) => entry.id)).toEqual(['built-in-commit-push', 'qa-lint'])
    // Read again: the list goes again, adding nothing, and the built-in action stays.
    const version = service.storeOf('alice').snapshot().version
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Lint'])
    expect(service.storeOf('alice').snapshot().version).toBe(version)
  })

  it('gives an entry stored without an id the same id on every try, even when storage refuses to save it', async () => {
    const service = fakeService()
    const long = [{ ...action('', 'No id'), id: '' }, ...Array.from({ length: 100 }, (_, index) => action(`qa-${index}`, `Action ${index}`, { payload: 'x'.repeat(4000) }))]
    saveQuickActions(long, 'alice')
    refused.add(profilePreferenceKey('alice', 'quickActions.v1'))
    const request = service.request.getMockImplementation()!
    let adopts = 0
    service.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'quickActions.change' && (params.change as { op: string }).op === 'adopt' && ++adopts === 2)
        throw Object.assign(new Error('The connection to the service closed'), { code: 'connection_closed' })
      return request(method, params)
    })
    await loaded()
    expect(quickActionsMoved('alice')).toBe(false)
    await loaded()
    expect(quickActionsMoved('alice')).toBe(true)
    expect(service.storeOf('alice').snapshot().actions.filter((entry) => entry.label === 'No id')).toHaveLength(1)
  })

  it('hands nothing over when the window kept no list, and shows the service’s', async () => {
    const service = fakeService()
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    expect(service.request.mock.calls.map(([method]) => method)).not.toContain('quickActions.change')
    expect(quickActionsMoved('alice')).toBe(true)
  })

  it('still moves an older entry made for a project to that project, then forgets it', async () => {
    const service = fakeService()
    const project = { id: 'p1', path: '/project', name: 'Project', createdAt: '', order: 0 }
    const kept: QuickAction[] = []
    service.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'projects.setSettings') {
        const { action: moved } = params.quickAction as { action: QuickAction }
        kept.push(moved)
        return { version: kept.length, actions: [...kept] }
      }
      if (method === 'projects.quickActions') return { version: kept.length, actions: [...kept] }
      const store = service.storeOf('alice')
      if (method === 'quickActions.get') return store.snapshot()
      const { snapshot, changed } = store.change((params as { change: QuickActionChange }).change)
      return { ...snapshot, changed }
    })
    saveQuickActions([action('qa-lint', 'Lint'), action('qa-old', 'Old project entry', { projectId: 'p1' })], 'alice')
    useAppStore.setState({ projects: [project] })
    await loaded()
    useQuickActionsStore.getState().syncProjects()
    await vi.waitFor(() => expect(useQuickActionsStore.getState().legacy).toEqual([]))
    expect(service.request).toHaveBeenCalledWith('projects.setSettings', { projectId: 'p1', quickAction: { op: 'import', action: expect.objectContaining({ id: 'qa-old' }) } })
    expect(stored('alice')).toEqual([])
    expect(useQuickActionsStore.getState().actions.map((entry) => entry.id)).toEqual(['qa-lint'])
  })

  it('tries again later when the service could not take the list, keeping it meanwhile', async () => {
    const service = fakeService()
    saveQuickActions([action('qa-lint', 'Lint')], 'alice')
    service.request.mockRejectedValueOnce(new Error('The service is restarting.'))
    // The service's list is read all the same.
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Commit and push'])
    expect(quickActionsMoved('alice')).toBe(false)
    expect(stored('alice')?.map((entry) => entry.id)).toEqual(['qa-lint'])
    expect((await loaded()).actions.map((entry) => entry.label)).toEqual(['Lint'])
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
    await loaded()
    const release = service.holdNextRead()
    const first = useQuickActionsStore.getState().refresh()
    await vi.waitFor(() => expect(service.request.mock.calls.filter(([method]) => method === 'quickActions.get')).toHaveLength(2))
    // Another window adds an action while that read is on its way; the service says so.
    service.changeElsewhere('alice', { op: 'save', action: action('qa-new', 'Added meanwhile') })
    const second = useQuickActionsStore.getState().refresh()
    await second
    expect(labels()).toEqual(['Commit and push', 'Added meanwhile'])
    // The older read answers last, and is dropped.
    release()
    await first
    expect(labels()).toEqual(['Commit and push', 'Added meanwhile'])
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

  it('feeds onCreated events from the bridge into the service, for the active profile', async () => {
    const service = fakeService()
    const stop = startQuickActionsSync()
    try {
      expect(startQuickActionsSync()).toBe(stop)
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push']))
      service.created({ id: 'agent-2', label: 'Lint', kind: 'bash', payload: 'npm run lint' })
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push', 'Lint']))

      setProfile('bob')
      await vi.waitFor(() => expect(useQuickActionsStore.getState().profileId).toBe('bob'))
      await vi.waitFor(() => expect(labels()).toEqual(['Commit and push']))
      service.created({ id: 'agent-3', label: 'Bob lint', kind: 'bash', payload: 'npm run lint' })
      await vi.waitFor(() => expect(service.storeOf('bob').snapshot().actions.map((entry) => entry.id)).toContain('agent-3'))
      expect(service.storeOf('alice').snapshot().actions.map((entry) => entry.id)).not.toContain('agent-3')
    } finally {
      stop()
    }
  })
})

describe('quick actions sync start', () => {
  afterEach(() => {
    vi.resetModules()
  })

  it('subscribes to agent-created actions once when the store module loads, and again calls reuse it', async () => {
    vi.resetModules()
    const onCreated = vi.fn(() => vi.fn())
    vi.stubGlobal('window', { mousse: { quickActions: { onCreated } } })
    const fresh = await import('../src/renderer/stores/quickActionsStore')
    expect(onCreated).toHaveBeenCalledTimes(1)
    const stop = fresh.startQuickActionsSync()
    expect(fresh.startQuickActionsSync()).toBe(stop)
    expect(onCreated).toHaveBeenCalledTimes(1)
    stop()
  })

  it('has one start path: the store module, not the section', () => {
    const section = readFileSync(new URL('../src/renderer/components/sideCard/ActionsSection.tsx', import.meta.url), 'utf8')
    expect(section).not.toContain('startQuickActionsSync')
    const store = readFileSync(new URL('../src/renderer/stores/quickActionsStore.ts', import.meta.url), 'utf8')
    expect(store).toMatch(/window\.mousse\) startQuickActionsSync\(\)/)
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

  it('reports running, then done, then clears itself', async () => {
    const seen: Array<RunFeedback | null> = []
    const runs = createRunController({ execute: async () => undefined, onFeedback: (feedback) => seen.push(feedback) })
    await runs.run(action('a'), 'alice')
    expect(seen).toEqual([{ id: 'a', phase: 'running' }, { id: 'a', phase: 'done' }])
    vi.advanceTimersByTime(DONE_FEEDBACK_MS)
    expect(seen.at(-1)).toBeNull()
  })

  it('shows a failure message for longer than the done check', async () => {
    const seen: Array<RunFeedback | null> = []
    const runs = createRunController({
      execute: async () => { throw new Error('Profile changed while the quick action was running.') },
      onFeedback: (feedback) => seen.push(feedback)
    })
    await runs.run(action('a'), 'alice')
    expect(seen.at(-1)).toEqual({ id: 'a', phase: 'error', message: 'Profile changed while the quick action was running.' })
    vi.advanceTimersByTime(DONE_FEEDBACK_MS)
    expect(seen.at(-1)).not.toBeNull()
    vi.advanceTimersByTime(ERROR_FEEDBACK_MS)
    expect(seen.at(-1)).toBeNull()
  })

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

  it('ignores a failure that arrives after cancel', async () => {
    const slow = deferred()
    const seen: Array<RunFeedback | null> = []
    const runs = createRunController({ execute: () => slow.promise, onFeedback: (feedback) => seen.push(feedback) })
    const pending = runs.run(action('a'), 'alice')
    runs.cancel()
    slow.reject(new Error('late'))
    await pending
    expect(seen).toEqual([{ id: 'a', phase: 'running' }, null])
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

  it('clears the pending reset timer when cancelled', async () => {
    const seen: Array<RunFeedback | null> = []
    const runs = createRunController({ execute: async () => undefined, onFeedback: (feedback) => seen.push(feedback) })
    await runs.run(action('a'), 'alice')
    runs.cancel()
    const count = seen.length
    vi.advanceTimersByTime(ERROR_FEEDBACK_MS)
    expect(seen).toHaveLength(count)
    expect(seen.at(-1)).toBeNull()
  })
})

describe('quick action editor dialog', () => {
  const dialog = (action: QuickAction | null = null) =>
    renderToStaticMarkup(createElement(QuickActionDialog, {
      action,
      onSave: () => undefined,
      onDelete: action ? () => undefined : undefined,
      onClose: () => undefined
    }))

  it('is a titled modal dialog that can take focus itself', () => {
    const html = dialog()
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toMatch(/aria-labelledby="([^"]+)"[\s\S]*<h3 id="\1">Create action<\/h3>/)
    expect(html).toContain('tabindex="-1"')
    expect(dialog({
      id: 'x', label: 'X', kind: 'bash', payload: 'ls', createdAt: '2026-10-24T10:00:00Z', updatedAt: '2026-10-24T10:00:00Z'
    })).toContain('>Edit action</h3>')
  })

  it('uses the shared modal look, with the fields in the body and the buttons in the footer', () => {
    const html = dialog({
      id: 'x', label: 'X', kind: 'bash', payload: 'ls', createdAt: '2026-10-24T10:00:00Z', updatedAt: '2026-10-24T10:00:00Z'
    })
    expect(html).toContain('class="modal-overlay ui-modal-overlay"')
    expect(html).toContain('class="modal ui-modal-surface"')
    expect(html).toContain('modal-close')
    const body = html.slice(html.indexOf('class="modal-body"'), html.indexOf('class="modal-footer"'))
    const footer = html.slice(html.indexOf('class="modal-footer"'))
    expect(body).toContain('<input')
    expect(body).toContain('<textarea')
    expect(footer).toContain('Delete')
    expect(footer).toContain('Cancel')
    expect(footer).toContain('btn btn-primary')
  })

  it('starts from the kept draft when creating, so closing without saving loses nothing', () => {
    const html = renderToStaticMarkup(createElement(QuickActionDialog, {
      action: null,
      draft: { label: 'Half written', kind: 'bash', payload: 'git status' },
      onSave: () => undefined,
      onClose: () => undefined
    }))
    expect(html).toContain('value="Half written"')
    expect(html).toContain('git status')
  })
})

describe('actions section rendering', () => {
  it('lists each action with an edit control, then the add row', async () => {
    fakeService()
    await loaded()
    await useQuickActionsStore.getState().add(input('Run tests', 'npm test'), 'alice')
    seedRender('alice')
    const html = render()
    expect(html).toContain('Actions')
    expect(html).toContain('Commit and push')
    expect(html).toContain('Run tests')
    expect(html).toContain('aria-label="Edit Run tests"')
    expect(html).toContain('Add action')
    expect(html.indexOf('Add action')).toBeGreaterThan(html.indexOf('Run tests'))
    expect(html).not.toContain('modal-overlay')
  })

  it('shows only the add row when the list is empty', async () => {
    const service = fakeService()
    service.storeOf('alice').change({ op: 'remove', id: 'built-in-commit-push' })
    await loaded()
    seedRender('alice')
    const html = render()
    expect(html).toContain('Add action')
    expect(html).not.toContain('side-card-action-run')
  })

  it('renders no list while the store still holds another profile', async () => {
    fakeService()
    await loaded()
    seedRender('bob')
    const html = render()
    expect(html).not.toContain('Commit and push')
    expect(html).toContain('Add action')
  })
})
