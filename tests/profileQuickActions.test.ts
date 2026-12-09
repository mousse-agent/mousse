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
import { ProfileQuickActions, QUICK_ACTIONS_SCHEMA_VERSION } from '../src/mms/quickActions/ProfileQuickActions'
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
  it('starts with the built-in ones, and keeps nothing on disk until something changes', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    expect(store.snapshot()).toMatchObject({ version: 0, actions: [{ id: 'built-in-commit-push', label: 'Commit and push', isBuiltIn: true }] })
    expect(existsSync(path)).toBe(false)
  })

  it('takes a window’s own list into an empty service, once, with a schema version', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    // The window had changed the built-in action and added one; an entry made for a project stays with the window.
    const handed = [action('built-in-commit-push', 'Commit', { isBuiltIn: true }), action('qa-lint', 'Lint'), action('qa-old', 'Old', { projectId: 'p1' })]
    expect(store.change({ op: 'adopt', actions: handed })).toMatchObject({ changed: true, snapshot: { version: 1 } })
    expect(store.snapshot().actions.map((entry) => entry.label)).toEqual(['Commit', 'Lint'])
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toMatchObject({ schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: 1, adopted: true })
    // A window that had removed every action hands over an empty list: the built-in one does not come back.
    const emptied = new ProfileQuickActions(file())
    emptied.change({ op: 'adopt', actions: [] })
    expect(ids(emptied)).toEqual([])
  })

  it('never takes a window’s list over one already handed over, and keeps across a restart', () => {
    const path = file()
    const store = new ProfileQuickActions(path)
    store.change({ op: 'adopt', actions: [action('qa-first', 'First window')] })
    store.change({ op: 'save', action: action('qa-later', 'Added later') })
    // A second window, or one opened after a restart, still holding an older list.
    const again = new ProfileQuickActions(path)
    expect(again.change({ op: 'adopt', actions: [action('qa-stale', 'Older list')] })).toMatchObject({ changed: false })
    expect(ids(again)).toEqual(['qa-first', 'qa-later'])
    expect(again.snapshot().version).toBe(2)
  })

  it('keeps what an agent added before any window handed its list over', () => {
    const store = new ProfileQuickActions(file())
    store.change({ op: 'save', action: action('agent-1', 'From the agent') })
    expect(ids(store)).toEqual(['built-in-commit-push', 'agent-1'])
    // The window's list replaces the built-in action (its own copy, perhaps changed or removed); the agent's stays.
    store.change({ op: 'adopt', actions: [action('qa-mine', 'Mine')] })
    expect(ids(store)).toEqual(['qa-mine', 'agent-1'])
  })

  it('saves, edits and removes, refusing a broken action, one made for a project and more than the limit', () => {
    const store = new ProfileQuickActions(file())
    store.change({ op: 'save', action: action('qa-1', 'One') })
    expect(store.change({ op: 'edit', action: action('qa-1', 'One, edited') }).snapshot.actions.at(-1)).toMatchObject({ id: 'qa-1', label: 'One, edited' })
    expect(() => store.change({ op: 'edit', action: action('qa-gone', 'Gone') })).toThrow('This action was removed.')
    expect(() => store.change({ op: 'save', action: { ...action('qa-2', 'Two'), payload: ' ' } })).toThrow()
    expect(() => store.change({ op: 'save', action: action('qa-3', 'Three', { projectId: 'p1' }) })).toThrow()
    // Saving an action as it is changes nothing.
    expect(store.change({ op: 'save', action: store.snapshot().actions.at(-1)! })).toMatchObject({ changed: false })
    expect(store.change({ op: 'remove', id: 'qa-1' })).toMatchObject({ changed: true })
    expect(store.change({ op: 'remove', id: 'qa-1' })).toMatchObject({ changed: false })
    const full = new ProfileQuickActions(file())
    full.change({ op: 'adopt', actions: Array.from({ length: QUICK_ACTIONS_MAX }, (_, index) => action(`qa-${index}`, `Action ${index}`)) })
    expect(() => full.change({ op: 'save', action: action('qa-more', 'One more') })).toThrow(`You already have ${QUICK_ACTIONS_MAX} quick actions`)
  })

  it('reads a list a newer Mousse saved without changing it, and sets aside one it cannot read', () => {
    const newer = file()
    writeFileSync(newer, JSON.stringify({ schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION + 1, version: 7, adopted: true, actions: [action('qa-new', 'Newer')] }))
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
    } as unknown as HandlerContext, method, params)
    return { projects, call, events }
  }

  it('lets windows read and change them, and tells every window of a change', async () => {
    const { call, events } = setup()
    expect(await call('quickActions.get', {})).toMatchObject({ version: 0, actions: [{ id: 'built-in-commit-push' }] })
    expect(await call('quickActions.change', { change: { op: 'save', action: action('qa-1', 'One') } })).toMatchObject({ version: 1 })
    expect(events).toEqual([{ type: QUICK_ACTIONS_UPDATED_EVENT, data: { version: 1 } }])
    // A change that changes nothing tells no one.
    await call('quickActions.change', { change: { op: 'remove', id: 'qa-missing' } })
    expect(events).toHaveLength(1)
  })

  it('takes the first of two windows’ lists, and the second window reads that one', async () => {
    const { call } = setup()
    const first = call('quickActions.change', { change: { op: 'adopt', actions: [action('qa-a', 'From window A')] } }, 'gui', 'window-a')
    const second = call('quickActions.change', { change: { op: 'adopt', actions: [action('qa-b', 'From window B')] } }, 'gui', 'window-b')
    const [a, b] = await Promise.all([first, second]) as Array<{ actions: QuickAction[] }>
    expect(a.actions.map((entry) => entry.id)).toEqual(['qa-a'])
    expect(b.actions.map((entry) => entry.id)).toEqual(['qa-a'])
  })

  it('is refused to anything but a window on this computer, and to a malformed change', async () => {
    const { call, projects } = setup()
    for (const clientType of ['cli', 'bridge'])
      await expect(call('quickActions.change', { change: { op: 'save', action: action('qa-x', 'X') } }, clientType)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call('quickActions.get', {}, 'bridge')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call('quickActions.change', { change: { op: 'rename' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('quickActions.change', { change: { op: 'remove' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('quickActions.change', { change: { op: 'remove', id: 'x' }, extra: 1 })).rejects.toMatchObject({ code: 'unknown_field' })
    expect(projects.quickActions.snapshot().version).toBe(0)
  })
})
