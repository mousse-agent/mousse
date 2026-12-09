/**
 * A quick action the agent of a thread on another computer creates, over two real daemons linked by Bridge: the
 * computer that runs the thread keeps it with the thread's project, and the computer that shows the project lists it.
 * The owner runs its protocol server, which tells the project list of the change as it does for its windows.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MmsProtocolServer } from '../../../../src/mms/protocol/server'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
let folder: string
let server: MmsProtocolServer
beforeAll(async () => {
  t = await linked()
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'remote-quick-actions-')))
  server = new MmsProtocolServer({ mms: t.owner, ownerToken: 'remote-quick-actions', version: 'test' })
  await server.start()
}, 120_000)
afterAll(async () => {
  await server?.stop()
  rmSync(folder, { recursive: true, force: true })
  await cleanupAll()
})

const create = (threadId: string, label: string) =>
  t.owner.orchestrator.mcpToolHost().quickActions!.execute('create_quick_action', { label, kind: 'bash', payload: 'npm test' }, undefined, threadId)

describe('create_quick_action in a thread on another computer', () => {
  it('lists the new action in that project\'s Actions on the computer that shows it', async () => {
    const path = join(folder, 'project')
    mkdirSync(path)
    const { project } = await t.dispatch('projects.open', { node: t.node, path })
    const ownerProject = t.owner.projects.listProjects().find((entry) => entry.path === path)!
    const thread = t.owner.threads.createThread('Agent thread', ownerProject.id, path)
    // The lists this computer reads settle first, so only the new action's own event can bring its version.
    await vi.waitFor(async () => {
      const { threads } = await t.dispatch('threads.list', {})
      expect(threads.some((entry: { id: string }) => entry.id === t.qualified(thread.id))).toBe(true)
    }, { timeout: 15_000 })
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    const toWindows = vi.fn()
    t.owner.orchestrator.on('quick-action-created', toWindows)

    const result = await create(thread.id, 'Run tests')

    expect(result).toMatchObject({ isError: false, text: expect.stringContaining(ownerProject.name) })
    await vi.waitFor(async () => {
      const { projects } = await t.dispatch('projects.list', {})
      expect(projects.find((entry: { id: string }) => entry.id === project.id)?.quickActionsVersion).toBe(1)
    }, { timeout: 5_000 }) // well before the owner's 15 s list re-check, which would bring it anyway
    const { actions } = await t.dispatch('projects.quickActions', { projectId: project.id })
    expect(actions).toEqual([expect.objectContaining({ label: 'Run tests', kind: 'bash', payload: 'npm test' })])
    // Kept with the project only: the owner's windows are not handed a second, unscoped copy.
    expect(toWindows).not.toHaveBeenCalled()
    t.owner.orchestrator.off('quick-action-created', toWindows)
  }, 60_000)

  it('keeps the action with the owner\'s actions for every project when the thread has no project', async () => {
    const thread = t.owner.threads.createThread('No project')
    const toWindows = vi.fn()
    const changed = vi.fn()
    t.owner.orchestrator.on('quick-action-created', toWindows)
    t.owner.orchestrator.on('quick-actions-changed', changed)
    const before = t.owner.projects.listProjects().map((entry) => [entry.id, entry.quickActionsVersion])

    expect(await create(thread.id, 'Status')).toMatchObject({ isError: false })

    // Kept by the owner's service, which tells its windows; none adds a copy of its own.
    expect(t.owner.projects.quickActions.snapshot().actions).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Status', kind: 'bash', payload: 'npm test' })]))
    expect(changed).toHaveBeenCalledWith({ version: t.owner.projects.quickActions.snapshot().version })
    expect(toWindows).not.toHaveBeenCalled()
    expect(t.owner.projects.listProjects().map((entry) => [entry.id, entry.quickActionsVersion])).toEqual(before)
    t.owner.orchestrator.off('quick-action-created', toWindows)
    t.owner.orchestrator.off('quick-actions-changed', changed)
  })
})
