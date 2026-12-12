/**
 * Show in sidebar (`threads.setHidden`) and Trust this repository's Git settings (`projects.trustGitSettings`) from a
 * window of another computer, over two real profiles linked by Bridge: each acts on the computer that runs the thread or
 * holds the project, with the owner's own checks. Trusting also needs terminal access there, since Mousse then runs the
 * repository's filters. An owner from before these rows says to update it.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../../src/shared/net'
import { RoutedClient, type RoutedClientDeps } from '../../../../src/mms/bridge/routed/RoutedClient'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
let folder: string
beforeAll(async () => {
  t = await linked()
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'remote-trust-')))
}, 120_000)
afterAll(async () => {
  rmSync(folder, { recursive: true, force: true })
  await cleanupAll()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
})

/** A thread an agent started on the owner, kept out of its sidebar. */
const agentThread = () => {
  const launcher = t.thread('Launcher')
  const thread = t.thread('Started by an agent')
  t.owner.threads.updateThreadMeta(thread.id, { createdByThreadId: launcher.id }, { touch: false })
  t.owner.threads.setThreadHidden(thread.id, true)
  return thread
}

/** A project of the owner in a Git repository there. */
const ownerProject = () => {
  const repo = join(folder, `repo-${Math.random().toString(36).slice(2, 8)}`)
  execFileSync('git', ['init', '-q', repo])
  return t.owner.projects.openProject(repo)
}

describe('Show in sidebar on a thread of another computer', () => {
  it('shows and hides it there, answered with the thread under its id here', async () => {
    const thread = agentThread()
    const id = t.qualified(thread.id)
    const shown = await t.dispatch('threads.setHidden', { threadId: id, hidden: false })
    expect(shown.thread).toMatchObject({ id })
    expect(shown.thread.hidden).toBeFalsy()
    expect(t.owner.threads.getThread(thread.id)?.hidden).toBeFalsy()
    await t.dispatch('threads.setHidden', { threadId: id, hidden: true })
    expect(t.owner.threads.getThread(thread.id)?.hidden).toBe(true)
  }, 60_000)

  it('keeps the owner\'s rule: a thread a person started is never hidden', async () => {
    const thread = t.thread('Mine')
    const refusal = await t.refused(t.dispatch('threads.setHidden', { threadId: t.qualified(thread.id), hidden: true }))
    expect(refusal.code).toBe('invalid_params')
    expect(t.owner.threads.getThread(thread.id)?.hidden).toBeFalsy()
  }, 60_000)
})

describe("Trust this repository's Git settings on a project of another computer", () => {
  it('trusts them there only while that computer lets this one use its terminal', async () => {
    const project = ownerProject()
    const id = t.qualified(project.id)
    const trusted = vi.spyOn(t.owner.projects, 'trustGitSettings')
    const refusal = await t.refused(t.dispatch('projects.trustGitSettings', { projectId: id }))
    expect(refusal.message).toBe("Trusting a repository's Git settings on that computer needs terminal access to it.")
    expect(trusted).not.toHaveBeenCalled()

    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    await expect(t.dispatch('projects.trustGitSettings', { projectId: id })).resolves.toEqual({ filters: [] })
    expect(trusted).toHaveBeenCalledWith(project.id)
    // This computer's own projects are untouched.
    expect(t.caller.projects.listProjects().map((entry) => entry.id)).not.toContain(project.id)
  }, 60_000)

  it('says why when that project is not in a Git repository, as a refusal and not "may have happened"', async () => {
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    const plain = join(folder, `plain-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(plain)
    const project = t.owner.projects.openProject(plain)
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const refusal = await t.refused(t.dispatch('projects.trustGitSettings', { projectId: t.qualified(project.id) }))
    expect(refusal).toMatchObject({ code: 'not_a_repository', message: 'This project is not in a Git repository.' })
    expect(failed).not.toHaveBeenCalledWith('Routed request failed', expect.anything())
  }, 60_000)
})

describe('Trust this folder on a thread of another computer whose project folder Git refuses', () => {
  it('trusts it there only while that computer lets this one use its terminal', async () => {
    const thread = t.thread('Refused folder')
    const id = t.qualified(thread.id)
    const trusted = vi.spyOn(t.owner.orchestrator, 'trustSetupFolder').mockResolvedValue({ path: 'C:/Users/NinjaRunner/game', added: true })
    const refusal = await t.refused(t.dispatch('orchestrator.trustSetupFolder', { threadId: id }))
    expect(refusal.message).toBe("Trusting a project's folder for Git on that computer needs terminal access to it.")
    expect(trusted).not.toHaveBeenCalled()

    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    await expect(t.dispatch('orchestrator.trustSetupFolder', { threadId: id })).resolves.toEqual({ path: 'C:/Users/NinjaRunner/game', added: true })
    expect(trusted).toHaveBeenCalledWith(thread.id, expect.objectContaining({ label: 'Trust this folder' }), undefined)
  }, 60_000)
})

describe('an owner from before these rows', () => {
  it('says to update it, for each', async () => {
    const real = t.router.client
    const older = new RoutedClient({
      session: (node: NodeId) => {
        const session = t.caller.net.session(node) as unknown as Record<string, any>
        return new Proxy(session, {
          get: (target, key) => {
            if (key === 'rpc')
              return async (method: string, params: unknown, options: unknown) => {
                const answer = await target.rpc(method, params, options)
                if (method !== 'net.info') return answer
                const info = answer as { routed: Record<string, number> }
                const { 'threads.setHidden': _hidden, 'projects.trustGitSettings': _trust, ...rest } = info.routed
                return { ...info, routed: rest }
              }
            const value = Reflect.get(target, key, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
        }) as never
      },
      computer: (node) => t.router.computer(node),
      signal: new AbortController().signal,
      // A wait for the computer listens to the router's own directory, as the router's client does.
      changed: (t.router.client as unknown as { deps: Pick<RoutedClientDeps, 'changed'> }).deps.changed,
      stager: (real as unknown as { deps: { stager?: never } }).deps.stager
    })
    const inside = t.router.attached as unknown as { options: { client: RoutedClient } }
    ;(t.router as unknown as { client: RoutedClient }).client = older
    inside.options.client = older
    try {
      const thread = agentThread()
      const project = ownerProject()
      for (const [method, params] of [
        ['threads.setHidden', { threadId: t.qualified(thread.id), hidden: false }],
        ['projects.trustGitSettings', { projectId: t.qualified(project.id) }]
      ] as const) {
        const refusal = await t.refused(t.dispatch(method, params))
        expect(refusal, method).toMatchObject({ code: 'computer_outdated', details: { method } })
        expect(refusal.message).toMatch(/^Update Mousse on .* to do this\.$/)
      }
      expect(t.owner.threads.getThread(thread.id)?.hidden).toBe(true)
    } finally {
      ;(t.router as unknown as { client: RoutedClient }).client = real
      inside.options.client = real
    }
  }, 60_000)
})
