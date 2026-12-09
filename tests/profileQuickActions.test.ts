/**
 * A profile's quick actions for every project, kept by this computer's service (`ProfileQuickActions`), and the window
 * methods that read and change them (`quickActions.get`, `quickActions.change`).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import { ProfileQuickActions, QUICK_ACTIONS_SCHEMA_VERSION, REMOVED_KEPT } from '../src/mms/quickActions/ProfileQuickActions'
import { QUICK_ACTIONS_UPDATED_EVENT, registerQuickActionMethods } from '../src/mms/quickActions/registerMethods'
import { QUICK_ACTIONS_MAX, type QuickAction } from '../src/shared/quickActions'

const folder = mkdtempSync(join(tmpdir(), 'profile-quick-actions-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))
let made = 0
const file = () => join(folder, `quick-actions-${made++}.json`)

const at = '2026-12-01T00:00:00.000Z'
const action = (id: string, label: string, extra: Partial<QuickAction> = {}): QuickAction =>
  ({ id, label, kind: 'send-current', payload: `${label} now`, createdAt: at, updatedAt: at, ...extra })
const ids = (store: ProfileQuickActions) => store.snapshot().actions.map((entry) => entry.id)

describe('a profile’s quick actions for every project', () => {
  const onDisk = (path: string) => JSON.parse(readFileSync(path, 'utf-8')) as { schemaVersion: number; version: number; removed: string[]; actions: QuickAction[] }
  const labels = (store: ProfileQuickActions) => store.snapshot().actions.map((entry) => entry.label)

  it('starts with the built-in ones, and keeps nothing on disk until something changes', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    expect(store.snapshot()).toMatchObject({ version: 0, actions: [{ id: 'built-in-commit-push', label: 'Commit and push', isBuiltIn: true }] })
    expect(existsSync(path)).toBe(false)
  })

  it('never stores a built-in action: one only changed or removed is kept, and only as that', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    store.change({ op: 'save', action: action('agent-1', 'From the agent') })
    expect(onDisk(path)).toMatchObject({ schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: 1, removed: [], actions: [{ id: 'agent-1' }] })
    expect(labels(store)).toEqual(['Commit and push', 'From the agent'])
    store.change({ op: 'edit', action: action('built-in-commit-push', 'Commit') })
    expect(onDisk(path).actions.map((entry) => entry.id)).toEqual(['agent-1', 'built-in-commit-push'])
    expect(store.snapshot().actions[0]).toMatchObject({ id: 'built-in-commit-push', label: 'Commit', isBuiltIn: true })
    store.change({ op: 'remove', id: 'built-in-commit-push' })
    expect(onDisk(path)).toMatchObject({ removed: ['built-in-commit-push'], actions: [{ id: 'agent-1' }] })
    expect(ids(new ProfileQuickActions(path))).toEqual(['agent-1'])
  })

  it('changes nothing when an action is saved as it was, its times aside, so a built-in one stays built in', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    const builtIn = store.snapshot().actions[0]!
    expect(store.change({ op: 'edit', action: { ...builtIn, updatedAt: '2026-12-10T00:00:00Z' } })).toMatchObject({ changed: false })
    expect(existsSync(path)).toBe(false)
    // A window's old list that removed it, merged later, still removes it.
    store.change({ op: 'adopt', actions: [], removed: ['built-in-commit-push'] })
    expect(ids(store)).toEqual([])
  })

  it('keeps a window’s change to a built-in action when an agent’s action came first', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    store.change({ op: 'save', action: action('agent-1', 'From the agent') })
    // The window had changed the built-in action and added one; an entry made for a project stays with the window.
    const handed = [action('built-in-commit-push', 'Commit', { isBuiltIn: true }), action('qa-lint', 'Lint'), action('qa-old', 'Old', { projectId: 'p1' })]
    expect(store.change({ op: 'adopt', actions: handed })).toMatchObject({ changed: true })
    expect(labels(store)).toEqual(['Commit', 'From the agent', 'Lint'])
    // Another window still holding the built-in action as it came changes nothing.
    expect(store.change({ op: 'adopt', actions: [action('built-in-commit-push', 'Commit and push', { isBuiltIn: true, payload: 'Commit and push your changes feature wise' })] })).toMatchObject({ changed: false })
    expect(labels(new ProfileQuickActions(path))).toEqual(['Commit', 'From the agent', 'Lint'])
  })

  it('keeps a window’s removal of a built-in action when an agent’s action came first', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    store.change({ op: 'save', action: action('agent-1', 'From the agent') })
    store.change({ op: 'adopt', actions: [action('qa-lint', 'Lint')], removed: ['built-in-commit-push'] })
    expect(labels(store)).toEqual(['From the agent', 'Lint'])
    // A window still holding it, as it came, does not bring it back, also after a restart.
    const again = new ProfileQuickActions(path)
    again.change({ op: 'adopt', actions: [action('built-in-commit-push', 'Commit and push', { isBuiltIn: true, payload: 'Commit and push your changes feature wise' })] })
    expect(labels(again)).toEqual(['From the agent', 'Lint'])
    // A window lists only the built-in actions it lacks: any other id there is not taken as removed.
    expect(store.change({ op: 'adopt', actions: [], removed: ['agent-1'] })).toMatchObject({ changed: false })
  })

  it('never changes an action kept or removed here when it merges a window’s list, the built-in ones among them', () => {
    const changedHere = new ProfileQuickActions(file())
    changedHere.change({ op: 'edit', action: action('built-in-commit-push', 'Changed here') })
    changedHere.change({ op: 'save', action: action('qa-mine', 'Edited here') })
    changedHere.change({ op: 'adopt', actions: [action('qa-mine', 'Older copy'), action('qa-new', 'New from the window')], removed: ['built-in-commit-push'] })
    expect(labels(changedHere)).toEqual(['Changed here', 'Edited here', 'New from the window'])

    const removedHere = new ProfileQuickActions(file())
    removedHere.change({ op: 'remove', id: 'built-in-commit-push' })
    removedHere.change({ op: 'save', action: action('qa-gone', 'Gone') })
    removedHere.change({ op: 'remove', id: 'qa-gone' })
    removedHere.change({ op: 'adopt', actions: [action('built-in-commit-push', 'Commit', { isBuiltIn: true }), action('qa-gone', 'Older copy')] })
    expect(ids(removedHere)).toEqual([])
  })

  it('merges each window’s own list by id, one sent again after it stopped partway too, adding nothing twice', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    // Window A sends the first of its two parts and stops.
    const partsOfA = [[action('qa-a1', 'A one')], [action('qa-a2', 'A two'), action('qa-both', 'A’s copy')]]
    store.change({ op: 'adopt', actions: partsOfA[0]! })
    store.change({ op: 'remove', id: 'qa-a1' })
    // Window B, with a list of its own, merges all of it first: that does not stop A.
    store.change({ op: 'adopt', actions: [action('qa-b1', 'B one'), action('qa-both', 'B’s copy')] })
    // A sends its whole list again: what was removed stays removed, and B's copy stays.
    for (const part of partsOfA) store.change({ op: 'adopt', actions: part })
    expect(labels(store)).toEqual(['Commit and push', 'B one', 'B’s copy', 'A two'])
    const version = store.snapshot().version
    for (const part of partsOfA) expect(store.change({ op: 'adopt', actions: part })).toMatchObject({ changed: false })
    expect(new ProfileQuickActions(path).snapshot().version).toBe(version)
  })

  it('keeps every action a window hands over, beyond the limit too, which holds for adding one', () => {
    const store = new ProfileQuickActions(file())
    store.change({ op: 'save', action: action('agent-1', 'From the agent') })
    const many = Array.from({ length: QUICK_ACTIONS_MAX }, (_, index) => action(`qa-${index}`, `Action ${index}`))
    expect(store.change({ op: 'adopt', actions: many })).toMatchObject({ changed: true })
    expect(store.snapshot().actions).toHaveLength(2 + QUICK_ACTIONS_MAX)
    expect(() => store.change({ op: 'save', action: action('qa-more', 'One more') })).toThrow(`You already have ${QUICK_ACTIONS_MAX} quick actions`)
  })

  it('keeps every removed id, far past a thousand, so no window’s list brings one back', () => {
    const path = file()
    const gone = Array.from({ length: 1500 }, (_, index) => `gone-${index}`)
    writeFileSync(path, JSON.stringify({ schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: 3, removed: gone, actions: [action('qa-1', 'One')] }))
    const store = new ProfileQuickActions(path)
    store.change({ op: 'remove', id: 'qa-1' })
    expect(onDisk(path).removed).toEqual([...gone, 'qa-1'])
    const again = new ProfileQuickActions(path)
    again.change({ op: 'adopt', actions: [action('gone-0', 'Removed first'), action('gone-1499', 'Removed last'), action('qa-1', 'One')] })
    expect(ids(again)).toEqual(['built-in-commit-push'])
  })

  it('keeps up to REMOVED_KEPT removed ids, far more than anyone removes', () => {
    expect(REMOVED_KEPT).toBeGreaterThanOrEqual(100_000)
    const path = file()
    const gone = Array.from({ length: REMOVED_KEPT }, (_, index) => `gone-${index}`)
    writeFileSync(path, JSON.stringify({ schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: 1, removed: gone, actions: [] }))
    const store = new ProfileQuickActions(path)
    store.change({ op: 'adopt', actions: [action('gone-0', 'Removed first'), action('qa-new', 'New')] })
    expect(ids(store)).toEqual(['built-in-commit-push', 'qa-new'])
    expect(onDisk(path).removed).toHaveLength(REMOVED_KEPT)
  })

  it('saves, edits and removes, refusing a broken action, one made for a project and more than the limit', () => {
    const store = new ProfileQuickActions(file())
    store.change({ op: 'save', action: action('qa-1', 'One') })
    expect(store.change({ op: 'edit', action: action('qa-1', 'One, edited') }).snapshot.actions.at(-1)).toMatchObject({ id: 'qa-1', label: 'One, edited' })
    expect(() => store.change({ op: 'edit', action: action('qa-gone', 'Gone') })).toThrow('This action was removed.')
    expect(() => store.change({ op: 'save', action: { ...action('qa-2', 'Two'), payload: ' ' } })).toThrow()
    expect(() => store.change({ op: 'save', action: action('qa-3', 'Three', { projectId: 'p1' }) })).toThrow()
    // Saving an action as it is changes nothing, a built-in one too.
    expect(store.change({ op: 'save', action: store.snapshot().actions.at(-1)! })).toMatchObject({ changed: false })
    expect(store.change({ op: 'save', action: store.snapshot().actions[0]! })).toMatchObject({ changed: false })
    expect(store.change({ op: 'remove', id: 'qa-1' })).toMatchObject({ changed: true })
    expect(store.change({ op: 'remove', id: 'qa-1' })).toMatchObject({ changed: false })
    const full = new ProfileQuickActions(file())
    full.change({ op: 'adopt', actions: Array.from({ length: QUICK_ACTIONS_MAX - 1 }, (_, index) => action(`qa-${index}`, `Action ${index}`)) })
    expect(() => full.change({ op: 'save', action: action('qa-more', 'One more') })).toThrow(`You already have ${QUICK_ACTIONS_MAX} quick actions`)
  })

  it('reads a list a newer Mousse saved without changing it, and sets aside one it cannot read', () => {
    const newer = file()
    writeFileSync(newer, JSON.stringify({ schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION + 1, version: 7, removed: ['built-in-commit-push'], actions: [action('qa-new', 'Newer')] }))
    const store = new ProfileQuickActions(newer)
    expect(store.snapshot()).toMatchObject({ version: 7, actions: [{ id: 'qa-new' }] })
    expect(() => store.change({ op: 'save', action: action('qa-x', 'X') })).toThrow('newer Mousse')
    expect(JSON.parse(readFileSync(newer, 'utf-8')).version).toBe(7)

    const broken = file()
    writeFileSync(broken, '{ not json')
    expect(ids(new ProfileQuickActions(broken))).toEqual(['built-in-commit-push'])
  })
})

describe('quickActions.get and quickActions.change', () => {
  const setup = () => {
    const projects = new ProjectManager(mkdtempSync(join(folder, 'home-')))
    const domains = new DomainHandlerRegistry()
    registerQuickActionMethods(domains, async () => projects)
    const events: Array<{ type: string; data: unknown }> = []
    const call = (method: string, params: Record<string, unknown>, clientType = 'gui', connection = 'window-1') => domains.dispatch({
      connection: { id: connection, binding: { profileId: 'prf_1', epoch: 1 }, capabilities: new Set(), clientType },
      emitEvent: (type: string, data: unknown) => { events.push({ type, data }) }
    } as unknown as HandlerContext, method, { profileId: 'prf_1', ...params })
    return { projects, call, events }
  }

  it('lets windows read and change them, and tells every window of a change', async () => {
    const { call, events } = setup()
    expect(await call('quickActions.get', {})).toMatchObject({ version: 0, actions: [{ id: 'built-in-commit-push' }] })
    expect(await call('quickActions.change', { change: { op: 'save', action: action('qa-1', 'One') } })).toEqual({ version: 1, actions: [expect.objectContaining({ id: 'built-in-commit-push' }), action('qa-1', 'One')] })
    expect(events).toEqual([{ type: QUICK_ACTIONS_UPDATED_EVENT, data: { version: 1 } }])
    // A change that changes nothing tells no one.
    await call('quickActions.change', { change: { op: 'remove', id: 'qa-missing' } })
    expect(events).toHaveLength(1)
  })

  it('merges each of two windows’ lists, and answers each once its list is in', async () => {
    const { call, events } = setup()
    const first = call('quickActions.change', { change: { op: 'adopt', actions: [action('qa-a', 'From window A')] } }, 'gui', 'window-a')
    const second = call('quickActions.change', { change: { op: 'adopt', actions: [action('qa-b', 'From window B')], removed: ['built-in-commit-push'] } }, 'gui', 'window-b')
    const [a, b] = await Promise.all([first, second]) as Array<{ actions: QuickAction[] }>
    expect(a.actions.map((entry) => entry.id)).toContain('qa-a')
    expect(b.actions.map((entry) => entry.id)).toEqual(['qa-a', 'qa-b'])
    expect(events).toHaveLength(2)
  })

  it('refuses a request for another profile than the window’s connection is on, or naming none', async () => {
    const { call, projects } = setup()
    // The window still means its old profile while its connection has moved to prf_1.
    await expect(call('quickActions.change', { profileId: 'prf_0', change: { op: 'adopt', actions: [action('qa-old', 'Old profile')] } })).rejects.toMatchObject({ code: 'profile_mismatch' })
    await expect(call('quickActions.get', { profileId: 'prf_0' })).rejects.toMatchObject({ code: 'profile_mismatch' })
    await expect(call('quickActions.change', { profileId: undefined, change: { op: 'remove', id: 'built-in-commit-push' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('quickActions.get', { profileId: undefined })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(projects.quickActions.snapshot()).toMatchObject({ version: 0, actions: [{ id: 'built-in-commit-push' }] })
  })

  it('is refused to anything but a window on this computer, and to a malformed change', async () => {
    const { call, projects } = setup()
    for (const clientType of ['cli', 'bridge'])
      await expect(call('quickActions.change', { change: { op: 'save', action: action('qa-x', 'X') } }, clientType)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call('quickActions.get', {}, 'bridge')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call('quickActions.change', { change: { op: 'rename' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('quickActions.change', { change: { op: 'remove' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('quickActions.change', { change: { op: 'remove', id: 'x' }, extra: 1 })).rejects.toMatchObject({ code: 'unknown_field' })
    await expect(call('quickActions.change', { change: { op: 'adopt', actions: [], removed: 'built-in-commit-push' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('quickActions.change', { change: { op: 'adopt', actions: [], last: false } })).rejects.toMatchObject({ code: 'unknown_field' })
    expect(projects.quickActions.snapshot().version).toBe(0)
  })
})
