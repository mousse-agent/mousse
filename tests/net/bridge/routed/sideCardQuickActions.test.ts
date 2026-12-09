/**
 * The quick actions a thread's side card shows, read by another device (`quickActions.list`): a window's own actions
 * (those for every project, the built-in ones among them), which a window here hands this computer
 * (`quickActions.setWindowCopy`), merged with the project group's as the side card merges them.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../../src/mms/protocol/handlers'
import { ProjectManager } from '../../../../src/mms/data/ProjectManager'
import { registerQuickActionMethods } from '../../../../src/mms/quickActions/registerMethods'
import { WINDOW_COPY_PARTS_MAX, WINDOW_QUICK_ACTIONS_MAX, windowCopyParts, type QuickAction } from '../../../../src/shared/quickActions'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

afterEach(cleanup)

let folder: string
beforeAll(() => { folder = realpathSync(mkdtempSync(join(tmpdir(), 'side-card-actions-'))) })
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const at = '2026-12-01T00:00:00.000Z'
const action = (id: string, label: string, extra: Partial<QuickAction> = {}): QuickAction =>
  ({ id, label, kind: 'send-current', payload: `${label} now`, createdAt: at, updatedAt: at, ...extra })
const labels = (result: Record<string, any>) => (result.actions as QuickAction[]).map((entry) => entry.label)
let made = 0
const projectFolder = () => {
  const path = join(folder, `project-${made++}`)
  mkdirSync(path)
  return path
}

describe('quickActions.list', () => {
  it('answers a device with the actions the thread’s side card shows: the window’s own, then its project’s', async () => {
    const t = await routedOwner()
    const projects = t.f.mms.projects
    const project = projects.openProject(projectFolder())
    const other = projects.openProject(projectFolder())
    projects.changeQuickAction(project.id, { op: 'save', action: action('qa-tests', 'Run tests') })
    projects.changeQuickAction(other.id, { op: 'save', action: action('qa-other', 'Other project') })

    // No window has sent its own actions yet: only the project's, and the device is told.
    const thread = t.thread('In the project', project.id, project.path)
    const before = await t.ok('quickActions.list', { threadId: thread.id })
    expect(labels(before)).toEqual(['Run tests'])
    expect(before.windowCopy).toBe(false)

    projects.setWindowQuickActions([
      action('built-in-commit-push', 'Commit and push', { isBuiltIn: true }),
      action('qa-lint', 'Lint', { kind: 'bash', payload: 'npm run lint' }),
      // Made for the project in the window and not moved there yet; the project's copy replaces it once it is.
      action('qa-moving', 'Moving', { projectId: project.id }),
      action('qa-tests', 'Run tests (window copy)', { projectId: project.id }),
      action('qa-elsewhere', 'Elsewhere', { projectId: other.id })
    ])
    const after = await t.ok('quickActions.list', { threadId: thread.id })
    expect(after.windowCopy).toBe(true)
    expect(labels(after)).toEqual(['Commit and push', 'Lint', 'Moving', 'Run tests'])
    expect(after.actions[0]).toMatchObject({ id: 'built-in-commit-push', isBuiltIn: true, kind: 'send-current', payload: 'Commit and push now' })
    expect(after.actions[3]).toMatchObject({ id: 'qa-tests', projectId: project.id })

    // A thread with no project shows the actions for every project only.
    const loose = t.thread('No project')
    expect(labels(await t.ok('quickActions.list', { threadId: loose.id }))).toEqual(['Commit and push', 'Lint'])

    // A thread that is not here, or no thread, is refused; so is a key the row does not take.
    expect(await t.call('quickActions.list', { threadId: 'missing' })).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    await expect(t.call('quickActions.list', {})).rejects.toMatchObject({ code: 'bad_request' })
    await expect(t.call('quickActions.list', { threadId: thread.id, projectId: project.id })).rejects.toMatchObject({ code: 'bad_request' })
  }, 60_000)

  it('keeps the window’s actions for every project for a thread whose project was removed', () => {
    const projects = new ProjectManager(mkdtempSync(join(folder, 'home-')))
    const project = projects.openProject(projectFolder())
    projects.changeQuickAction(project.id, { op: 'save', action: action('qa-tests', 'Run tests') })
    projects.setWindowQuickActions([
      action('built-in-commit-push', 'Commit and push', { isBuiltIn: true }),
      action('qa-moving', 'Moving', { projectId: project.id })
    ])
    projects.removeProject(project.id)
    // As the thread's side card: the window's actions for every project, and its own still made for that project.
    expect(projects.sideCardQuickActions(project.id).actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Moving'])
  })

  it('keeps the window’s copy across a restart of the computer’s service', () => {
    const home = mkdtempSync(join(folder, 'home-'))
    new ProjectManager(home).setWindowQuickActions([action('built-in-commit-push', 'Commit and push', { isBuiltIn: true })])
    const again = new ProjectManager(home).sideCardQuickActions()
    expect(again).toEqual({ windowCopy: true, actions: [action('built-in-commit-push', 'Commit and push', { isBuiltIn: true })] })
  })
})

describe('quickActions.setWindowCopy', () => {
  const setup = () => {
    const projects = new ProjectManager(mkdtempSync(join(folder, 'home-')))
    const domains = new DomainHandlerRegistry()
    registerQuickActionMethods(domains, async () => projects)
    const call = (clientType: string, params: Record<string, unknown>, bridgeCaller?: unknown, connection = 'conn-1') => domains.dispatch({
      connection: { id: connection, binding: { profileId: 'prf_1', epoch: 1 }, capabilities: new Set(), clientType, ...(bridgeCaller ? { bridgeCaller } : {}) }
    } as unknown as HandlerContext, 'quickActions.setWindowCopy', params)
    const kept = () => projects.sideCardQuickActions().actions.map((entry) => entry.id)
    return { projects, domains, call, kept }
  }

  it('takes a window’s list, leaving out actions that break a rule', async () => {
    const { call, kept } = setup()
    expect(await call('gui', { copy: 1, part: 0, parts: 1, actions: [action('built-in-commit-push', 'Commit and push', { isBuiltIn: true }), { ...action('bad id!', 'Bad') }, { ...action('qa-empty', 'Empty'), payload: ' ' }] })).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['built-in-commit-push'])
    for (const params of [
      { copy: 2, part: 0, parts: 1, actions: 'all' },
      { copy: 2, part: 1, parts: 1, actions: [] },
      { copy: 2, part: 0, parts: 65, actions: [] },
      { copy: 0, part: 0, parts: 1, actions: [] },
      { copy: 2, part: 0, parts: 1, actions: Array.from({ length: 501 }, (_, index) => action(`qa-${index}`, 'Many')) }
    ]) await expect(call('gui', params), JSON.stringify(params).slice(0, 60)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { copy: 2, part: 0, parts: 1, actions: [], extra: true })).rejects.toMatchObject({ code: 'unknown_field' })
    expect(kept()).toEqual(['built-in-commit-push'])
  })

  it('keeps a copy sent in parts once its last part arrives, and never mixes in an older copy’s parts', async () => {
    const { domains, call, kept } = setup()
    const part = (copy: number, index: number, parts: number, ids: string[]) =>
      call('gui', { copy, part: index, parts, actions: ids.map((id) => action(id, id)) })
    expect(await part(1, 1, 2, ['b'])).toEqual({ ok: true, saved: false })
    expect(kept()).toEqual([])
    expect(await part(1, 0, 2, ['a'])).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['a', 'b'])
    // A newer copy starts; a late part of an older one is dropped; the newer one is kept whole, in part order.
    await part(3, 0, 2, ['c'])
    expect(await part(2, 1, 2, ['old'])).toEqual({ ok: true, saved: false })
    await part(3, 1, 2, ['d'])
    expect(kept()).toEqual(['c', 'd'])
    // A late part of a copy already kept never brings an older list back.
    expect(await part(1, 0, 1, ['a'])).toEqual({ ok: true, saved: false })
    expect(await part(3, 0, 2, ['c'])).toEqual({ ok: true, saved: false })
    expect(kept()).toEqual(['c', 'd'])
    // A copy that stops halfway changes nothing, and is forgotten when its window goes.
    await part(4, 0, 2, ['e'])
    domains.notifyConnectionClosed('conn-1')
    await part(4, 1, 2, ['f'])
    expect(kept()).toEqual(['c', 'd'])
    await expect(part(4, 0, 3, ['g'])).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('takes the largest list a window may keep, at the largest each action may be, in one copy', async () => {
    const { call, kept } = setup()
    // Characters JSON escapes take six bytes each, the most any field can take.
    const worst = Array.from({ length: WINDOW_QUICK_ACTIONS_MAX }, (_, index) => ({
      ...action(`qa-${index}`.padEnd(110, 'x'), '\u0001'.repeat(60)),
      payload: '\u0001'.repeat(4000),
      createdAt: '\u0001'.repeat(64),
      updatedAt: '\u0001'.repeat(64),
      isBuiltIn: true
    }))
    const parts = windowCopyParts(worst)
    expect(parts.length).toBeLessThanOrEqual(WINDOW_COPY_PARTS_MAX)
    for (const [index, actions] of parts.entries()) {
      const params = { copy: 1, part: index, parts: parts.length, actions }
      expect(Buffer.byteLength(JSON.stringify(params))).toBeLessThan(512 * 1024)
      await call('gui', params)
    }
    expect(kept()).toEqual(worst.map((entry) => entry.id))
  })

  it('is refused to anything but a window on this computer', async () => {
    const { projects, call } = setup()
    for (const [clientType, bridgeCaller] of [['cli', undefined], ['bridge', undefined], ['gui', { node: 'nod_other' }]] as const)
      await expect(call(clientType, { copy: 1, part: 0, parts: 1, actions: [] }, bridgeCaller)).rejects.toMatchObject({ code: 'forbidden' })
    expect(projects.sideCardQuickActions().windowCopy).toBe(false)
  })
})
