/**
 * The quick actions a thread's side card shows, read by another device (`quickActions.list`): a window's own actions
 * (those for every project, the built-in ones among them), which a window here hands this computer
 * (`quickActions.setWindowCopy`), merged with the project group's as the side card merges them.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { BRIDGE_REMOTE_METHODS, MmsRemoteBackend, RemoteApi } from '../../../../src/mms/bridge/remote'
import type { RpcContext } from '../../../../src/mms/net/contracts'
import { newId, type NodeId, type UserId } from '../../../../src/shared/net'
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
    ], 1)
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
    ], 1)
    projects.removeProject(project.id)
    // As the thread's side card: the window's actions for every project, and its own still made for that project.
    expect(projects.sideCardQuickActions(project.id).actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Moving'])
  })

  it('keeps the window’s copy, and its generation, across a restart of the computer’s service', () => {
    const home = mkdtempSync(join(folder, 'home-'))
    expect(new ProjectManager(home).setWindowQuickActions([action('built-in-commit-push', 'Commit and push', { isBuiltIn: true })], 200)).toBe(true)
    const again = new ProjectManager(home)
    expect(again.sideCardQuickActions()).toEqual({ windowCopy: true, actions: [action('built-in-commit-push', 'Commit and push', { isBuiltIn: true })] })
    // An older list that arrives after the restart is not kept; a newer one is.
    expect(again.setWindowQuickActions([action('qa-old', 'Old')], 150)).toBe(false)
    expect(again.sideCardQuickActions().actions.map((entry) => entry.id)).toEqual(['built-in-commit-push'])
    expect(again.setWindowQuickActions([action('qa-new', 'New')], 201)).toBe(true)
    expect(new ProjectManager(home).sideCardQuickActions().actions.map((entry) => entry.id)).toEqual(['qa-new'])
  })
})

describe('quickActions.setWindowCopy', () => {
  const setup = () => {
    const projects = new ProjectManager(mkdtempSync(join(folder, 'home-')))
    const domains = new DomainHandlerRegistry()
    let opening: Promise<void> | undefined
    registerQuickActionMethods(domains, async () => {
      await opening
      return projects
    })
    const lifetimes = new Map<string, AbortController>()
    const lifetime = (connection: string) => lifetimes.get(connection) ?? lifetimes.set(connection, new AbortController()).get(connection)!
    // Each copy's generation is its number unless a test names one.
    const call = (clientType: string, params: Record<string, unknown>, bridgeCaller?: unknown, connection = 'conn-1') => domains.dispatch({
      connection: { id: connection, binding: { profileId: 'prf_1', epoch: 1 }, capabilities: new Set(), clientType, lifetime: lifetime(connection).signal, ...(bridgeCaller ? { bridgeCaller } : {}) }
    } as unknown as HandlerContext, 'quickActions.setWindowCopy', { profileId: 'prf_1', generation: params.copy, ...params })
    const kept = () => projects.sideCardQuickActions().actions.map((entry) => entry.id)
    /** Holds the profile's services back until `release`: what a copy's last part waits for before it is kept. */
    const hold = () => {
      let release!: () => void
      opening = new Promise<void>((resolve) => { release = resolve })
      return () => {
        opening = undefined
        release()
      }
    }
    return { projects, domains, call, kept, lifetime, hold }
  }

  it('takes a window’s list, leaving out actions that break a rule, and keeps it when a part breaks one', async () => {
    const { call, kept } = setup()
    expect(await call('gui', { copy: 1, part: 0, parts: 1, actions: [action('built-in-commit-push', 'Commit and push', { isBuiltIn: true }), { ...action('bad id!', 'Bad') }, { ...action('qa-empty', 'Empty'), payload: ' ' }] })).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['built-in-commit-push'])
    for (const params of [
      { copy: 2, part: 0, parts: 1, actions: 'all' },
      { copy: 3, part: 1, parts: 1, actions: [] },
      { copy: 4, part: 0, parts: 65, actions: [] },
      { copy: 0, part: 0, parts: 1, actions: [] },
      { copy: 5, generation: 0, part: 0, parts: 1, actions: [] },
      { copy: 6, part: 0, parts: 1, actions: Array.from({ length: 501 }, (_, index) => action(`qa-${index}`, 'Many')) }
    ]) await expect(call('gui', params), JSON.stringify(params).slice(0, 60)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { copy: 7, part: 0, parts: 1, actions: [], extra: true })).rejects.toMatchObject({ code: 'unknown_field' })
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
    expect(kept()).toEqual(['a', 'b'])
    await part(3, 1, 2, ['d'])
    expect(kept()).toEqual(['c', 'd'])
    // A late part of a copy already kept never brings an older list back.
    expect(await part(1, 0, 1, ['a'])).toEqual({ ok: true, saved: false })
    expect(await part(3, 0, 2, ['c'])).toEqual({ ok: true, saved: false })
    expect(kept()).toEqual(['c', 'd'])
    // A copy that stops halfway changes nothing, and is forgotten when its window goes.
    await part(4, 0, 2, ['e'])
    expect(kept()).toEqual(['c', 'd'])
    domains.notifyConnectionClosed('conn-1')
    await part(4, 1, 2, ['f'])
    expect(kept()).toEqual(['c', 'd'])
    await expect(part(4, 0, 3, ['g'])).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['c', 'd'])
  })

  it('keeps the newest list of any window’s, by generation, not the last to arrive', async () => {
    const { call, kept } = setup()
    expect(await call('gui', { copy: 1, generation: 200, part: 0, parts: 1, actions: [action('newer', 'Newer')] }, undefined, 'window-1')).toEqual({ ok: true, saved: true })
    // Another window's list from before that, arriving after it: not kept.
    expect(await call('gui', { copy: 1, generation: 150, part: 0, parts: 1, actions: [action('older', 'Older')] }, undefined, 'window-2')).toEqual({ ok: true, saved: false })
    expect(kept()).toEqual(['newer'])
    // Nor the same generation again; a newer one is, from either window.
    expect(await call('gui', { copy: 2, generation: 200, part: 0, parts: 1, actions: [action('same', 'Same')] }, undefined, 'window-2')).toEqual({ ok: true, saved: false })
    expect(await call('gui', { copy: 3, generation: 201, part: 0, parts: 1, actions: [action('latest', 'Latest')] }, undefined, 'window-2')).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['latest'])
    // A copy's parts all carry its generation.
    await call('gui', { copy: 2, generation: 300, part: 0, parts: 2, actions: [action('x', 'x')] }, undefined, 'window-1')
    await expect(call('gui', { copy: 2, generation: 301, part: 1, parts: 2, actions: [action('y', 'y')] }, undefined, 'window-1')).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['latest'])
  })

  it('keeps a copy only if its window is still on the profile when its last part arrives', async () => {
    const { domains, call, kept, lifetime, hold } = setup()
    await call('gui', { copy: 1, part: 0, parts: 1, actions: [action('a', 'a')] })
    // The last part is taken, then the window moves to another profile before the copy is kept: it is dropped.
    const release = hold()
    const late = call('gui', { copy: 2, part: 0, parts: 1, actions: [action('b', 'b')] })
    lifetime('conn-1').abort()
    domains.notifyConnectionClosed('conn-1')
    release()
    await expect(late).rejects.toMatchObject({ code: 'profile_changed' })
    expect(kept()).toEqual(['a'])
    // Another window still on the profile is kept as ever.
    expect(await call('gui', { copy: 1, generation: 3, part: 0, parts: 1, actions: [action('c', 'c')] }, undefined, 'conn-2')).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['c'])
  })

  it('refuses a part for another profile than the one the window is on', async () => {
    const { call, kept } = setup()
    await call('gui', { copy: 1, part: 0, parts: 1, actions: [action('a', 'a')] })
    // A window moved to profile prf_1 there still sending profile prf_0's list: refused, and nothing of it kept.
    await expect(call('gui', { profileId: 'prf_0', copy: 2, part: 0, parts: 1, actions: [action('from-a', 'From A')] })).rejects.toMatchObject({ code: 'profile_mismatch' })
    // A part that does not name its profile is refused too.
    await expect(call('gui', { profileId: undefined, copy: 3, part: 0, parts: 1, actions: [] })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['a'])
  })

  it('refuses a broken part’s own copy only, leaving the kept list as it is', async () => {
    const { call, kept } = setup()
    await call('gui', { copy: 5, part: 0, parts: 1, actions: [action('newer', 'Newer')] })
    // A broken part of an older copy, arriving late.
    await expect(call('gui', { copy: 3, part: 0, parts: 1, actions: 'all' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['newer'])
    // A broken part of a copy on its way refuses that copy, which is never kept, however its parts come again.
    await call('gui', { copy: 6, part: 0, parts: 2, actions: [action('half', 'Half')] })
    await expect(call('gui', { copy: 6, part: 1, parts: 2, actions: 'all' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { copy: 6, part: 1, parts: 2, actions: [action('rest', 'Rest')] })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['newer'])
    // Nor one refused at its first part.
    await expect(call('gui', { copy: 7, part: 0, parts: 1, actions: 'all' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { copy: 7, part: 0, parts: 1, actions: [action('z', 'z')] })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['newer'])
    // The next copy is kept as ever.
    expect(await call('gui', { copy: 8, part: 0, parts: 1, actions: [action('next', 'Next')] })).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['next'])
  })

  it('refuses a copy past the window’s limit, or a part sent twice with other actions, and keeps the list it had', async () => {
    const { call, kept } = setup()
    await call('gui', { copy: 1, part: 0, parts: 1, actions: [action('a', 'a')] })
    // The same part twice is taken once.
    await call('gui', { copy: 2, part: 0, parts: 2, actions: [action('b', 'b')] })
    expect(await call('gui', { copy: 2, part: 0, parts: 2, actions: [action('b', 'b')] })).toEqual({ ok: true, saved: false })
    expect(await call('gui', { copy: 2, part: 1, parts: 2, actions: [action('c', 'c')] })).toEqual({ ok: true, saved: true })
    expect(kept()).toEqual(['b', 'c'])
    // Different actions for a part already received: that copy is refused, and never kept however it is sent again.
    await call('gui', { copy: 3, part: 0, parts: 2, actions: [action('d', 'd')] })
    await expect(call('gui', { copy: 3, part: 0, parts: 2, actions: [action('x', 'x')] })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { copy: 3, part: 0, parts: 2, actions: [action('x', 'x')] })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { copy: 3, part: 1, parts: 2, actions: [action('y', 'y')] })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['b', 'c'])
    // A part of a kept copy sent again is still compared.
    await call('gui', { copy: 7, part: 0, parts: 1, actions: [action('k', 'k')] })
    expect(await call('gui', { copy: 7, part: 0, parts: 1, actions: [action('k', 'k')] })).toEqual({ ok: true, saved: false })
    await expect(call('gui', { copy: 7, part: 0, parts: 1, actions: [action('other', 'other')] })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['k'])
    // More actions than a window keeps, across parts each within their own limit.
    const many = (from: number) => Array.from({ length: 301 }, (_, index) => action(`qa-${from + index}`, 'Many'))
    await call('gui', { copy: 9, part: 0, parts: 2, actions: many(0) })
    await expect(call('gui', { copy: 9, part: 1, parts: 2, actions: many(301) })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(kept()).toEqual(['k'])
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

describe('quickActions.list for a phone', () => {
  const clock = {
    now: () => Date.now(),
    monotonic: () => performance.now(),
    setTimeout: (callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms)
      return { cancel: () => clearTimeout(timer) }
    }
  }
  const phone = { node: newId('node') as NodeId, user: newId('user') as UserId }
  const context = (): RpcContext => ({ id: newId('rpc'), caller: phone as RpcContext['caller'], signal: new AbortController().signal, deadlineAt: Date.now() + 60_000, progress: () => undefined })

  it('is a phone method a view-only phone may call, with no grant beyond read', async () => {
    const home = realpathSync(mkdtempSync(join(folder, 'phone-')))
    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    const api = new RemoteApi(new MmsRemoteBackend(mms), clock)
    try {
      const entry = api.methods().find((row) => row.method === 'quickActions.list')!
      // As `threads.get` and `queue.list`: a read, without the "Works on threads" grant legacy phone pairings lack.
      expect(entry).toMatchObject({ capability: 'read', mutating: false })
      expect(entry.requires).toBeUndefined()
      expect(BRIDGE_REMOTE_METHODS['quickActions.list'].capability).toBe('read')

      const project = mms.projects.openProject(projectFolder())
      mms.projects.changeQuickAction(project.id, { op: 'save', action: action('qa-tests', 'Run tests') })
      mms.projects.setWindowQuickActions([action('built-in-commit-push', 'Commit and push', { isBuiltIn: true })], 1)
      const thread = mms.threads.createThread('A thread', project.id, project.path)
      const answer = await entry.handle({ threadId: thread.id }, context()) as Record<string, any>
      expect(labels(answer)).toEqual(['Commit and push', 'Run tests'])
      expect(answer.windowCopy).toBe(true)
      expect(() => entry.validate({ threadId: thread.id, projectId: project.id })).toThrow()

      // A list too large for one RPC reply comes in pages.
      mms.projects.setWindowQuickActions(Array.from({ length: 40 }, (_, index) => ({ ...action(`qa-${index}`, `Big ${index}`), payload: 'x'.repeat(4000) })), 2)
      expect(await entry.handle({ threadId: thread.id }, context())).toMatchObject({ paged: { pages: expect.any(Number) } })
    } finally {
      api.close()
      await mms.stop()
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})

