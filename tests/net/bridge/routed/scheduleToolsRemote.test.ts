/**
 * Issue #2202, slice 8: the schedule tools on the jobs of another computer, over two real daemons linked by Bridge. The
 * caller's agent calls each tool through the app-tool registry over the caller orchestrator's own host; that computer
 * runs its own schedule tools for it (marked `scheduled.*`), with the rules an agent there has: every job it shares, a
 * person's too, bounded by its access for this device and its thread reach. No provider runs: no job here starts a run.
 *
 * Inputs listed before the cases:
 * - which jobs: one the caller's agent makes there (a new thread per run in a project there), a person's job there;
 * - what is done: list, create, update, pause, delete; a job bound to a person's thread there, made and started;
 * - who asks: an ordinary thread (in `auto`); a private thread;
 * - what that computer allows this one: agents change only the threads they started (the default), all threads, none;
 *   a device limit stricter than the caller's mode; a computer from before the marked schedule calls;
 * - the rules an agent has there: a cron expression it may not use.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { parseQualifiedId } from '../../../../src/shared/threadRef'
import { appToolRegistry, appTurn, refusalOf } from '../../../run/appToolsFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let projectThere: string
let seq = 0

const portOf = (): RemoteComputersPort => (t.caller.orchestrator as unknown as { remoteComputers: RemoteComputersPort }).remoteComputers
const nameOf = (): string => portOf().computers()!.find((entry) => entry.node === t.node)!.name
const jobThere = (qualified: string) => t.owner.scheduled.getJob(parseQualifiedId(qualified)!.id)
const manual = (name: string, extra: Record<string, unknown> = {}) => ({ name, prompt: `Do ${name}`, schedule: { kind: 'manual' }, ...extra })

beforeAll(async () => {
  t = await linked()
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-schedules-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  projectThere = t.owner.projects.openProject(path).id
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  policy.set(t.callerNode, { work: true, agentReach: 'launched', maxPermissionMode: 'full' })
})

/** A thread on the caller with a live run in `auto`, and its agent's tools. */
async function caller(options: { localOnly?: boolean } = {}) {
  const thread = t.caller.threads.createThread(`Caller ${++seq}`, undefined, undefined, { permissionMode: 'auto', ...(options.localOnly ? { localOnly: true } : {}) } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `caller-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('caller run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  // The run works in its thread's mode, as a real turn's binding says.
  const real = t.caller.orchestrator.runPermissionMode.bind(t.caller.orchestrator)
  vi.spyOn(t.caller.orchestrator, 'runPermissionMode').mockImplementation((id) => (id === sent.runId ? 'auto' : real(id)))
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, host)
  turns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose; text: string }> => {
    const out = await registry.call(name, args, request({ threadId: thread.id, runId: sent.runId }))
    const refusal = refusalOf(out)
    if (refusal) return { isError: true, body: { ...refusal.details, message: refusal.message }, text: refusal.message }
    let body: Loose = {}
    try {
      body = JSON.parse(out.text)
    } catch {
      // A refusal in words.
    }
    return { ...(out.isError ? { isError: true } : {}), body, text: out.text }
  }
  return { thread, tool }
}

describe('the schedule tools on the jobs of another computer (#2202)', () => {
  it('make a job there as this agent\'s, held to that computer\'s limit, and list, change, pause and remove it there', async () => {
    policy.set(t.callerNode, { maxPermissionMode: 'accept_edits' })
    const { thread: me, tool } = await caller()
    const ownJobs = t.caller.scheduled.listJobs().length

    const made = await tool('schedule_create', { ...manual('Nightly check'), computer: nameOf(), projectId: t.qualified(projectThere), clientRequestId: 'make-1' })
    expect(made.isError, made.text).toBeUndefined()
    expect(made.body).toMatchObject({ computer: nameOf(), job: { name: 'Nightly check', createdByYou: true, createdByAgent: true, projectId: t.qualified(projectThere) } })
    const id = made.body.job.id as string
    expect(parseQualifiedId(id)?.node).toBe(t.node)
    // Kept and run there only, recorded as made by this computer's agent, and no wider than that computer's limit.
    expect(jobThere(id)).toMatchObject({ createdBy: { threadId: `${t.callerNode}:${me.id}`, node: t.callerNode }, permissionCeiling: 'accept_edits' })
    expect(t.caller.scheduled.listJobs()).toHaveLength(ownJobs)
    // A retry with the same clientRequestId answers the same job.
    expect((await tool('schedule_create', { ...manual('Nightly check'), computer: nameOf(), projectId: t.qualified(projectThere), clientRequestId: 'make-1' })).body.job.id).toBe(id)

    const listed = await tool('schedule_list', { computer: nameOf() })
    expect(listed.isError, listed.text).toBeUndefined()
    expect(listed.body.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ id, createdByYou: true })]))

    expect((await tool('schedule_update', { jobId: id, name: 'Nightly check, renamed' })).body.job).toMatchObject({ id, name: 'Nightly check, renamed' })
    expect(jobThere(id)?.name).toBe('Nightly check, renamed')
    await tool('schedule_pause', { jobId: id, reason: 'Holiday' })
    expect(jobThere(id)?.state).toBe('paused')
    expect((await tool('schedule_delete', { jobId: id, clientRequestId: 'remove-1' })).body).toMatchObject({ removed: true })
    expect(jobThere(id)).toBeFalsy()
  }, 120_000)

  it('change a person\'s job there, as an agent there may', async () => {
    const { tool } = await caller()
    const person = t.owner.scheduled.createJob({ ...manual('Person\'s report'), projectId: projectThere } as never)
    const id = t.qualified(person.id)
    const listed = await tool('schedule_list', { computer: nameOf() })
    expect(listed.body.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ id, createdByAgent: false, createdByYou: false })]))
    expect((await tool('schedule_update', { jobId: id, name: 'Person\'s report, weekly' })).isError).toBeUndefined()
    expect(t.owner.scheduled.getJob(person.id)?.name).toBe('Person\'s report, weekly')
  }, 120_000)

  it('hold a job bound to a person\'s thread there to that computer\'s thread reach for this one', async () => {
    const { tool } = await caller()
    const personThread = t.owner.threads.createThread(`Person ${++seq}`, projectThere, undefined, { started: true } as never)
    const bound = { ...manual('Bound there'), threadId: t.qualified(personThread.id) }
    // Agents here may change only the threads they started there: a job that sends turns to a person's thread is refused.
    expect((await tool('schedule_create', bound)).body).toMatchObject({ code: 'outside_agent_reach', computer: nameOf() })
    const person = t.owner.scheduled.createJob({ ...manual('Person\'s bound job'), threadId: personThread.id } as never)
    expect((await tool('schedule_run', { jobId: t.qualified(person.id) })).body).toMatchObject({ code: 'outside_agent_reach' })
    expect(t.owner.scheduled.getJob(person.id)?.runHistory ?? []).toHaveLength(0)
    // All threads: the same job is made.
    policy.set(t.callerNode, { agentReach: 'all' })
    const made = await tool('schedule_create', bound)
    expect(made.isError, made.text).toBeUndefined()
    expect(jobThere(made.body.job.id)?.threadId).toBe(personThread.id)
  }, 120_000)

  it('keep to what that computer allows: nothing is made where agents may not work, and an agent\'s rules hold there', async () => {
    const { tool } = await caller()
    policy.set(t.callerNode, { agentReach: 'none' })
    const before = t.owner.scheduled.listJobs().length
    expect((await tool('schedule_create', { ...manual('Not here'), computer: nameOf(), projectId: projectThere })).body).toMatchObject({ code: 'outside_agent_reach' })
    // Reading is not working there: the list still answers.
    expect((await tool('schedule_list', { computer: nameOf() })).isError).toBeUndefined()
    policy.set(t.callerNode, { agentReach: 'launched' })
    const badCron = await tool('schedule_create', { name: 'Every second', prompt: 'Ping', schedule: { kind: 'cron', expr: '* * * * * *' }, computer: nameOf(), projectId: projectThere })
    expect(badCron.isError).toBe(true)
    expect(badCron.text).toMatch(/exactly five fields/)
    expect(t.owner.scheduled.listJobs()).toHaveLength(before)
  }, 120_000)

  it('a private caller is refused, and a computer from before the marked calls is asked to update, with nothing made', async () => {
    const calls = vi.spyOn(portOf(), 'call')
    const secret = await caller({ localOnly: true })
    expect((await secret.tool('schedule_list', { computer: nameOf() })).isError).toBe(true)
    expect(calls).not.toHaveBeenCalled()
    calls.mockRestore()

    const { tool } = await caller()
    const client = t.client()
    const real = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (...args: Parameters<typeof real>) => {
      const { 'scheduled.list': _list, ...older } = (await real(...args)) ?? {}
      return { ...older, 'scheduled.create': 1, 'scheduled.update': 1, 'scheduled.run': 1, 'scheduled.pause': 1, 'scheduled.delete': 1 }
    })
    const before = t.owner.scheduled.listJobs().length
    const out = await tool('schedule_create', { ...manual('Old there'), computer: nameOf(), projectId: projectThere })
    expect(out).toMatchObject({ isError: true, body: { code: 'computer_outdated', computer: nameOf() } })
    expect(out.text).toMatch(/^Update Mousse on /)
    expect((await tool('schedule_list', { computer: nameOf() })).body).toMatchObject({ code: 'computer_outdated' })
    expect(t.owner.scheduled.listJobs()).toHaveLength(before)
  }, 120_000)
})
