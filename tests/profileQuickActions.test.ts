/**
 * A profile's quick actions for every project, kept by this computer's service (`ProfileQuickActions`), and the window
 * methods that read and change them (`quickActions.get`, `quickActions.change`).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import { ProfileQuickActions, QUICK_ACTIONS_SCHEMA_VERSION } from '../src/mms/quickActions/ProfileQuickActions'
import { registerQuickActionMethods } from '../src/mms/quickActions/registerMethods'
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
