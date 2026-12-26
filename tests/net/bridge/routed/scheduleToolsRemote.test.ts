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
import type { ComputerNames, RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { parseQualifiedId } from '../../../../src/shared/threadRef'
import { appToolRegistry, appTurn, refusalOf } from '../../../run/appToolsFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let projectThere: string
let seq = 0

const portOf = (): RemoteComputersPort & ComputerNames => (t.caller.orchestrator as unknown as { computerNames: RemoteComputersPort & ComputerNames }).computerNames
const nameOf = (): string => portOf().computers()!.find((entry) => entry.node === t.node)!.name
const jobThere = (qualified: string) => t.owner.scheduled.getJob(parseQualifiedId(qualified)!.id)
const manual = (name: string, extra: Record<string, unknown> = {}) => ({ name, prompt: `Do ${name}`, schedule: { kind: 'manual' }, ...extra })

beforeAll(async () => {
  t = await linked()
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-schedules-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  projectThere = t.owner.projects.openProject(path).id
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
})

/** A thread on the caller with a live run in `auto`, and its agent's tools. */
async function caller(options: { localOnly?: boolean } = {}) {
  const thread = t.caller.threads.createThread(`Caller ${++seq}`, undefined, undefined, { permissionMode: 'auto', started: true, ...(options.localOnly ? { localOnly: true } : {}) } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `caller-send-${seq}`, source: 'gui' })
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

/** The owner's schedule tool as a marked call runs it, with the computer-sharing filter and start check left open. */
const ownerTool = (name: string, args: Record<string, unknown>) =>
  t.owner.orchestrator.scheduleForRemoteAgent(name, args, {
    node: t.callerNode,
    mark: { thread: 'caller-thread', run: 'caller-run', title: 'Caller', hops: 1, mode: 'auto', webhookRooted: false },
    mode: 'auto',
    actor: { kind: 'agent', threadId: 'caller-thread', runId: 'caller-run' } as never,
    checkThread: () => undefined,
    shares: () => true,
    checkStart: () => undefined
  }) as Promise<Loose>

describe('the schedule tools on the jobs of another computer (#2202)', () => {
  it('change a person\'s job there, as an agent there may', async () => {
    const { tool } = await caller()
    const person = t.owner.scheduled.createJob({ ...manual('Person\'s report'), projectId: projectThere } as never)
    const id = t.qualified(person.id)
    const listed = await tool('schedule_list', { computer: nameOf() })
    expect(listed.body.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ id, createdByAgent: false, createdByYou: false })]))
    expect((await tool('schedule_update', { jobId: id, name: 'Person\'s report, weekly' })).isError).toBeUndefined()
    expect(t.owner.scheduled.getJob(person.id)?.name).toBe('Person\'s report, weekly')
  }, 120_000)

  it('refuse Run now on a paused job with a run still waiting, and leave it paused', async () => {
    const { tool } = await caller()
    const job = t.owner.scheduled.createJob({ ...manual('Queued report'), projectId: projectThere } as never)
    t.owner.scheduled.pauseJob(job.id)
    t.owner.scheduled.updateJob(job.id, { pendingOccurrence: { occurrenceKey: 'k', threadId: 'thread-x', runId: 'run-x', state: 'queued' } })
    const run = await tool('schedule_run', { jobId: t.qualified(job.id) })
    expect(run.isError).toBe(true)
    expect(run.text).toMatch(/waiting in the queue/)
    expect(t.owner.scheduled.getJob(job.id)?.state).toBe('paused')
  }, 120_000)

  it('make a job here from a thread or project id qualified with this computer', async () => {
    const { thread: me, tool } = await caller()
    const bound = await tool('schedule_create', { ...manual('Here, from a link'), threadId: `${t.callerSelf}:${me.id}` })
    expect(bound.isError, bound.text).toBeUndefined()
    expect(t.caller.scheduled.getJob(bound.body.job.id)?.threadId).toBe(me.id)
    const path = realpathSync(mkdtempSync(join(tmpdir(), 'local-schedules-')))
    cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    const projectHere = t.caller.projects.openProject(path).id
    const perRun = await tool('schedule_create', { ...manual('Here, per run'), projectId: `${t.callerSelf}:${projectHere}` })
    expect(perRun.isError, perRun.text).toBeUndefined()
    expect(t.caller.scheduled.getJob(perRun.body.job.id)?.projectId).toBe(projectHere)
  }, 120_000)

  it('never list a job that wakes on a private thread\'s pull request to a shared caller, whatever else filters it', async () => {
    const secret = t.owner.threads.createThread(`Private ${++seq}`, projectThere, undefined, { localOnly: true } as never)
    const watcher = t.owner.scheduled.createJob({ ...manual('Hidden PR watch'), projectId: projectThere } as never)
    t.owner.scheduled.updateJob(watcher.id, { trigger: { threadEvent: { threadId: secret.id, number: 8, events: ['review'] } } })
    const listed = await ownerTool('schedule_list', {})
    expect((listed.jobs as Array<{ id: string }>).map((job) => job.id)).not.toContain(watcher.id)
  }, 120_000)

  it('refuse a job made from another computer without a clientRequestId, so two creates never read as one', async () => {
    await expect(ownerTool('schedule_create', { ...manual('No key'), projectId: projectThere })).rejects.toThrow(/clientRequestId is required/)
    expect(t.owner.scheduled.listJobs().some((job) => job.name === 'No key')).toBe(false)
  }, 120_000)
})
