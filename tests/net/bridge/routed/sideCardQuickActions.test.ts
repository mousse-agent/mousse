/**
 * The quick actions a thread's side card shows, read by another device (`quickActions.list`): the profile's actions for
 * every project (the built-in ones among them), which this computer's service keeps, merged with the project group's as
 * the side card merges them.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { BRIDGE_REMOTE_METHODS, MmsRemoteBackend, RemoteApi } from '../../../../src/mms/bridge/remote'
import type { RpcContext } from '../../../../src/mms/net/contracts'
import { newId, type NodeId, type UserId } from '../../../../src/shared/net'
import { METHOD_ACCESS } from '../../../../src/shared/net/accessClasses'
import { ProjectManager } from '../../../../src/mms/data/ProjectManager'
import type { QuickAction } from '../../../../src/shared/quickActions'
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
  it('answers a device with the actions the thread’s side card shows: those for every project, then its project’s', async () => {
    const t = await routedOwner()
    const projects = t.f.mms.projects
    const project = projects.openProject(projectFolder())
    const other = projects.openProject(projectFolder())
    projects.changeQuickAction(project.id, { op: 'save', action: action('qa-tests', 'Run tests') })
    projects.changeQuickAction(other.id, { op: 'save', action: action('qa-other', 'Other project') })

    // Before any window changed them, the profile has the built-in actions.
    const thread = t.thread('In the project', project.id, project.path)
    expect(labels(await t.ok('quickActions.list', { threadId: thread.id }))).toEqual(['Commit and push', 'Run tests'])

    projects.quickActions.change({ op: 'adopt', actions: [
      action('built-in-commit-push', 'Commit and push', { isBuiltIn: true }),
      action('qa-lint', 'Lint', { kind: 'bash', payload: 'npm run lint' })
    ] })
    const after = await t.ok('quickActions.list', { threadId: thread.id })
    expect(labels(after)).toEqual(['Commit and push', 'Lint', 'Run tests'])
    expect(after.actions[0]).toMatchObject({ id: 'built-in-commit-push', isBuiltIn: true, kind: 'send-current', payload: 'Commit and push now' })
    expect(after.actions[2]).toMatchObject({ id: 'qa-tests', projectId: project.id })

    // A thread with no project shows the actions for every project only.
    const loose = t.thread('No project')
    expect(labels(await t.ok('quickActions.list', { threadId: loose.id }))).toEqual(['Commit and push', 'Lint'])

    // A thread that is not here, or no thread, is refused; so is a key the row does not take.
    expect(await t.call('quickActions.list', { threadId: 'missing' })).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    await expect(t.call('quickActions.list', {})).rejects.toMatchObject({ code: 'bad_request' })
    await expect(t.call('quickActions.list', { threadId: thread.id, projectId: project.id })).rejects.toMatchObject({ code: 'bad_request' })
  }, 60_000)

  it('is a view read, for other computers and phones alike', () => {
    expect(METHOD_ACCESS['quickActions.list']).toBe('view')
  })

  it('keeps the actions for every project for a thread whose project was removed', () => {
    const projects = new ProjectManager(mkdtempSync(join(folder, 'home-')))
    const project = projects.openProject(projectFolder())
    projects.changeQuickAction(project.id, { op: 'save', action: action('qa-tests', 'Run tests') })
    projects.quickActions.change({ op: 'save', action: action('qa-lint', 'Lint') })
    projects.removeProject(project.id)
    expect(projects.sideCardQuickActions(project.id).actions.map((entry) => entry.label)).toEqual(['Commit and push', 'Lint'])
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

  it('is a phone method a view-only phone may call, with no grant beyond read, and a long list comes in pages', async () => {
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
      const thread = mms.threads.createThread('A thread', project.id, project.path)
      const answer = await entry.handle({ threadId: thread.id }, context()) as Record<string, any>
      expect(labels(answer)).toEqual(['Commit and push', 'Run tests'])
      expect(() => entry.validate({ threadId: thread.id, projectId: project.id })).toThrow()

      // A list too large for one RPC reply comes in pages.
      mms.projects.quickActions.change({ op: 'adopt', actions: Array.from({ length: 40 }, (_, index) => ({ ...action(`qa-${index}`, `Big ${index}`), payload: 'x'.repeat(4000) })) })
      expect(await entry.handle({ threadId: thread.id }, context())).toMatchObject({ paged: { pages: expect.any(Number) } })
    } finally {
      api.close()
      await mms.stop()
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})
