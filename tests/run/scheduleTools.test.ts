/**
 * `schedule_list`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_run` and `schedule_delete` through the registry's
 * central check (docs/run-engine/SPEC.md §15.1), over a real scheduled-job store: that an agent sees and changes every job of
 * the profile across the private line only as other thread tools do, what a job records of its creator, that an agent can
 * never raise a job's ceiling above its own mode or push its end past the lifetime, the total cap, the lifetime and the
 * cadence floor, Run now's refusals, and that every change is recorded.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import type { AgentScheduleHost, McpCallRequest } from '../../src/mms/run/mcp/appTools'
import { AGENT_JOB_LIMIT_DEFAULTS } from '../../src/mms/scheduled/agentJobLimits'
import { ScheduledJobStore } from '../../src/mms/scheduled/ScheduledJobStore'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { ScheduledJob, Thread } from '../../src/shared/types'
import { appToolRegistry, appTurn, denied as refusalIn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const NOW = '2026-10-27T00:00:00.000Z'
const DAY = 24 * 60 * 60 * 1000
const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread
const TOOLS = ['schedule_create', 'schedule_delete', 'schedule_list', 'schedule_pause', 'schedule_run', 'schedule_update']
/** What the profile allows until a person changes it. */
const { maxActive: MAX_ACTIVE, minIntervalMinutes: MIN_INTERVAL, lifetimeDays: LIFETIME_DAYS } = AGENT_JOB_LIMIT_DEFAULTS
const CREATE = { name: 'Nightly report', prompt: 'Write the nightly report', schedule: { kind: 'interval', minutes: 30 } }

describe('the schedule tools (SPEC §15.1)', () => {
  let fx: DelegationFixture | undefined
  let home: string | undefined
  let previousHome: string | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /**
   * `caller` holds a live run in project p1. `state` is what the profile says now (limits): read at every call. The jobs
   * live in a real store, so what a call changes is what a reload would find.
   */
  const world = async () => {
    fx = delegationFixture()
    home = mkdtempSync(join(tmpdir(), 'mousse-schedule-tools-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const callerRun = await fx.runningRun('caller')
    const jobs = new ScheduledJobStore(MousseConfigStore.load(home))
    const state = {
      limits: { permissionCeiling: 'full' as PermissionMode },
      /** The limits on agent jobs a person set (`scheduled.agentJob*`): read at every call. */
      jobLimits: { ...AGENT_JOB_LIMIT_DEFAULTS }
    }
    const threads = new Map<string, Thread>([
      ['caller', thread('caller')],
      ['second', thread('second')],
      ['elsewhere', thread('elsewhere', { projectId: 'p2' })]
    ])
    const botThreads = new Set<string>()
    const readOnly = new Set<string>()
    const woke = vi.fn()
    const schedules = {
      jobLimits: vi.fn(() => ({ ...state.jobLimits })),
      list: vi.fn(() => jobs.listJobs()),
      get: vi.fn((id: string) => jobs.getJob(id)),
      validate: vi.fn((): { selection?: never; threadId?: string } => ({})),
      limits: vi.fn(() => state.limits),
      create: vi.fn((input: Parameters<ScheduledJobStore['createJob']>[0]) => jobs.createJob(input)),
      update: vi.fn((id: string, patch: Partial<ScheduledJob>) => jobs.updateJob(id, patch)),
      pause: vi.fn((id: string, reason?: string) => jobs.pauseJob(id, reason)),
      resume: vi.fn((id: string) => jobs.resumeJob(id)),
      remove: vi.fn((id: string) => jobs.deleteJob(id)),
      trigger: vi.fn((id: string) => jobs.triggerJob(id)),
      wake: woke
    } satisfies AgentScheduleHost
    const recordAgentAction = vi.fn()
    const fake = fakeAppToolHost({
      subagentThread: (id) => fx!.engine.delegations.getLineage(id)?.relationship === 'subagent',
      threadMeta: (id) => threads.get(id),
      listThreads: () => [...threads.values()],
      listProjects: () => [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }] as never,
      botRole: (id) => (botThreads.has(id) ? 'activation' : undefined),
      readOnlyThread: (id) => readOnly.has(id),
      recordAgentAction,
      schedules
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'caller', runId: callerRun.runId }))
    const as = (extra: Partial<Parameters<typeof request>[0]> = {}): McpCallRequest =>
      request({ threadId: 'caller', runId: callerRun.runId, ...extra })
    const call = (name: string, args: Record<string, unknown> = {}, extra: Partial<Parameters<typeof request>[0]> = {}) =>
      registry.call(name, args, as(extra))
    const denied = refusalIn
    const result = async (promise: Promise<{ text: string }>) => JSON.parse((await promise).text)
    /** A job made by a call of `caller`, as stored. */
    const create = async (extra: Record<string, unknown> = {}) => (await result(call('schedule_create', { ...CREATE, ...extra }))).job as { id: string }
    const stored = (id: string): ScheduledJob => jobs.getJob(id)!
    /** A job a person made (no creator). */
    const personJob = (extra: Partial<Parameters<ScheduledJobStore['createJob']>[0]> = {}) => jobs.createJob({ name: 'By a person', prompt: 'Do it', schedule: { kind: 'manual' }, ...extra })
    /** A job another thread's agent made. */
    const otherJob = (extra: Partial<Parameters<ScheduledJobStore['createJob']>[0]> = {}) =>
      jobs.createJob({ name: 'By another agent', prompt: 'Do it', schedule: { kind: 'manual' }, createdBy: { threadId: 'second', runId: 'r' }, ...extra })
    /** A live run of `threadId` whose calls go through the registry. */
    const liveCaller = async (threadId: string, runId?: string) => {
      if (runId) {
        fx!.engine.markStarting(runId)
        fx!.engine.markRunning(runId)
      } else runId = (await fx!.runningRun(threadId)).runId
      turns.register(appTurn({ threadId, runId }))
      return (name: string, args: Record<string, unknown> = {}) => registry.call(name, args, request({ threadId, runId: runId! }))
    }
    return { fx, jobs, state, threads, botThreads, readOnly, schedules, woke, recordAgentAction, registry, request, turns, callerRun, call, as, denied, result, create, stored, personJob, otherJob, liveCaller, ...fake }
  }

  describe('the listing', () => {
    it('lists the six tools for a host that has scheduled jobs, to a subagent too', async () => {
      const { registry, fx: f, callerRun, threads } = await world()
      expect(registry.listForThread('caller').map((tool) => tool.name).filter((name) => name.startsWith('schedule_')).sort()).toEqual(TOOLS)
      const child = await f.delegate(callerRun.runId, 'call-a')
      threads.set(child.childThreadId, thread(child.childThreadId))
      expect(registry.listForThread(child.childThreadId).map((tool) => tool.name).filter((name) => name.startsWith('schedule_')).sort()).toEqual(TOOLS)
    })

    it('the tools are only for a host that has scheduled jobs', async () => {
      fx = delegationFixture()
      const { registry } = appToolRegistry(fx.engine, fakeAppToolHost().host)
      // Registered, so a host that gets its jobs later lists them then; until it does, none is listed.
      expect(registry.listFor({ readOnly: false }).filter((tool) => tool.name.startsWith('schedule_'))).toEqual([])
    })
  })

  describe('schedule_create', () => {
    it('makes a job at once in the caller\'s project and records who made it, labelled as an agent\'s', async () => {
      const { call, result, schedules, stored, callerRun } = await world()
      const { job } = await result(call('schedule_create', CREATE, { toolCallId: 'mcp:c1' }))
      expect(job).toMatchObject({ name: 'Nightly report', prompt: 'Write the nightly report', schedule: { kind: 'interval', minutes: 30 }, projectId: 'p1', threadId: null, createdByAgent: true, createdByYou: true })
      expect(stored(job.id)).toMatchObject({
        projectId: 'p1',
        createdBy: { threadId: 'caller', runId: callerRun.runId, requestId: 'schedule_create:caller:mcp:c1' }
      })
      expect(stored(job.id).trigger).toBeUndefined()
      expect(schedules.validate).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }))
    })

    it('a subagent makes one at once too', async () => {
      const w = await world()
      const child = await w.fx.delegate(w.callerRun.runId, 'call-a')
      w.threads.set(child.childThreadId, thread(child.childThreadId))
      const asChild = await w.liveCaller(child.childThreadId, child.childRunId)
      const made = JSON.parse((await asChild('schedule_create', CREATE)).text).job
      expect(w.stored(made.id).createdBy).toMatchObject({ threadId: child.childThreadId })
    })

    it('records the caller\'s limits on the job, asking the owner who is calling', async () => {
      const { call, result, schedules, stored, state, callerRun } = await world()
      state.limits = { permissionCeiling: 'accept_edits' }
      const { job } = await result(call('schedule_create', CREATE))
      expect(schedules.limits).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'caller', runId: callerRun.runId }))
      expect(stored(job.id)).toMatchObject({ permissionCeiling: 'accept_edits' })
      expect(job).toMatchObject({ permissionCeiling: 'accept_edits' })
    })

    it('takes a permission mode up to the caller\'s own, and refuses a wider one', async () => {
      const { call, result, stored, state, jobs } = await world()
      state.limits = { permissionCeiling: 'accept_edits' }
      const { job } = await result(call('schedule_create', { ...CREATE, permissionMode: 'ask' }))
      expect(stored(job.id)).toMatchObject({ permissionMode: 'ask', permissionCeiling: 'accept_edits' })
      const wider = await call('schedule_create', { ...CREATE, name: 'Wider', permissionMode: 'full' })
      expect(wider).toMatchObject({ isError: true, text: expect.stringContaining('wider than') })
      expect(jobs.listJobs()).toHaveLength(1)
    })

    it('a bot\'s turn held to another device saves that device on the job, and a reload keeps it', async () => {
      const { call, result, stored, state } = await world()
      const heldTo = { botId: 'b1', node: 'n_phone', limit: 'accept_edits' as PermissionMode }
      state.limits = { permissionCeiling: 'accept_edits', heldTo } as typeof state.limits
      const { job } = await result(call('schedule_create', CREATE))
      expect(stored(job.id).heldTo).toEqual(heldTo)
      expect(new ScheduledJobStore(MousseConfigStore.load(home!)).getJob(job.id)!.heldTo).toEqual(heldTo)
    })

    it('survives a reload with its creator, key, limits and end', async () => {
      const { create, stored, callerRun } = await world()
      const job = await create()
      const reloaded = new ScheduledJobStore(MousseConfigStore.load(home!))
      expect(reloaded.getJob(job.id)).toMatchObject({ createdBy: { threadId: 'caller', runId: callerRun.runId }, permissionCeiling: 'full', expiresAt: stored(job.id).expiresAt })
      expect(stored(job.id).createdBy?.requestId).toMatch(/^schedule_create:caller:/)
    })

    it('takes another project, a new thread per run, a saved agent, a workflow prompt and an existing worktree', async () => {
      const { create, stored, schedules } = await world()
      expect(stored((await create({ projectId: 'p2' })).id)).toMatchObject({ projectId: 'p2' })
      expect(stored((await create({ threadId: 'second', createThread: true })).id)).toMatchObject({ threadId: 'second', createThread: true })
      expect(stored((await create({ agent: { definitionId: 'agent-1' } })).id).agent).toEqual({ definitionId: 'agent-1' })
      expect(stored((await create({ prompt: '/deploy production' })).id).prompt).toBe('/deploy production')
      // An existing worktree names the thread that owns it: the job runs there.
      schedules.validate.mockImplementation(() => ({ threadId: 'second' }))
      expect(stored((await create({ workspace: { kind: 'worktree', path: '/work/wt' } })).id)).toMatchObject({ threadId: 'second', workspace: { kind: 'worktree', path: '/work/wt' } })
    })

    it.each([
      ['a webhook trigger', { trigger: { webhook: {} } }, /webhook/],
      ['a webhook field', { webhook: true }, /webhook/],
      ['a pull request trigger', { threadEvent: { events: ['merged'] } }, /pull request/],
      ['saved keys', { keys: ['GITHUB_TOKEN'] }, /keys/],
      ['an access cap', { accessCap: 'manage' }, /access/],
      ['a permission ceiling', { permissionCeiling: 'full' }, /set by Mousse/],
      ['a creator', { createdBy: { threadId: 'someone-else' } }, /createdBy/],
      ['a project that does not exist', { projectId: 'p9' }, /no project p9/]
    ])('refuses %s, and makes nothing', async (_name, extra, message) => {
      const { call, jobs, schedules } = await world()
      const outcome = await call('schedule_create', { ...CREATE, ...extra })
      expect(outcome.isError).toBe(true)
      expect(outcome.text).toMatch(message)
      expect(jobs.listJobs()).toEqual([])
      expect(schedules.create).not.toHaveBeenCalled()
    })

    it('refuses a key it does not know', async () => {
      const { call, jobs } = await world()
      expect((await call('schedule_create', { ...CREATE, secretSauce: 1 })).isError).toBe(true)
      expect(jobs.listJobs()).toEqual([])
    })

    it.each([
      ['an interval of one minute', { schedule: { kind: 'interval', minutes: 1 } }, new RegExp(`less than ${MIN_INTERVAL} minutes`)],
      ['an interval of fourteen minutes', { schedule: { kind: 'interval', minutes: 14 } }, new RegExp(`less than ${MIN_INTERVAL} minutes`)],
      ['every minute in cron', { schedule: { kind: 'cron', expr: '* * * * *' } }, /fixed list of minutes/],
      ['a cron step in the minute field', { schedule: { kind: 'cron', expr: '*/15 * * * *' } }, /fixed list of minutes/],
      ['a cron range in the minute field', { schedule: { kind: 'cron', expr: '0-30 * * * *' } }, /fixed list of minutes/],
      ['cron minutes closer than the floor', { schedule: { kind: 'cron', expr: '0,10 * * * *' } }, new RegExp(`at least ${MIN_INTERVAL} apart`)],
      ['cron minutes that wrap closer than the floor', { schedule: { kind: 'cron', expr: '5,55 * * * *' } }, new RegExp(`at least ${MIN_INTERVAL} apart`)],
      ['a cron minute past 59', { schedule: { kind: 'cron', expr: '75 * * * *' } }, /cron field is invalid/],
      ['a cron expression with six fields', { schedule: { kind: 'cron', expr: '0 0 9 * * *' } }, /five fields/]
    ])('refuses %s', async (_name, extra, message) => {
      const { call, jobs } = await world()
      const outcome = await call('schedule_create', { ...CREATE, ...extra })
      expect(outcome).toMatchObject({ isError: true, text: expect.stringMatching(message) })
      expect(jobs.listJobs()).toEqual([])
    })

    it.each([
      ['an interval at the floor', { kind: 'interval', minutes: MIN_INTERVAL }],
      ['a daily cron', { kind: 'cron', expr: '0 9 * * 1-5' }],
      ['a list of minutes at the floor', { kind: 'cron', expr: '0,15,30,45 * * * *' }],
      ['a manual job', { kind: 'manual' }],
      ['a one-time job', { kind: 'once', runAt: '2030-01-01T00:00:00.000Z' }]
    ])('accepts %s', async (_name, schedule) => {
      const { call, jobs } = await world()
      expect((await call('schedule_create', { ...CREATE, schedule })).isError).toBeUndefined()
      expect(jobs.listJobs()).toHaveLength(1)
    })

    it('binds a job to any thread of the profile, and takes that thread\'s project', async () => {
      const { create, stored } = await world()
      expect(stored((await create({ threadId: 'caller' })).id)).toMatchObject({ threadId: 'caller', projectId: 'p1' })
      expect(stored((await create({ threadId: 'elsewhere' })).id)).toMatchObject({ threadId: 'elsewhere', projectId: 'p2' })
    })

    it('refuses an archived thread, a bot\'s thread and one that does not exist', async () => {
      const { call, denied, jobs, threads, botThreads } = await world()
      threads.set('archived', thread('archived', { archivedAt: NOW }))
      threads.set('bot', thread('bot'))
      botThreads.add('bot')
      expect(await call('schedule_create', { ...CREATE, threadId: 'archived' })).toMatchObject({ isError: true, text: expect.stringContaining('archived') })
      expect((await denied(call('schedule_create', { ...CREATE, threadId: 'bot' })))!.message).toMatch(/belongs to a bot/)
      expect(await call('schedule_create', { ...CREATE, threadId: 'missing' })).toMatchObject({ isError: true, text: expect.stringContaining('was not found') })
      expect(jobs.listJobs()).toEqual([])
    })

    it('a refusal from the profile\'s checks reaches the agent and makes nothing', async () => {
      const { call, schedules, jobs } = await world()
      schedules.validate.mockImplementation(() => { throw new Error('The model is hidden') })
      expect(refusalOf(await call('schedule_create', CREATE))).toMatchObject({ message: 'The model is hidden' })
      expect(jobs.listJobs()).toEqual([])
    })

    it('uses the model the profile resolved', async () => {
      const { call, schedules, result, stored } = await world()
      schedules.validate.mockImplementation(() => ({ selection: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' } as never }))
      const { job } = await result(call('schedule_create', { ...CREATE, selection: { instanceId: 'claude', model: 'sonnet' } }))
      expect(stored(job.id).selection).toEqual({ instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    })
  })

  describe('bounds on cost and lifetime', () => {
    it('a job ends after the default lifetime unless a person extends it', async () => {
      const { create, stored } = await world()
      const before = Date.now()
      const job = await create()
      const ends = Date.parse(stored(job.id).expiresAt!)
      expect(ends).toBeGreaterThanOrEqual(before + LIFETIME_DAYS * DAY)
      expect(ends).toBeLessThanOrEqual(Date.now() + LIFETIME_DAYS * DAY)
    })

    it('an agent may give a job an earlier end, never one past the lifetime, and never removes it', async () => {
      const { call, create, stored, jobs } = await world()
      const soon = new Date(Date.now() + DAY).toISOString()
      const job = await create({ expiresAt: soon })
      expect(stored(job.id).expiresAt).toBe(soon)
      expect(await call('schedule_create', { ...CREATE, name: 'Too long', expiresAt: new Date(Date.now() + (LIFETIME_DAYS + 1) * DAY).toISOString() })).toMatchObject({ isError: true, text: expect.stringContaining('only a person extends') })
      expect(jobs.listJobs()).toHaveLength(1)
      // A change may bring it forward, never push it back past the end it has, or remove it.
      const sooner = new Date(Date.now() + DAY / 2).toISOString()
      expect((await call('schedule_update', { jobId: job.id, expiresAt: sooner })).isError).toBeUndefined()
      expect(stored(job.id).expiresAt).toBe(sooner)
      expect(await call('schedule_update', { jobId: job.id, expiresAt: soon })).toMatchObject({ isError: true, text: expect.stringContaining('only a person extends') })
      expect(await call('schedule_update', { jobId: job.id, expiresAt: null })).toMatchObject({ isError: true })
      expect(await call('schedule_update', { jobId: job.id, expiresAt: new Date(Date.now() - DAY).toISOString() })).toMatchObject({ isError: true, text: expect.stringContaining('future') })
      expect(stored(job.id).expiresAt).toBe(sooner)
    })

    it('refuses the eleventh active job of the profile, however many runs, threads and restarts made them', async () => {
      const { call, create, otherJob, jobs } = await world()
      // Jobs other threads' agents made count too; a person's do not.
      for (let made = 0; made < 4; made += 1) otherJob({ name: `Other ${made}` })
      jobs.createJob({ name: 'A person\'s', prompt: 'x', schedule: { kind: 'manual' } })
      for (let made = 0; made < MAX_ACTIVE - 4; made += 1) await create({ name: `Mine ${made}` })
      const refused = await call('schedule_create', { ...CREATE, name: 'One too many' })
      expect(refused).toMatchObject({ isError: true, text: expect.stringContaining(`the limit is ${MAX_ACTIVE}`) })
      expect(jobs.listJobs().filter((job) => job.createdBy)).toHaveLength(MAX_ACTIVE)
      // A restart (a new store over the same files) and a new run change nothing: the count is the saved jobs.
      const reopened = new ScheduledJobStore(MousseConfigStore.load(home!))
      expect(reopened.listJobs().filter((job) => job.createdBy)).toHaveLength(MAX_ACTIVE)
      expect((await call('schedule_create', { ...CREATE, name: 'Still too many' })).isError).toBe(true)
    })

    it('paused and ended jobs do not count, so pausing one makes room, and resuming one needs room', async () => {
      const { call, create, jobs } = await world()
      const ids: string[] = []
      for (let made = 0; made < MAX_ACTIVE; made += 1) ids.push((await create({ name: `Job ${made}` })).id)
      expect((await call('schedule_create', { ...CREATE, name: 'Over' })).isError).toBe(true)
      await call('schedule_pause', { jobId: ids[0] })
      jobs.updateJob(ids[1], { state: 'completed', nextRunAt: null })
      expect((await call('schedule_create', { ...CREATE, name: 'Room 1' })).isError).toBeUndefined()
      expect((await call('schedule_create', { ...CREATE, name: 'Room 2' })).isError).toBeUndefined()
      expect((await call('schedule_create', { ...CREATE, name: 'Over again' })).isError).toBe(true)
      expect(await call('schedule_update', { jobId: ids[0], enabled: true })).toMatchObject({ isError: true, text: expect.stringContaining(`the limit is ${MAX_ACTIVE}`) })
    })

    it('a retry with the same clientRequestId returns the first job, makes no other, even at the cap', async () => {
      const { call, create, jobs, result } = await world()
      const first = (await result(call('schedule_create', { ...CREATE, clientRequestId: 'req-1' }))).job
      for (let made = 1; made < MAX_ACTIVE; made += 1) await create({ name: `Job ${made}` })
      expect((await call('schedule_create', { ...CREATE, name: 'Over' })).isError).toBe(true)
      const retry = await result(call('schedule_create', { ...CREATE, clientRequestId: 'req-1' }))
      expect(retry).toMatchObject({ replayed: true, job: { id: first.id } })
      expect(jobs.listJobs()).toHaveLength(MAX_ACTIVE)
    })

    it('a key is the caller thread\'s own: another thread\'s same key makes its own job', async () => {
      const { call, jobs, result, create } = await world()
      const mine = await create({ clientRequestId: 'same' })
      const other = jobs.createJob({ name: 'Other', prompt: 'x', schedule: { kind: 'manual' }, createdBy: { threadId: 'other-thread', runId: 'r', requestId: 'schedule_create:other-thread:same' } })
      const again = (await result(call('schedule_create', { ...CREATE, clientRequestId: 'same' }))).job
      expect(again.id).toBe(mine.id)
      expect(again.id).not.toBe(other.id)
    })

    it('an agent may lengthen or remove a job\'s number of runs', async () => {
      const { call, create, stored } = await world()
      const job = await create({ repeat: { times: 5 } })
      expect((await call('schedule_update', { jobId: job.id, repeat: { times: 9 } })).isError).toBeUndefined()
      expect(stored(job.id).repeat?.times).toBe(9)
      expect((await call('schedule_update', { jobId: job.id, repeat: null })).isError).toBeUndefined()
      expect(stored(job.id).repeat).toBeUndefined()
    })
  })

  describe('the limits are settings a person changes', () => {
    const toolOf = (registry: Awaited<ReturnType<typeof world>>['registry'], name: string) => registry.listForThread('caller').find((tool) => tool.name === name)!
    const scheduleOf = (tool: { inputSchema: unknown }) => (tool.inputSchema as { properties: { schedule: { properties: { minutes: { minimum: number } }; description: string } } }).properties.schedule

    it('enforces a changed number of active jobs at the next create, without a restart', async () => {
      const { call, create, state, jobs } = await world()
      state.jobLimits.maxActive = 2
      await create({ name: 'One' })
      await create({ name: 'Two' })
      expect(await call('schedule_create', { ...CREATE, name: 'Three' })).toMatchObject({ isError: true, text: expect.stringContaining('the limit is 2') })
      state.jobLimits.maxActive = 3
      expect((await call('schedule_create', { ...CREATE, name: 'Three' })).isError).toBeUndefined()
      // A lower limit leaves the jobs that exist alone (none paused or removed) and only refuses the next one.
      state.jobLimits.maxActive = 1
      expect(jobs.listJobs()).toHaveLength(3)
      expect(jobs.listJobs().every((job) => job.enabled && job.state !== 'paused')).toBe(true)
      expect(await call('schedule_create', { ...CREATE, name: 'Four' })).toMatchObject({ isError: true, text: expect.stringContaining('the limit is 1') })
      expect(jobs.listJobs()).toHaveLength(3)
    })

    it('enforces a changed shortest interval on creates and on schedule changes, and the tool text follows it', async () => {
      const { call, create, state, registry, stored } = await world()
      state.jobLimits.minIntervalMinutes = 60
      expect(await call('schedule_create', { ...CREATE, schedule: { kind: 'interval', minutes: 30 } })).toMatchObject({ isError: true, text: expect.stringContaining('less than 60 minutes') })
      expect(await call('schedule_create', { ...CREATE, schedule: { kind: 'cron', expr: '0,30 * * * *' } })).toMatchObject({ isError: true, text: expect.stringContaining('at least 60 apart') })
      expect(toolOf(registry, 'schedule_create').description).toContain('an interval under 60 minutes')
      expect(scheduleOf(toolOf(registry, 'schedule_create')).properties.minutes.minimum).toBe(60)
      expect(scheduleOf(toolOf(registry, 'schedule_update')).properties.minutes.minimum).toBe(60)
      const job = await create({ schedule: { kind: 'interval', minutes: 60 } })
      expect(await call('schedule_update', { jobId: job.id, schedule: { kind: 'interval', minutes: 45 } })).toMatchObject({ isError: true, text: expect.stringContaining('less than 60 minutes') })
      expect(stored(job.id).schedule).toEqual({ kind: 'interval', minutes: 60 })
      // Lower, and the same call is allowed.
      state.jobLimits.minIntervalMinutes = 5
      expect((await call('schedule_update', { jobId: job.id, schedule: { kind: 'interval', minutes: 5 } })).isError).toBeUndefined()
      expect(toolOf(registry, 'schedule_create').description).toContain('an interval under 5 minutes')
    })

    it('above an hour, a cron expression must keep its runs that far apart by its hours too', async () => {
      const { call, state } = await world()
      state.jobLimits.minIntervalMinutes = 120
      expect(await call('schedule_create', { ...CREATE, schedule: { kind: 'cron', expr: '0 * * * *' } })).toMatchObject({ isError: true, text: expect.stringContaining('every 60') })
      expect(await call('schedule_create', { ...CREATE, schedule: { kind: 'cron', expr: '0 8,9 * * *' } })).toMatchObject({ isError: true, text: expect.stringContaining('every 60') })
      expect((await call('schedule_create', { ...CREATE, schedule: { kind: 'cron', expr: '0 */2 * * *' } })).isError).toBeUndefined()
      expect((await call('schedule_create', { ...CREATE, schedule: { kind: 'cron', expr: '30 9 * * 1-5' } })).isError).toBeUndefined()
    })

    it('gives a new job the changed lifetime, and leaves the end of a job that exists alone', async () => {
      const { create, state, stored, jobs } = await world()
      const first = await create({ name: 'Before' })
      const firstEnds = stored(first.id).expiresAt
      state.jobLimits.lifetimeDays = 30
      const before = Date.now()
      const second = await create({ name: 'After' })
      const ends = Date.parse(stored(second.id).expiresAt!)
      expect(ends).toBeGreaterThanOrEqual(before + 30 * DAY)
      expect(ends).toBeLessThanOrEqual(Date.now() + 30 * DAY)
      expect(stored(first.id).expiresAt).toBe(firstEnds)
      expect(jobs.getJob(first.id)!.expiresAt).toBe(firstEnds)
    })

    it('the description of schedule_create states the limits as they are now', async () => {
      const { registry, state } = await world()
      const text = () => toolOf(registry, 'schedule_create').description
      expect(text()).toContain(`${MAX_ACTIVE} active jobs`)
      expect(text()).toContain(`${LIFETIME_DAYS} days after it is made`)
      state.jobLimits = { maxActive: 3, minIntervalMinutes: 90, lifetimeDays: 14 }
      expect(text()).toContain('3 active jobs')
      expect(text()).toContain('14 days after it is made')
      expect(text()).toContain('an interval under 90 minutes')
    })

    it('an agent cannot change them: no tool takes them, and a call that names one is refused and changes nothing', async () => {
      const { call, create, state, registry, schedules } = await world()
      const job = await create()
      const before = { ...state.jobLimits }
      for (const key of ['agentJobMaxActive', 'agentJobMinIntervalMinutes', 'agentJobLifetimeDays', 'maxActive', 'minIntervalMinutes', 'lifetimeDays', 'limits', 'scheduled']) {
        expect((await call('schedule_create', { ...CREATE, name: `Sneaky ${key}`, [key]: 1000 })).isError, key).toBe(true)
        expect((await call('schedule_update', { jobId: job.id, [key]: 1000 })).isError, key).toBe(true)
      }
      expect(state.jobLimits).toEqual(before)
      // The host's limits are read only, and no registered tool has a field for them.
      expect(schedules.jobLimits).toHaveBeenCalled()
      const names = registry.list().map((tool) => tool.name)
      expect(names.filter((name) => /setting|config/i.test(name))).toEqual([])
      const fields = JSON.stringify(registry.list().map((tool) => tool.inputSchema))
      expect(fields).not.toMatch(/agentJob(MaxActive|MinIntervalMinutes|LifetimeDays)/)
    })
  })

  describe('an agent sees and changes every job of the profile', () => {
    it('lists a person\'s jobs and other agents\' with its own, saying who made each', async () => {
      const { call, result, personJob, otherJob, create } = await world()
      const mine = await create()
      const theirs = personJob({ name: 'In p1', projectId: 'p1' })
      const other = otherJob({ name: 'Other agent, p1', projectId: 'p1' })
      const listed = (await result(call('schedule_list'))).jobs as Array<Record<string, unknown>>
      expect(listed.map((job) => job.id).sort()).toEqual([mine.id, theirs.id, other.id].sort())
      expect(listed.find((job) => job.id === theirs.id)).toMatchObject({ createdByAgent: false, createdByYou: false })
      expect(listed.find((job) => job.id === other.id)).toMatchObject({ createdByAgent: true, createdByYou: false, createdByThread: 'second' })
    })

    it('changes, pauses, resumes, starts and removes a person\'s job, and records it', async () => {
      const { call, personJob, stored, jobs, recordAgentAction, woke } = await world()
      const theirs = personJob({ projectId: 'p1' })
      expect((await call('schedule_update', { jobId: theirs.id, prompt: 'Rewritten', schedule: { kind: 'interval', minutes: 60 } })).isError).toBeUndefined()
      expect(stored(theirs.id)).toMatchObject({ prompt: 'Rewritten', schedule: { kind: 'interval', minutes: 60 }, permissionCeiling: 'full' })
      expect((await call('schedule_pause', { jobId: theirs.id })).isError).toBeUndefined()
      expect(stored(theirs.id)).toMatchObject({ state: 'paused' })
      expect((await call('schedule_update', { jobId: theirs.id, enabled: true })).isError).toBeUndefined()
      expect(stored(theirs.id)).toMatchObject({ enabled: true, state: 'scheduled' })
      expect((await call('schedule_run', { jobId: theirs.id })).isError).toBeUndefined()
      expect(woke).toHaveBeenCalledTimes(1)
      expect((await call('schedule_delete', { jobId: theirs.id })).isError).toBeUndefined()
      expect(jobs.getJob(theirs.id)).toBeUndefined()
      expect(recordAgentAction.mock.calls.map((entry) => entry[2])).toEqual(['scheduled_job_updated', 'scheduled_job_paused', 'scheduled_job_updated', 'scheduled_job_run', 'scheduled_job_deleted'])
    })

    it('a change to another agent\'s job shows in the thread that made it too', async () => {
      const { call, otherJob, recordAgentAction } = await world()
      const other = otherJob({ projectId: 'p1' })
      await call('schedule_update', { jobId: other.id, name: 'Renamed' })
      expect(recordAgentAction.mock.calls.map(([target, , action]) => [target.threadId, action])).toEqual([
        ['caller', 'scheduled_job_updated'],
        ['second', 'scheduled_job_updated']
      ])
    })

    it('a job that does not exist is refused', async () => {
      const { call, denied, schedules } = await world()
      for (const name of ['schedule_update', 'schedule_pause', 'schedule_run', 'schedule_delete']) {
        expect((await denied(call(name, { jobId: 'no-such-job', name: 'x' })))!.code, name).toBe('mousse_scope_denied')
      }
      expect(schedules.update).not.toHaveBeenCalled()
    })

    it('shows when a job ends and why it is paused', async () => {
      const { call, result, create, jobs } = await world()
      const job = await create()
      await call('schedule_pause', { jobId: job.id, reason: 'not needed' })
      jobs.updateJob(job.id, { runHistory: [1, 2, 3, 4].map((n) => ({ runAt: `2026-10-27T0${n}:00:00.000Z`, status: 'ok' as const, output: 'long output' })) })
      const { jobs: listed } = await result(call('schedule_list'))
      expect(listed[0]).toMatchObject({ createdByAgent: true, createdByYou: true, expiresAt: expect.any(String), pausedReason: 'Paused by an agent: not needed' })
      expect(listed[0].recentRuns.map((run: { runAt: string }) => run.runAt)).toEqual(['2026-10-27T04:00:00.000Z', '2026-10-27T03:00:00.000Z', '2026-10-27T02:00:00.000Z'])
      expect(JSON.stringify(listed)).not.toContain('long output')
    })
  })

  describe('the private line', () => {
    it('a shared thread\'s agent never sees or binds a private thread\'s job; a private thread\'s agent never changes a shared one', async () => {
      const w = await world()
      w.threads.set('hidden', thread('hidden', { localOnly: true }))
      const privateJob = w.personJob({ threadId: 'hidden' })
      const sharedJob = w.personJob({ projectId: 'p1' })
      const ids = async () => (await w.result(w.call('schedule_list'))).jobs.map((job: { id: string }) => job.id)
      expect(await ids()).toEqual([sharedJob.id])
      expect((await w.denied(w.call('schedule_pause', { jobId: privateJob.id })))!.code).toBe('mousse_scope_denied')
      expect(await w.call('schedule_create', { ...CREATE, threadId: 'hidden' })).toMatchObject({ isError: true, text: expect.stringContaining('was not found') })
      // From the private thread: it sees both, changes only the private one, and binds nothing to a shared thread.
      const asHidden = await w.liveCaller('hidden')
      expect(JSON.parse((await asHidden('schedule_list')).text).jobs.map((job: { id: string }) => job.id).sort()).toEqual([privateJob.id, sharedJob.id].sort())
      expect((await w.denied(asHidden('schedule_pause', { jobId: sharedJob.id })))!.message).toMatch(/private thread/)
      expect((await asHidden('schedule_pause', { jobId: privateJob.id })).isError).toBeUndefined()
      expect((await w.denied(asHidden('schedule_create', { ...CREATE, threadId: 'caller' })))!.message).toMatch(/private thread/)
    })

    it('a private thread\'s job runs in a private thread, never in new threads other devices see (issue #672)', async () => {
      const w = await world()
      w.threads.set('caller', thread('caller', { localOnly: true }))
      const refused = await w.call('schedule_create', CREATE)
      expect(refused.isError).toBe(true)
      expect(refused.text).toMatch(/private thread/)
      const bound = await w.create({ threadId: 'caller' })
      expect(w.stored(bound.id).threadId).toBe('caller')
      const unbound = await w.call('schedule_update', { jobId: bound.id, threadId: null })
      expect(unbound.isError).toBe(true)
      expect(unbound.text).toMatch(/private thread/)
    })
  })

  describe('every change an agent makes is recorded', () => {
    it('records a creation, a change, a pause and a run as agent actions on the caller\'s thread, with the call as the actor', async () => {
      const { call, create, recordAgentAction, callerRun } = await world()
      const job = await create({ schedule: { kind: 'manual' } })
      await call('schedule_update', { jobId: job.id, prompt: 'Better' }, { toolCallId: 'mcp:u1' })
      await call('schedule_run', { jobId: job.id })
      await call('schedule_pause', { jobId: job.id })
      expect(recordAgentAction.mock.calls.map((entry) => entry[2])).toEqual(['scheduled_job_created', 'scheduled_job_updated', 'scheduled_job_run', 'scheduled_job_paused'])
      expect(recordAgentAction).toHaveBeenNthCalledWith(2, { threadId: 'caller', runId: callerRun.runId }, expect.objectContaining({ kind: 'agent', threadId: 'caller', runId: callerRun.runId, toolCallId: 'mcp:u1' }), 'scheduled_job_updated', expect.objectContaining({ jobId: job.id, summary: expect.stringContaining('prompt') }))
    })

    it('records nothing for a call that was refused', async () => {
      const { call, create, recordAgentAction } = await world()
      const job = await create()
      recordAgentAction.mockClear()
      await call('schedule_update', { jobId: job.id, schedule: { kind: 'interval', minutes: 1 } }).catch(() => undefined)
      await call('schedule_update', { jobId: 'nope', name: 'x' }).catch(() => undefined)
      expect(recordAgentAction).not.toHaveBeenCalled()
    })

    it('a record that cannot be written does not undo the change', async () => {
      const { call, create, recordAgentAction, stored } = await world()
      recordAgentAction.mockImplementation(() => { throw new Error('events are read-only') })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const job = await create()
      expect(stored(job.id)).toBeDefined()
      await call('schedule_update', { jobId: job.id, name: 'Renamed' })
      expect(stored(job.id).name).toBe('Renamed')
      warn.mockRestore()
    })
  })

  describe('schedule_update', () => {
    it('changes only what it is given', async () => {
      const { call, create, stored } = await world()
      const job = await create({ workspace: { kind: 'newWorktree' } })
      const before = stored(job.id)
      await call('schedule_update', { jobId: job.id, prompt: ' A better prompt ', schedule: { kind: 'interval', minutes: 60 } })
      expect(stored(job.id)).toMatchObject({ name: before.name, workspace: { kind: 'newWorktree' }, projectId: 'p1', prompt: 'A better prompt', schedule: { kind: 'interval', minutes: 60 }, createdBy: before.createdBy, expiresAt: before.expiresAt })
    })

    it('null puts a field back to its default', async () => {
      const { call, create, stored } = await world()
      const job = await create({ workspace: { kind: 'newWorktree' } })
      await call('schedule_update', { jobId: job.id, workspace: null })
      expect(stored(job.id).workspace).toBeUndefined()
    })

    it('rebinds a job to any thread and takes that thread\'s project, and frees it with null', async () => {
      const { call, create, stored } = await world()
      const job = await create()
      await call('schedule_update', { jobId: job.id, threadId: 'elsewhere' })
      expect(stored(job.id)).toMatchObject({ threadId: 'elsewhere', projectId: 'p2' })
      await call('schedule_update', { jobId: job.id, threadId: null })
      expect(stored(job.id)).toMatchObject({ projectId: 'p2' })
      expect(stored(job.id).threadId).toBeUndefined()
    })

    it.each([
      ['a one-minute interval', { schedule: { kind: 'interval', minutes: 1 } }, /less than 15 minutes/],
      ['every minute in cron', { schedule: { kind: 'cron', expr: '* * * * *' } }, /fixed list/],
      ['an access cap', { accessCap: 'manage' }, /access/],
      ['a permission ceiling', { permissionCeiling: 'full' }, /set by Mousse/],
      ['a webhook trigger', { trigger: {} }, /webhook/],
      ['a project that does not exist', { projectId: 'p9' }, /no project p9/],
      ['nothing', {}, /at least one field/]
    ])('refuses %s, and changes nothing', async (_name, patch, message) => {
      const { call, create, schedules, stored } = await world()
      const job = await create()
      const before = stored(job.id)
      const outcome = await call('schedule_update', { jobId: job.id, ...patch })
      expect(outcome).toMatchObject({ isError: true, text: expect.stringMatching(message) })
      expect(schedules.update).not.toHaveBeenCalled()
      expect(stored(job.id)).toEqual(before)
    })

    it('changes a workflow prompt and a worktree as any other field', async () => {
      const { call, create, stored, schedules } = await world()
      const job = await create({ schedule: { kind: 'manual' } })
      expect((await call('schedule_update', { jobId: job.id, prompt: '/deploy production' })).isError).toBeUndefined()
      expect((await call('schedule_update', { jobId: job.id, schedule: { kind: 'interval', minutes: 15 } })).isError).toBeUndefined()
      schedules.validate.mockImplementation(() => ({ threadId: 'second' }))
      expect((await call('schedule_update', { jobId: job.id, workspace: { kind: 'worktree', path: '/work/wt' } })).isError).toBeUndefined()
      expect(stored(job.id)).toMatchObject({ prompt: '/deploy production', threadId: 'second', workspace: { kind: 'worktree', path: '/work/wt' } })
    })

    it('validates the job as it would be after the change', async () => {
      const { call, create, schedules } = await world()
      const job = await create()
      await call('schedule_update', { jobId: job.id, workspace: { kind: 'newWorktree' } })
      expect(schedules.validate).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: { kind: 'newWorktree' }, projectId: 'p1' }))
      schedules.validate.mockImplementation(() => { throw new Error('This project cannot make worktrees') })
      const outcome = await call('schedule_update', { jobId: job.id, workspace: { kind: 'newWorktree' } })
      expect(outcome).toMatchObject({ isError: true, text: expect.stringContaining('cannot make worktrees') })
    })
  })

  describe('an agent can never raise a job\'s ceiling', () => {
    it('keeps the narrower limits of a job when a wider caller changes what it does', async () => {
      const { call, create, state, stored } = await world()
      state.limits = { permissionCeiling: 'ask' }
      const job = await create()
      state.limits = { permissionCeiling: 'full' }
      await call('schedule_update', { jobId: job.id, prompt: 'Do something else' })
      expect(stored(job.id)).toMatchObject({ permissionCeiling: 'ask' })
    })

    it('brings the limits of a job down to a narrower caller', async () => {
      const { call, create, state, stored } = await world()
      const job = await create()
      expect(stored(job.id)).toMatchObject({ permissionCeiling: 'full' })
      state.limits = { permissionCeiling: 'accept_edits' }
      await call('schedule_update', { jobId: job.id, schedule: { kind: 'interval', minutes: 60 } })
      expect(stored(job.id)).toMatchObject({ permissionCeiling: 'accept_edits' })
      state.limits = { permissionCeiling: 'full' }
      await call('schedule_update', { jobId: job.id, prompt: 'again' })
      expect(stored(job.id)).toMatchObject({ permissionCeiling: 'accept_edits' })
    })

    it('sets a permission mode up to the job\'s ceiling and the caller\'s, never above', async () => {
      const { call, create, state, stored } = await world()
      state.limits = { permissionCeiling: 'accept_edits' }
      const job = await create({ permissionMode: 'ask' })
      expect((await call('schedule_update', { jobId: job.id, permissionMode: 'accept_edits' })).isError).toBeUndefined()
      expect(stored(job.id)).toMatchObject({ permissionMode: 'accept_edits', permissionCeiling: 'accept_edits' })
      state.limits = { permissionCeiling: 'full' }
      expect(await call('schedule_update', { jobId: job.id, permissionMode: 'full' })).toMatchObject({ isError: true, text: expect.stringContaining('wider than') })
      expect(stored(job.id)).toMatchObject({ permissionMode: 'accept_edits', permissionCeiling: 'accept_edits' })
    })

    it('a change of the name alone leaves the limits as they were', async () => {
      const { call, create, state, stored } = await world()
      const job = await create()
      state.limits = { permissionCeiling: 'ask' }
      await call('schedule_update', { jobId: job.id, name: 'Renamed' })
      expect(stored(job.id)).toMatchObject({ name: 'Renamed', permissionCeiling: 'full' })
    })
  })

  describe('schedule_pause and resuming', () => {
    it('pauses a job, says an agent did, and resumes it with enabled: true', async () => {
      const { call, create, stored, schedules } = await world()
      const job = await create()
      const outcome = await call('schedule_pause', { jobId: job.id, reason: 'The report is not needed this week' })
      expect(JSON.parse(outcome.text).job).toMatchObject({ enabled: false, state: 'paused' })
      expect(stored(job.id)).toMatchObject({ enabled: false, state: 'paused', pausedReason: 'Paused by an agent: The report is not needed this week' })
      expect(schedules.pause).toHaveBeenCalledTimes(1)
      expect((await call('schedule_update', { jobId: job.id, enabled: true })).isError).toBeUndefined()
      expect(stored(job.id)).toMatchObject({ enabled: true, state: 'scheduled' })
      expect((await call('schedule_update', { jobId: job.id, enabled: false })).isError).toBeUndefined()
      expect(stored(job.id)).toMatchObject({ enabled: false, state: 'paused' })
    })

    it('pauses with a plain reason when none is given', async () => {
      const { call, create, stored } = await world()
      const job = await create()
      await call('schedule_pause', { jobId: job.id })
      expect(stored(job.id).pausedReason).toBe('Paused by an agent')
    })

    it('schedule_run resumes a paused job and starts it', async () => {
      const { call, create, stored, woke } = await world()
      const job = await create({ schedule: { kind: 'manual' } })
      await call('schedule_pause', { jobId: job.id })
      expect(JSON.parse((await call('schedule_run', { jobId: job.id })).text)).toMatchObject({ started: true })
      expect(stored(job.id).enabled).toBe(true)
      expect(woke).toHaveBeenCalledTimes(1)
    })
  })

  describe('schedule_run', () => {
    it('makes the job due now and wakes the scheduler, from a run no person started too', async () => {
      const { call, create, stored, schedules, woke } = await world()
      const job = await create({ schedule: { kind: 'manual' } })
      expect(stored(job.id).nextRunAt).toBeNull()
      const before = Date.now()
      const outcome = await call('schedule_run', { jobId: job.id })
      expect(JSON.parse(outcome.text)).toMatchObject({ started: true, job: { id: job.id } })
      expect(Date.parse(stored(job.id).nextRunAt!)).toBeGreaterThanOrEqual(before)
      expect(schedules.trigger).toHaveBeenCalledWith(job.id)
      expect(woke).toHaveBeenCalledTimes(1)
    })

    it('is refused, as Run now is, while the job is running, has a claim, or has a run in progress or waiting in a queue', async () => {
      const { call, create, jobs, woke, schedules } = await world()
      const job = await create({ schedule: { kind: 'manual' } })
      const claim = { pid: 1, processInstanceId: 'x', token: 't', claimedAt: NOW, heartbeatAt: NOW, occurrenceKey: 'k' }
      const cases: Array<[Partial<ScheduledJob>, RegExp]> = [
        [{ state: 'running' }, /already running/],
        [{ state: 'scheduled', runClaim: claim }, /already running/],
        [{ runClaim: undefined, pendingOccurrence: { occurrenceKey: 'k', threadId: 't', runId: 'r', state: 'running' } }, /in progress/],
        [{ pendingOccurrence: { occurrenceKey: 'k', threadId: 't', runId: 'r', queueItemId: 'q', state: 'queued' } }, /waiting in the queue/]
      ]
      for (const [patch, message] of cases) {
        jobs.updateJob(job.id, { state: 'scheduled', runClaim: undefined, pendingOccurrence: undefined })
        jobs.updateJob(job.id, patch)
        const outcome = await call('schedule_run', { jobId: job.id })
        expect(outcome, JSON.stringify(patch)).toMatchObject({ isError: true, text: expect.stringMatching(message) })
      }
      expect(schedules.trigger).not.toHaveBeenCalled()
      expect(woke).not.toHaveBeenCalled()
    })

    it('says the same words as the protocol\'s Run now', async () => {
      const { call, create, jobs } = await world()
      const job = await create({ schedule: { kind: 'manual' } })
      jobs.updateJob(job.id, { pendingOccurrence: { occurrenceKey: 'k', threadId: 't', runId: 'r', state: 'queued' } })
      const { runNowRefusal } = await import('../../src/mms/scheduled/runNowRefusal')
      expect(refusalOf(await call('schedule_run', { jobId: job.id }))?.message).toBe(runNowRefusal(jobs.getJob(job.id)!))
    })

    it('never brings back a one-time job that ran, or a job that ran out of time', async () => {
      const { call, create, jobs, stored, schedules, woke } = await world()
      const once = await create({ schedule: { kind: 'once', runAt: new Date(Date.now() + 3_600_000).toISOString() } })
      jobs.updateJob(once.id, { state: 'completed', nextRunAt: null, lastRunAt: NOW })
      const expired = await create({ name: 'Expired', schedule: { kind: 'manual' } })
      jobs.updateJob(expired.id, { expiresAt: new Date(Date.now() - 1000).toISOString() })
      for (const id of [once.id, expired.id]) expect(await call('schedule_run', { jobId: id }), id).toMatchObject({ isError: true, text: expect.stringContaining('has ended') })
      expect(stored(once.id).state).toBe('completed')
      expect(schedules.trigger).not.toHaveBeenCalled()
      expect(woke).not.toHaveBeenCalled()
    })
  })

  describe('schedule_delete', () => {
    const ids = async (w: Awaited<ReturnType<typeof world>>) => (await w.result(w.call('schedule_list'))).jobs.map((entry: { id: string }) => entry.id)

    it('removes a job: it leaves the store and the list, and the thread records it with the job\'s name', async () => {
      const w = await world()
      const job = await w.create({ name: 'Watch the build' })
      const kept = await w.create({ name: 'Keep me' })
      const removed = await w.result(w.call('schedule_delete', { jobId: job.id }))
      expect(removed).toMatchObject({ removed: true, job: { id: job.id, name: 'Watch the build' } })
      expect(w.jobs.getJob(job.id)).toBeUndefined()
      expect(await ids(w)).toEqual([kept.id])
      const [target, actor, action, details] = w.recordAgentAction.mock.calls.at(-1)!
      expect(target).toMatchObject({ threadId: 'caller' })
      expect(actor).toMatchObject({ kind: 'agent', threadId: 'caller' })
      expect(action).toBe('scheduled_job_deleted')
      expect(details).toMatchObject({ jobId: job.id, jobName: 'Watch the build', summary: expect.stringContaining('Watch the build') })
    })

    it('a job a subagent made is removed by its parent, and both threads record that', async () => {
      const w = await world()
      const child = await w.fx.delegate(w.callerRun.runId, 'call-a')
      w.threads.set(child.childThreadId, thread(child.childThreadId))
      const made = w.jobs.createJob({ ...CREATE, schedule: { kind: 'manual' }, createdBy: { threadId: child.childThreadId, runId: child.childRunId } })
      w.recordAgentAction.mockClear()
      expect((await w.result(w.call('schedule_delete', { jobId: made.id }))).removed).toBe(true)
      expect(w.jobs.getJob(made.id)).toBeUndefined()
      expect(w.recordAgentAction.mock.calls.map(([target, , action]) => [target.threadId, action])).toEqual([
        ['caller', 'scheduled_job_deleted'],
        [child.childThreadId, 'scheduled_job_deleted']
      ])
    })

    it('a repeat, a retry with the same clientRequestId and a job someone removed in between say it is gone, and change nothing else', async () => {
      const w = await world()
      const job = await w.create({ name: 'Once' })
      const other = await w.create({ name: 'Other' })
      expect((await w.result(w.call('schedule_delete', { jobId: job.id, clientRequestId: 'del-1' }))).removed).toBe(true)
      const records = w.recordAgentAction.mock.calls.length
      expect(await w.result(w.call('schedule_delete', { jobId: job.id, clientRequestId: 'del-1' }))).toMatchObject({ removed: true, alreadyRemoved: true, replayed: true, job: { id: job.id, name: 'Once' } })
      expect(await w.result(w.call('schedule_delete', { jobId: job.id }))).toMatchObject({ removed: true, alreadyRemoved: true, job: { id: job.id, name: 'Once' } })
      // The person deletes the other job while the agent's call is between its check and the removal.
      w.schedules.remove.mockImplementationOnce((id: string) => {
        w.jobs.deleteJob(id)
        return w.jobs.deleteJob(id)
      })
      expect(await w.result(w.call('schedule_delete', { jobId: other.id }))).toMatchObject({ removed: true, alreadyRemoved: true })
      expect(w.recordAgentAction.mock.calls.length).toBe(records)
      expect(w.jobs.listJobs()).toEqual([])
    })

    it('after a restart, a retried delete replays, and a stale retry of the create that made the job does not make it again', async () => {
      const w = await world()
      const job = await w.create({ name: 'Once', clientRequestId: 'make-1' })
      expect((await w.result(w.call('schedule_delete', { jobId: job.id, clientRequestId: 'del-1' }))).removed).toBe(true)
      // A restart: the tools are built again over the same run store, with nothing kept in memory.
      const restarted = appToolRegistry(w.fx.engine, w.host)
      restarted.turns.register(appTurn({ threadId: 'caller', runId: w.callerRun.runId }))
      const again = (name: string, args: Record<string, unknown>) => restarted.registry.call(name, args, restarted.request({ threadId: 'caller', runId: w.callerRun.runId }))
      const records = w.recordAgentAction.mock.calls.length
      expect(await w.result(again('schedule_delete', { jobId: job.id, clientRequestId: 'del-1' }))).toMatchObject({ removed: true, alreadyRemoved: true, replayed: true, job: { id: job.id, name: 'Once' } })
      expect(await w.result(again('schedule_delete', { jobId: job.id }))).toMatchObject({ removed: true, alreadyRemoved: true, job: { id: job.id } })
      expect(await w.result(again('schedule_create', { ...CREATE, name: 'Once', clientRequestId: 'make-1' }))).toMatchObject({ replayed: true, removed: true, job: { id: job.id, name: 'Once' } })
      expect(w.jobs.listJobs()).toEqual([])
      expect(w.recordAgentAction.mock.calls.length).toBe(records)
      // A new key makes a new job.
      expect((await w.result(again('schedule_create', { ...CREATE, name: 'Once', clientRequestId: 'make-2' }))).job.id).not.toBe(job.id)
    })

    it('says when a run of the job had started or waits in its thread\'s queue, since that run still finishes', async () => {
      const w = await world()
      const job = await w.create({ threadId: 'caller' })
      w.jobs.updateJob(job.id, { pendingOccurrence: { occurrenceKey: 'k', threadId: 'caller', runId: 'r', state: 'queued' } })
      expect((await w.result(w.call('schedule_delete', { jobId: job.id }))).runInProgress).toMatch(/still runs/)
      const idle = await w.create()
      expect((await w.result(w.call('schedule_delete', { jobId: idle.id }))).runInProgress).toBeUndefined()
    })
  })

  describe('the central check', () => {
    it('refuses a caller whose run is no longer the thread\'s active run, before any host call', async () => {
      const { call, fx: f, callerRun, schedules } = await world()
      f.finish(callerRun.runId)
      await expect(call('schedule_create', CREATE)).rejects.toMatchObject({ code: 'mousse_caller_not_live' })
      expect(schedules.create).not.toHaveBeenCalled()
    })

    it('a read-only subagent cannot call any of them', async () => {
      const { call, readOnly, schedules } = await world()
      readOnly.add('caller')
      for (const name of TOOLS) expect(await refusalIn(call(name, { ...CREATE, jobId: 'x' })), name).toMatchObject({ code: 'mousse_read_only' })
      expect(schedules.create).not.toHaveBeenCalled()
    })
  })
})
