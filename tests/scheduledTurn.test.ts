/**
 * Scheduled jobs run as turns: a real `OrchestratorService`, Run Engine, effect worker and scheduler
 * over a temporary profile and a real Git repository, with scripted adapters in place of providers.
 * A plain-prompt job is admitted like any send (`schedule:<job>:<occurrence>`), runs on its chosen thread or one
 * it makes with the job's model and workspace, and is held until its run is terminal.
 */
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutomationRuns } from '../src/mms/automations/AutomationRuns'
import { runAnswer } from '../src/mms/automations/runAnswer'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import type { HarnessDriver } from '../src/mms/harness/driver'
import { adapterDriver } from '../src/mms/run/testkit/harness'
import { Reconciler } from '../src/mms/run/Reconciler'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { openForPerson } from '../src/shared/automationInbox'
import { opensThreadEachRun } from '../src/shared/jobMode'
import type { PermissionMode } from '../src/shared/permissionMode'
import type { ScheduledJob, ScheduledJobRunRecord } from '../src/shared/types'
import { gitFoundationFixture } from './fixtures/gitFoundation'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../src/mms/harness/drivers/claudeCode/adapter'
import { CLAUDE, PI, ScriptedAdapter, claudeAdapter, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './run/phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

const CLAUDE_SELECTION = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' }
const PAST = '2026-01-01T00:00:00.000Z'
/** A claim owner that is gone: another pid and a process instance nobody runs. */
const DEAD_OWNER = { pid: 2_147_000_090, processInstanceId: 'dead-daemon' }
/**
 * A scheduled run's thread works on the project's own checkout unless its job asks for a new worktree
 * (`runIsolatedScheduledJob`). The cases about the mode a run gets are not about the
 * checkout, so their threads are bound to it and skip provisioning an owned worktree each.
 */
const ON_PRIMARY = { workspaceBinding: { policy: 'primary' as const } }

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('scheduled jobs run as turns', () => {
  let fx: ReturnType<typeof gitFoundationFixture>
  const worlds: World[] = []
  const gates: Array<{ resolve: () => void }> = []

  type World = Phase6Daemon & {
    jobs: ScheduledJobStore
    service: ScheduledJobService
    /** One scheduler tick; the runs it starts are not awaited. */
    tick: () => Promise<void>
  }

  beforeEach(() => {
    fx = gitFoundationFixture()
  })

  afterEach(async () => {
    for (const gate of gates.splice(0)) gate.resolve()
    for (const world of worlds.splice(0).reverse()) {
      world.service.stop()
      await world.stop().catch(() => undefined)
    }
    fx.dispose()
  })

  /** A scheduler over a real daemon, wired the way a profile wires it. */
  const boot = (adapters: ScriptedAdapter[], options: { pid?: number; start?: boolean; recover?: boolean; drivers?: HarnessDriver[] } = {}): World => {
    const daemon = phase6Daemon(fx.home, adapters, { pid: options.pid, ...(options.drivers ? { drivers: options.drivers } : {}) })
    const config = MousseConfigStore.loadProfile(fx.home)
    const jobs = new ScheduledJobStore(config)
    jobs.setRunProbe(daemon.orch.scheduledRunProbe())
    const service = new ScheduledJobService({ runIsolated: (prompt, ingress) => daemon.orch.runIsolatedScheduledJob(prompt, ingress) }, jobs, daemon.store, daemon.projects)
    daemon.orch.setScheduledHooks({
      onOccurrenceSettled: (event) => service.occurrenceSettled(event)
    })
    // The rest of boot recovery that a profile runs after the engine's own (the fixture runs the engine's).
    if (options.recover) {
      ;(daemon.orch as any).recoverQueuedRows()
      ;(daemon.orch as any).recoverOrphanedFollowUps()
    }
    if (options.start !== false) service.start()
    const world: World = { ...daemon, jobs, service, tick: () => (service as any).tick() as Promise<void> }
    worlds.push(world)
    return world
  }

  const gate = () => {
    const held = deferred()
    gates.push(held)
    return held
  }

  const projectOf = (w: World) => w.projects.openProject(fx.repo)

  const addJob = (w: World, extra: Partial<Parameters<ScheduledJobStore['createJob']>[0]> = {}): ScheduledJob =>
    w.jobs.createJob({ name: 'Report', prompt: 'write the report', schedule: { kind: 'manual' }, ...extra })

  /** Makes an interval job due now, as if its time had passed. */
  const makeDue = (w: World, job: ScheduledJob, at = PAST) => w.jobs.updateJob(job.id, { nextRunAt: at, state: 'scheduled' })

  /** Starts a manual job on the next tick. */
  const runNow = (w: World, job: ScheduledJob) => {
    w.jobs.triggerJob(job.id, 'local')
    return w.tick()
  }

  /** The job's latest run record once nothing holds it any more. */
  const finished = async (w: World, jobId: string): Promise<ScheduledJobRunRecord> => {
    await waitFor(() => {
      const job = w.jobs.getJob(jobId)
      return Boolean(job && job.state !== 'running' && !job.runClaim && !job.pendingOccurrence && job.runHistory?.length && job.runHistory.at(-1)!.status !== 'queued')
    }, 'the occurrence to finish')
    return w.jobs.getJob(jobId)!.runHistory!.at(-1)!
  }

  /** Runs a manual job and waits for that run to end; its record. */
  const runToEnd = async (w: World, job: ScheduledJob): Promise<ScheduledJobRunRecord> => {
    const before = w.jobs.getJob(job.id)!.runHistory?.length ?? 0
    await runNow(w, job)
    await waitFor(() => w.jobs.getJob(job.id)!.runHistory!.length > before, 'the run to start')
    return finished(w, job.id)
  }

  /** The thread is deleted: its folder and its place on record are gone. */
  const removeThread = (w: World, threadId: string) => {
    rmSync(w.store.getThreadDir(threadId), { recursive: true, force: true })
    ;(w.store as unknown as { invalidateListCache(): void }).invalidateListCache()
  }

  const madeThreads = (w: World, jobId: string) => w.store.listAllThreads().filter((thread) => thread.scheduledJobId === jobId)

  /** The claim of a job whose daemon died: a different pid and process instance. */
  const killOwner = (w: World, jobId: string) => {
    const claim = w.jobs.getJob(jobId)!.runClaim!
    w.jobs.updateJob(jobId, { runClaim: { ...claim, ...DEAD_OWNER } })
  }

  /** What `executeJob` does for a claimed job up to the runner's return, without finalizing the claim. */
  const startByHand = (w: World, job: ScheduledJob) => {
    const claim = job.runClaim!
    return w.orch.runIsolatedScheduledJob(job.prompt, {
      jobId: job.id,
      occurrenceAt: claim.occurrenceKey,
      occurrenceKey: claim.occurrenceKey,
      threadId: job.threadId,
      projectId: job.projectId,
      newThreadEachRun: opensThreadEachRun(job),
      ownThreadId: job.ownThreadId,
      jobName: job.name,
      selection: job.selection,
      mode: job.mode,
      permissionMode: job.permissionMode,
      workspace: job.workspace,
      claim: {},
      onThreadChosen: (threadId, keep) => { w.jobs.markClaimThread(job.id, claim.token, threadId, keep) },
      onAdmitted: (runId) => { w.jobs.markOccurrenceAdmitted(job.id, claim.token, runId) }
    })
  }

  describe('the job\'s model and workspace are the turn\'s', () => {
    it('runs a job saved with the retired Plan mode as any other job', async () => {
      const pi = piAdapter(() => 'done')
      const w = boot([pi])
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id })
      // As an older build saved it.
      const config = (w.jobs as unknown as { config: MousseConfigStore }).config
      config.updateScheduledSection({ jobs: config.getScheduledSection().jobs.map((definition) => ({ ...definition, mode: 'plan' })) as never })
      expect(w.jobs.getJob(job.id)).toMatchObject({ mode: 'plan' })

      await runNow(w, job)
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'ok' })
      expect(record).not.toHaveProperty('mode')
      const policy = w.engine.bindingForRun(record.runId!)?.policy
      expect(policy).toMatchObject({ origin: 'schedule' })
      expect(policy).not.toHaveProperty('mode')
    })
  })

  describe('a model or workspace that is gone fails the occurrence with a clear error and starts nothing', () => {
    it('fails a job whose project was removed, instead of running it without one', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id })
      w.projects.removeProject(project.id)

      await runNow(w, job)
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'error', error: expect.stringMatching(/project no longer exists/i) })
      expect(w.store.listAllThreads().filter((thread) => thread.scheduledJobId === job.id)).toHaveLength(0)
      expect(pi.turns).toHaveLength(0)
    })

    it('fails a run whose project folder is gone with what to do, before the agent starts (#2847)', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id, workspace: { kind: 'project' } })
      // The project's drive was unplugged: its folder is not there any more.
      const away = `${fx.repo}-unplugged`
      const setups: Array<{ ok: boolean; failure?: { reason: string; retryable: boolean } }> = []
      w.orch.on('workspace-setup', (event) => setups.push(event))
      renameSync(fx.repo, away)
      try {
        await runNow(w, job)
        const record = await finished(w, job.id)

        expect(record).toMatchObject({ status: 'error', error: expect.stringContaining(`This project's folder can't be found: ${project.path}.`) })
        expect(record.error).toMatch(/connect the drive/)
        expect(record.error).not.toMatch(/MCP|without saying why/)
        expect(pi.turns).toHaveLength(0)
        expect(w.engine.getRun(record.runId!)?.status).toBe('failed')
        // The thread is told why; the job's next run is its retry, so it keeps no copy of its own.
        expect(setups).toEqual([{ threadId: record.threadId, runId: record.runId, ok: false, failure: expect.objectContaining({ reason: expect.stringContaining("This project's folder can't be found"), retryable: false }) }])
      } finally {
        renameSync(away, fx.repo)
      }
    })

    it('leaves a person\'s message kept for Retry in place when a scheduled run on the thread also fails (#2847)', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      const project = projectOf(w)
      const thread = w.store.createThread('Bound', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, PI)
      const job = addJob(w, { threadId: thread.id, projectId: project.id })
      const threadDir = w.store.getThreadDir(thread.id)
      const away = `${fx.repo}-unplugged`
      renameSync(fx.repo, away)
      try {
        await w.orch.send({ content: 'mine', mode: 'agent' }, false, { threadId: thread.id, clientRequestId: 'person' }).catch(() => undefined)
        await runNow(w, job)
        expect(await finished(w, job.id)).toMatchObject({ status: 'error' })
      } finally {
        renameSync(away, fx.repo)
      }
      expect(w.store.getThread(thread.id)?.setupFailure).toMatchObject({ retryable: true })
      expect(existsSync(join(threadDir, 'setup-retry.json'))).toBe(true)
      expect(pi.turns).toHaveLength(0)

      // The folder is back and the job's next run succeeds: the person's message is still there for Retry.
      await runNow(w, job)
      expect(await finished(w, job.id)).toMatchObject({ status: 'ok' })
      expect(pi.turns).toHaveLength(1)
      expect(w.store.getThread(thread.id)?.setupFailure).toMatchObject({ retryable: true })
      expect(existsSync(join(threadDir, 'setup-retry.json'))).toBe(true)
    })

    it('fails a job whose existing worktree has no owner any more', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id, workspace: { kind: 'worktree', path: join(fx.root, 'gone-worktree') } })

      await runNow(w, job)
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'error', error: expect.stringMatching(/No thread owns a ready worktree/) })
      expect(pi.turns).toHaveLength(0)
    })

    it('fails a new-worktree job whose project stopped being a Git repository, instead of running on its checkout', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id, workspace: { kind: 'newWorktree' } })
      rmSync(join(fx.repo, '.git'), { recursive: true, force: true })

      await runNow(w, job)
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'error', error: expect.stringMatching(/new worktree.*Git repository/) })
      expect(madeThreads(w, job.id)).toHaveLength(0)
      expect(pi.turns).toHaveLength(0)
    })
  })

  describe('overlapping runs', () => {
    /** A bound thread running a turn that waits for `release`, with an interval job due on it. */
    const busyThread = async (w: World, pi: ScriptedAdapter, extra: Partial<Parameters<ScheduledJobStore['createJob']>[0]> = {}) => {
      const project = projectOf(w)
      const thread = w.store.createThread('Busy', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, PI)
      await w.orch.send('hold', false, { threadId: thread.id, clientRequestId: 'person-1', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the busy turn')
      const job = addJob(w, { threadId: thread.id, projectId: project.id, schedule: { kind: 'interval', minutes: 10 }, ...extra })
      makeDue(w, job)
      return { thread, job }
    }

    it('queues one item behind a busy thread, adds no second across further ticks, and runs it with the job\'s model once the thread is free', async () => {
      const release = gate()
      const pi = piAdapter(async (input) => {
        if (input.prompt.includes('hold')) await release.promise
        return `pi: ${input.prompt}`
      })
      const claude = claudeAdapter((input) => `claude: ${input.prompt}`)
      const w = boot([pi, claude])
      const { thread, job } = await busyThread(w, pi, { selection: CLAUDE_SELECTION })

      await w.tick()
      await waitFor(() => w.jobs.getJob(job.id)?.pendingOccurrence?.state === 'queued', 'the queued occurrence')
      const queue = w.engine.queue.list(thread.id)
      expect(queue).toHaveLength(1)
      expect(queue[0]).toMatchObject({
        source: 'schedule',
        runId: expect.any(String),
        origin: { kind: 'schedule', jobId: job.id, occurrenceKey: PAST, jobName: 'Report', selection: CLAUDE_SELECTION }
      })
      const held = w.jobs.getJob(job.id)!
      expect(held.runHistory).toEqual([expect.objectContaining({ status: 'queued', threadId: thread.id, runId: queue[0].runId, queueItemId: queue[0].id })])
      expect(held).toMatchObject({ state: 'scheduled', nextRunAt: PAST })

      for (let index = 0; index < 3; index += 1) await w.tick()
      expect(w.engine.queue.list(thread.id)).toHaveLength(1)
      expect(w.engine.listRuns(thread.id)).toHaveLength(2)

      release.resolve()
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'ok', threadId: thread.id, runId: queue[0].runId })
      expect(record.output).toContain('claude: ')
      expect(w.engine.bindingForRun(queue[0].runId!)).toMatchObject({ instanceId: 'claude', model: 'sonnet', policy: { origin: 'schedule' } })
      expect(claude.turns).toHaveLength(1)
      expect(w.store.getThread(thread.id)?.modelOverride).toMatchObject(PI)
      // The person's own message is not marked; the job's prompt is, after waiting in the queue too.
      const users = w.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && !message.hidden)
      expect(users.map((message) => message.scheduled?.jobName)).toEqual([undefined, 'Report'])
      // The repeat is spent and the next run is a full interval away.
      expect(new Date(w.jobs.getJob(job.id)!.nextRunAt!).getTime()).toBeGreaterThan(Date.now())
      expect(w.engine.queue.list(thread.id)).toHaveLength(0)
    })

    it.each([['a missing project folder', false], ['a worktree that cannot be made', true]])('a run that waited and then cannot start because of %s ends as failed and is not run later (#2849)', async (_name, worktree) => {
      const release = gate()
      const pi = piAdapter(async (input) => {
        if (input.prompt.includes('hold')) await release.promise
        return 'pi'
      })
      const w = boot([pi])
      const { thread, job } = await busyThread(w, pi)
      await w.tick()
      await waitFor(() => w.jobs.getJob(job.id)?.pendingOccurrence?.state === 'queued', 'the queued occurrence')
      const away = `${fx.repo}-away`
      const resolve = vi.spyOn(WorkspaceResolver.prototype, 'resolve')
      if (worktree) resolve.mockRejectedValue(new Error('the worktree could not be made'))
      else renameSync(fx.repo, away)
      release.resolve()
      try {
        const record = await finished(w, job.id)
        expect(record).toMatchObject({ status: 'error', error: expect.stringContaining(worktree ? 'the worktree could not be made' : "This project's folder can't be found") })
        expect(w.engine.getRun(record.runId!)?.status).toBe('failed')
        expect(w.engine.queue.list(thread.id)).toHaveLength(0)
        // The job's next run is its retry.
        expect(w.store.getThread(thread.id)?.setupFailure).toMatchObject({ retryable: false })
      } finally {
        resolve.mockRestore()
        if (!worktree) renameSync(away, fx.repo)
      }
      ;(w.orch as any).scheduleQueueDrain((w.orch as any).getOrCreateSession(thread.id))
      await new Promise((done) => { setTimeout(done, 200) })
      expect(pi.turns).toHaveLength(1)
    })

    it('keeps an occurrence queued when other work holds the thread, and completes it once when it is finally run', async () => {
      const pi = piAdapter((input) => `pi: ${input.prompt}`)
      const claude = claudeAdapter((input) => `claude: ${input.prompt}`)
      const w = boot([pi, claude])
      const project = projectOf(w)
      const thread = w.store.createThread('Shared', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, PI)
      const job = addJob(w, { threadId: thread.id, projectId: project.id, selection: CLAUDE_SELECTION, schedule: { kind: 'interval', minutes: 10 } })
      makeDue(w, job)
      const peer = tryAcquireExecutionLease(w.store.getThreadDir(thread.id), { source: 'undo' })
      expect(peer).not.toBeNull()

      await w.tick()
      await waitFor(() => w.jobs.getJob(job.id)?.pendingOccurrence?.state === 'queued', 'the occurrence to wait in the queue')
      const [item] = w.engine.queue.list(thread.id)
      const runId = w.jobs.getJob(job.id)!.pendingOccurrence!.runId

      expect(item).toMatchObject({ source: 'schedule', runId, origin: { kind: 'schedule', jobId: job.id, occurrenceKey: PAST, jobName: 'Report', selection: CLAUDE_SELECTION } })
      expect(w.engine.getRun(runId)?.status).toBe('queued')
      expect(w.jobs.getJob(job.id)).toMatchObject({ state: 'scheduled', nextRunAt: PAST })
      for (let index = 0; index < 2; index += 1) await w.tick()
      w.jobs.triggerJob(job.id, 'local')
      await w.tick()
      expect(w.engine.queue.list(thread.id)).toHaveLength(1)
      expect(w.engine.listRuns(thread.id)).toHaveLength(1)
      expect(claude.turns).toHaveLength(0)

      // The other work ends; the item is drained and its run is the occurrence's single run.
      releaseExecutionLeaseHandle(peer!)
      ;(w.orch as any).scheduleQueueDrain(w.orch.getOrCreateSession(thread.id))
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'ok', runId, threadId: thread.id })
      expect(w.engine.getRun(runId)).toMatchObject({ status: 'completed', source: 'schedule' })
      expect(w.engine.bindingForRun(runId)).toMatchObject({ instanceId: 'claude', model: 'sonnet', policy: { origin: 'schedule' } })
      expect(claude.turns).toHaveLength(1)
      expect(w.engine.listRuns(thread.id)).toHaveLength(1)
      expect(w.jobs.getJob(job.id)?.runHistory).toHaveLength(1)
    })

    it('observes the existing run when the same occurrence is admitted again, and starts nothing', async () => {
      const pi = piAdapter((input) => `pi: ${input.prompt}`)
      const w = boot([pi], { start: false })
      const project = projectOf(w)
      const thread = w.store.createThread('Target', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, PI)
      const ingress = { jobId: 'job-replay', occurrenceAt: PAST, occurrenceKey: PAST, threadId: thread.id, projectId: project.id, jobName: 'Replay' }

      const first = await w.orch.runIsolatedScheduledJob('write the report', ingress)
      const second = await w.orch.runIsolatedScheduledJob('write the report', ingress)

      expect(first).toMatchObject({ threadId: thread.id, text: 'pi: write the report' })
      expect(second).toMatchObject({ status: 'replayed', runId: first.runId, threadId: thread.id })
      expect(pi.turns).toHaveLength(1)
      expect(w.engine.listRuns(thread.id)).toHaveLength(1)
    })

    it.each([
      ['rejected', () => ({ status: 'rejected', reason: 'stale_write', sequence: 0 })],
      ['ignored', () => ({ status: 'ignored', sequence: 0 })]
    ])('fails closed when admission is %s, on an idle and on a busy thread', async (_label, outcome) => {
      const release = gate()
      const pi = piAdapter(async (input) => {
        if (input.prompt.includes('hold')) await release.promise
        return `pi: ${input.prompt}`
      })
      const w = boot([pi], { start: false })
      const project = projectOf(w)
      const idle = w.store.createThread('Idle', project.id, project.path)
      const busy = w.store.createThread('Busy', project.id, project.path)
      w.orch.setThreadModelOverride(idle.id, PI)
      w.orch.setThreadModelOverride(busy.id, PI)
      await w.orch.send('hold', false, { threadId: busy.id, clientRequestId: 'person-1', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the busy turn')
      const turnsBefore = pi.turns.length
      const dispatch = vi.spyOn(w.engine, 'dispatch')

      for (const [index, target] of [idle, busy].entries()) {
        dispatch.mockResolvedValueOnce(outcome() as never)
        const result = await w.orch.runIsolatedScheduledJob('write the report', { jobId: 'job-closed', occurrenceAt: PAST, occurrenceKey: `${PAST}#${index}`, threadId: target.id, projectId: project.id })
        expect(result.error).toBeTruthy()
        expect(result.runId).toBeUndefined()
      }
      dispatch.mockRejectedValueOnce(new Error('dispatch failed'))
      const thrown = await w.orch.runIsolatedScheduledJob('write the report', { jobId: 'job-closed', occurrenceAt: PAST, occurrenceKey: `${PAST}#thrown`, threadId: busy.id, projectId: project.id })
      expect(thrown.error).toBe('dispatch failed')

      expect(pi.turns).toHaveLength(turnsBefore)
      expect(w.engine.queue.list(busy.id)).toHaveLength(0)
      expect(w.engine.listRuns(idle.id)).toHaveLength(0)
    })
  })

  describe('a restart while a job runs', () => {
    const jobOn = (w: World, extra: Partial<Parameters<ScheduledJobStore['createJob']>[0]> = {}) => {
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id, schedule: { kind: 'interval', minutes: 10 }, ...extra })
      makeDue(w, job)
      const [claimed] = w.jobs.claimDueJobs()
      return { project, job, claimed }
    }

    /** The state a crash leaves between an admission and the write that would start the run. */
    const admitWithoutStart = async (w: World, jobId: string, threadId: string, claimed: ScheduledJob, options: { recordRun: boolean }) => {
      const key = claimed.runClaim!.occurrenceKey
      w.jobs.markClaimThread(jobId, claimed.runClaim!.token, threadId)
      const sent = await w.engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: `schedule:${jobId}:${key}`, source: 'schedule' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      if (options.recordRun) w.jobs.markOccurrenceAdmitted(jobId, claimed.runClaim!.token, sent.runId)
      return sent.runId
    }

    const holdNextStart = ({ engine }: World) => {
      const enqueue = engine.outbox.enqueue.bind(engine.outbox)
      return vi.spyOn(engine.outbox, 'enqueue').mockImplementationOnce((input) =>
        enqueue({ ...input, availableAt: new Date(Date.now() + 3_600_000).toISOString() }))
    }

    it('runs an admitted occurrence exactly once after the restart when its turn.start was already written', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { job, claimed } = jobOn(first)
      // The daemon dies after the turn.start is written but before the worker claims it.
      holdNextStart(first)
      void startByHand(first, claimed).catch(() => undefined)
      await waitFor(() => first.engine.store.listNonTerminalRuns().some((run) => first.engine.outbox.listForRun(run.runId).some((effect) => effect.kind === 'turn.start')), 'the turn.start effect')
      const runId = first.jobs.getJob(job.id)!.runClaim!.runId!
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter((input) => `after restart: ${input.prompt}`)
      const second = boot([pi], { pid: 2, recover: true })
      expect(second.jobs.getJob(job.id)).toMatchObject({ state: 'scheduled', runClaim: undefined, pendingOccurrence: { runId, state: 'admitted' } })
      new Reconciler({ store: second.engine.store, outbox: second.engine.outbox, tools: second.engine.tools }).runOnce()
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'ok', runId })
      expect(record.output).toContain('after restart: ')
      expect(pi.turns).toHaveLength(1)
      expect(second.engine.listRuns(record.threadId!)).toHaveLength(1)
      expect(second.engine.getRun(runId)).toMatchObject({ status: 'completed', source: 'schedule' })
      // The per-run thread is kept: it holds the run's messages.
      expect(second.store.getThread(record.threadId!)).toBeDefined()
      expect(second.orch.getMessages(record.threadId!).some((message) => message.role === 'assistant')).toBe(true)
      expect(second.jobs.getJob(job.id)?.pendingOccurrence).toBeUndefined()
    })

    it('keeps the mode of the job for an occurrence that was admitted but not started when the daemon died', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { job, claimed } = jobOn(first, { permissionMode: 'ask' })
      holdNextStart(first)
      void startByHand(first, claimed).catch(() => undefined)
      await waitFor(() => first.engine.store.listNonTerminalRuns().some((run) => first.engine.outbox.listForRun(run.runId).some((effect) => effect.kind === 'turn.start')), 'the turn.start effect')
      const runId = first.jobs.getJob(job.id)!.runClaim!.runId!
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter((input) => `after restart: ${input.prompt}`)
      const second = boot([pi], { pid: 2, recover: true })
      new Reconciler({ store: second.engine.store, outbox: second.engine.outbox, tools: second.engine.tools }).runOnce()
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'ok', runId })
      // The thread was made in the job's mode, stricter than the profile default (Auto-accept edits).
      expect(second.store.getThread(record.threadId!)?.permissionMode).toBe('ask')
      expect(second.engine.bindingForRun(runId)?.policy.permissionMode).toBe('ask')
      expect(record.permissionMode).toBe('ask')
    })

    it.each([
      ['crash right after the run was recorded', true],
      ['crash between the dispatch and the claim write', false]
    ])('cancels an admission nothing can start and ends the occurrence as never started (%s)', async (_label, recordRun) => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { project, job, claimed } = jobOn(first)
      const thread = first.store.createThread('Scheduled: Report', project.id, project.path, { scheduledJobId: job.id, workspaceBinding: { policy: 'primary' } })
      const runId = await admitWithoutStart(first, job.id, thread.id, claimed, { recordRun })
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter((input) => `after restart: ${input.prompt}`)
      const second = boot([pi], { pid: 2, recover: true })
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'interrupted', error: 'Interrupted: never started', runId, threadId: thread.id })
      expect(second.engine.getRun(runId)).toMatchObject({ status: 'cancelled' })
      expect(second.engine.listRuns(thread.id)).toHaveLength(1)
      expect(pi.turns).toHaveLength(0)
      // The per-run thread the dead claim made is empty, so recovery does not keep it.
      expect(second.store.getThread(thread.id)).toBeUndefined()
      expect(second.jobs.getJob(job.id)).toMatchObject({ state: 'scheduled', runClaim: undefined, pendingOccurrence: undefined })
    })

    it('cancels the same window on a busy thread, whose running turn the restart interrupts', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const project = projectOf(first)
      const thread = first.store.createThread('Busy', project.id, project.path)
      first.orch.setThreadModelOverride(thread.id, PI)
      // A person's turn is running when the daemon dies (a crash does not wait for it).
      const person = await first.engine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'person-1', source: 'gui' })
      if (person.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(person.runId)
      first.engine.markRunning(person.runId)
      const job = addJob(first, { threadId: thread.id, projectId: project.id, schedule: { kind: 'interval', minutes: 10 } })
      makeDue(first, job)
      const [claimed] = first.jobs.claimDueJobs()
      const runId = await admitWithoutStart(first, job.id, thread.id, claimed, { recordRun: true })
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter(() => 'after restart')
      const second = boot([pi], { pid: 2, recover: true })
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'interrupted', error: 'Interrupted: never started', runId })
      expect(second.engine.getRun(runId)?.status).toBe('cancelled')
      expect(second.engine.getRun(person.runId)?.status).toBe('interrupted')
      expect(second.engine.listRuns(thread.id)).toHaveLength(2)
      expect(pi.turns).toHaveLength(0)
    })

    it('ends a started run the restart cut off as interrupted and does not run it again', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { project, job, claimed } = jobOn(first)
      const thread = first.store.createThread('Scheduled: Report', project.id, project.path, { scheduledJobId: job.id, workspaceBinding: { policy: 'primary' } })
      const runId = await admitWithoutStart(first, job.id, thread.id, claimed, { recordRun: true })
      first.engine.markStarting(runId)
      first.engine.markRunning(runId)
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter(() => 'after restart')
      const second = boot([pi], { pid: 2, recover: true })
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'interrupted', error: expect.stringMatching(/daemon restarted/i), runId })
      expect(second.engine.getRun(runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } })
      expect(pi.turns).toHaveLength(0)
      expect(second.engine.listRuns(thread.id)).toHaveLength(1)
      expect(second.jobs.getJob(job.id)).toMatchObject({ state: 'scheduled', pendingOccurrence: undefined })
    })

    it('ends a run with a non-idempotent tool in flight as uncertain, keeps the engine\'s warning, and never replays it', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { project, job, claimed } = jobOn(first)
      const thread = first.store.createThread('Scheduled: Report', project.id, project.path, { scheduledJobId: job.id, workspaceBinding: { policy: 'primary' } })
      const runId = await admitWithoutStart(first, job.id, thread.id, claimed, { recordRun: true })
      first.engine.markStarting(runId)
      const running = first.engine.markRunning(runId)
      first.engine.tools.start({ invocationId: 'call-1', runId, attemptId: running.activeAttemptId!, tool: 'bash', argsDigest: 'd', now: new Date().toISOString() })
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter(() => 'after restart')
      const second = boot([pi], { pid: 2, recover: true })
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'uncertain', error: expect.stringContaining('Non-idempotent tools were in flight'), runId })
      expect(second.jobs.getJob(job.id)).toMatchObject({ lastStatus: 'uncertain', state: 'scheduled', pendingOccurrence: undefined, runClaim: undefined })
      expect(second.engine.getRun(runId)?.status).toBe('uncertain')
      expect(pi.turns).toHaveLength(0)
      expect(second.engine.listRuns(thread.id)).toHaveLength(1)
    })

    it('interrupts a claim that never reached a run and discards its empty per-run thread', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { project, job, claimed } = jobOn(first)
      const thread = first.store.createThread('Scheduled: Report', project.id, project.path, { scheduledJobId: job.id, workspaceBinding: { policy: 'primary' } })
      first.jobs.markClaimThread(job.id, claimed.runClaim!.token, thread.id)
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter(() => 'after restart')
      const second = boot([pi], { pid: 2, recover: true })
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'interrupted', error: expect.stringMatching(/no longer live/) })
      expect(second.store.getThread(thread.id)).toBeUndefined()
      expect(pi.turns).toHaveLength(0)
    })
  })

  describe('a saved target is checked as often as a new one', () => {
    it('fails a job whose saved owner thread no longer owns the existing worktree it asks for', async () => {
      const pi = piAdapter((input) => `pi: ${input.prompt}`)
      const w = boot([pi])
      const project = projectOf(w)
      const fresh = addJob(w, { name: 'Fresh', projectId: project.id, workspace: { kind: 'newWorktree' } })
      await runNow(w, fresh)
      const owner = (await finished(w, fresh.id)).threadId!
      const metadata = new ThreadWorkspaceManager(w.store.getThreadDir(owner)).load()!
      const other = w.store.createThread('Someone else', project.id, project.path)
      // The shape the protocol saves: the owner's id as `threadId`, next to the worktree path.
      const saved = addJob(w, { name: 'Saved', projectId: project.id, threadId: owner, workspace: { kind: 'worktree', path: metadata.worktreePath } })
      const wrong = addJob(w, { name: 'Wrong', projectId: project.id, threadId: other.id, workspace: { kind: 'worktree', path: metadata.worktreePath } })

      await runNow(w, saved)
      expect((await finished(w, saved.id)).status).toBe('ok')

      await runNow(w, wrong)
      const wrongRecord = await finished(w, wrong.id)
      expect(wrongRecord).toMatchObject({ status: 'error', error: expect.stringMatching(/no longer owns the worktree/) })
      expect(w.engine.listRuns(other.id)).toHaveLength(0)

      // The owner loses its workspace: the saved thread is not enough to run there.
      rmSync(join(w.store.getThreadDir(owner), 'workspace.json'), { force: true })
      w.jobs.updateJob(saved.id, { nextRunAt: null })
      await runNow(w, saved)
      await waitFor(() => w.jobs.getJob(saved.id)?.runHistory?.length === 2 && !w.jobs.getJob(saved.id)?.runClaim, 'the second run of the saved job')
      expect(w.jobs.getJob(saved.id)?.runHistory?.at(-1)).toMatchObject({ status: 'error', error: expect.stringMatching(/No thread owns a ready worktree/) })
    })

    it('refuses a thread whose own runtime approves tools itself before the prompt is written into it', async () => {
      const unattended = new ScriptedAdapter('codex', CLAUDE_SUBSCRIPTION_CAPABILITIES, () => 'unused')
      const pi = piAdapter(() => 'pi')
      const w = boot([pi], { drivers: [adapterDriver(unattended, { toolControl: 'uncontrolled' })] })
      const project = projectOf(w)
      const thread = w.store.createThread('Codex thread', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, { instanceId: 'codex', llmProvider: 'codex', model: 'gpt-x' })
      const job = addJob(w, { threadId: thread.id, projectId: project.id })

      await runNow(w, job)
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'error', error: expect.stringMatching(/approves tools itself/) })
      expect(w.engine.listRuns(thread.id)).toHaveLength(0)
      expect(w.store.loadThreadData(thread.id).messages).toHaveLength(0)
      expect(unattended.turns).toHaveLength(0)
    })

    it('refuses the send and cancels the run it admitted when the claim cannot record that run', async () => {
      const pi = piAdapter((input) => `pi: ${input.prompt}`)
      const w = boot([pi], { start: false })
      const project = projectOf(w)
      const thread = w.store.createThread('Target', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, PI)

      const result = await w.orch.runIsolatedScheduledJob('write the report', {
        jobId: 'job-lost', occurrenceAt: PAST, occurrenceKey: PAST, threadId: thread.id, projectId: project.id,
        onAdmitted: () => { throw new Error('Scheduled claim was lost before its run was recorded') }
      })

      expect(result.error).toBe('Scheduled claim was lost before its run was recorded')
      const [run] = w.engine.listRuns(thread.id)
      expect(run.status).toBe('cancelled')
      expect(pi.turns).toHaveLength(0)
      expect(w.engine.queue.list(thread.id)).toHaveLength(0)
    })
  })

  describe('the permission mode of a job\'s runs', () => {
    const modeOf = (w: World, record: ScheduledJobRunRecord) => w.engine.bindingForRun(record.runId!)?.policy.permissionMode
    const threadIn = (w: World, mode: PermissionMode) => {
      const project = projectOf(w)
      const thread = w.store.createThread('Target', project.id, project.path, ON_PRIMARY)
      w.store.updateThreadMeta(thread.id, { permissionMode: mode })
      w.orch.setThreadModelOverride(thread.id, PI)
      return { project, thread }
    }

    it.each(['ask', 'full'] as const)('a job in a thread runs in the thread\'s mode (%s), and keeps none of its own', async (mode) => {
      const w = boot([piAdapter(() => 'pi')])
      const { project, thread } = threadIn(w, mode)
      const job = addJob(w, { threadId: thread.id, projectId: project.id, permissionMode: 'accept_edits' })
      expect(w.jobs.getJob(job.id)?.permissionMode).toBeUndefined()

      await runNow(w, job)
      const record = await finished(w, job.id)

      expect(modeOf(w, record)).toBe(mode)
      expect(record.permissionMode).toBe(mode)
      expect(w.store.getThread(thread.id)?.permissionMode).toBe(mode)
    })

    it('a job that got another mode goes on in a new thread, since a thread\'s mode is for good', async () => {
      const w = boot([piAdapter(() => 'pi')])
      const job = addJob(w, { projectId: projectOf(w).id, permissionMode: 'ask' })
      const first = await runToEnd(w, job)
      w.jobs.updateJob(job.id, { permissionMode: 'full' })
      const second = await runToEnd(w, job)

      expect([modeOf(w, first), modeOf(w, second)]).toEqual(['ask', 'full'])
      expect(w.store.getThread(first.threadId!)?.permissionMode).toBe('ask')
      expect(w.store.getThread(second.threadId!)?.permissionMode).toBe('full')
    })

    it('an occurrence that waits in a busy thread\'s queue carries no mode and runs in the thread\'s', async () => {
      const release = gate()
      const pi = piAdapter(async (input) => {
        if (input.prompt.includes('hold')) await release.promise
        return 'pi'
      })
      const w = boot([pi])
      const { project, thread } = threadIn(w, 'full')
      await w.orch.send('hold', false, { threadId: thread.id, clientRequestId: 'person-1', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the busy turn')
      const job = addJob(w, { threadId: thread.id, projectId: project.id, schedule: { kind: 'interval', minutes: 10 } })
      makeDue(w, job)
      await w.tick()
      await waitFor(() => w.jobs.getJob(job.id)?.pendingOccurrence?.state === 'queued', 'the queued occurrence')
      expect(w.engine.queue.list(thread.id)[0]).not.toHaveProperty('permissionMode')
      release.resolve()
      expect(modeOf(w, await finished(w, job.id))).toBe('full')
    })
  })

  describe('jobs an agent makes', () => {
    describe('what the owner records for a job an agent makes', () => {
      const wireJobs = (w: World) => {
        w.orch.setScheduledJobs({
          list: () => w.jobs.listJobs(),
          get: (id) => w.jobs.getJob(id),
          validate: () => ({}),
          create: (input) => w.jobs.createJob(input),
          update: (id, patch) => w.jobs.updateJob(id, patch),
          pause: (id, reason) => w.jobs.pauseJob(id, reason),
          resume: (id, starter) => w.jobs.resumeJob(id, starter),
          trigger: (id, starter) => w.jobs.triggerJob(id, starter),
          wake: () => undefined
        } as never)
        return (threadId: string, runId: string) => w.orch.mcpToolHost().schedules!.callerMode({ threadId, runId })
      }

      it('a run that cannot be read counts as Ask', async () => {
        const w = boot([piAdapter(() => 'pi')])
        const callerMode = wireJobs(w)
        expect(callerMode('no-thread', 'no-run')).toBe('ask')
      })
    })
  })
  describe('questions asked by a scheduled turn', () => {
    it('hold the occurrence until the question ends, and the occurrence ends with the turn', async () => {
      let world: World | undefined
      let pendingWhenAsked = 0
      const pi = piAdapter(async (input) => {
        const questions = (world!.orch as any).questions
        // Long enough that only the dismissal below ends it (the timeouts are UserQuestionService's own).
        const answer = questions.requestAnswers([], input.threadId, { timeoutMs: 60_000 })
        pendingWhenAsked = questions.listAllPending().length
        try {
          await answer
          return 'answered'
        } catch {
          return 'nobody answered'
        }
      })
      const w = boot([pi])
      world = w
      const project = projectOf(w)
      const job = addJob(w, { projectId: project.id, schedule: { kind: 'interval', minutes: 10 } })
      makeDue(w, job)

      await w.tick()
      await waitFor(() => pendingWhenAsked === 1, 'the question to be asked')
      // Waiting on the question, the job still has its one occurrence: nothing else starts.
      for (let index = 0; index < 2; index += 1) await w.tick()
      expect(pi.turns).toHaveLength(1)
      expect(w.jobs.getJob(job.id)?.state).toBe('running')
      expect((w.orch as any).questions.listAllPending()).toHaveLength(1)

      // A person's message on the thread settles the question with its defaults; the turn goes on and ends.
      const threadId = w.jobs.getJob(job.id)!.runClaim!.threadId!
      ;(w.orch as any).questions.autoRejectPendingForThread(threadId)
      const record = await finished(w, job.id)
      expect(record).toMatchObject({ status: 'ok', output: 'answered' })
      expect((w.orch as any).questions.listAllPending()).toHaveLength(0)
      expect(pi.turns).toHaveLength(1)
    })
  })

  describe('what a run asks the person', () => {
    it('is answered by their message on its thread, not by an agent\'s or the next run\'s', async () => {
      const w = boot([piAdapter(() => 'Pin lodash or patch the calls?')])
      const runs = new AutomationRuns({ profileHome: fx.home })
      try {
        const states: string[] = []
        w.orch.setAutomationRunHooks({
          notice: () => 'notice', usage: () => undefined, files: () => undefined,
          answered: (threadId, turnId) => { runs.answered(threadId, turnId); states.push(runs.list().runs[0]!.state) },
          turnEnded: (turnId, error) => runs.turnEnded(turnId, error)
        })
        const project = projectOf(w)
        const thread = w.store.createThread('Dependencies', project.id, project.path)
        const job = addJob(w, { threadId: thread.id })
        // Each run asks as it ends, as its agent's run_report would.
        w.service.setRunLedger({
          begin: (input) => runs.begin(input),
          update: (...change) => runs.update(...change),
          finish: (input) => {
            runs.report({ threadId: thread.id }, { level: 'needs_you', summary: 'Pin or patch?' })
            return runs.finish(input)
          },
          openRuns: () => runs.openRuns()
        })
        const asks = () => runs.list().runs.map((run) => openForPerson(run))
        const ran = async (times: number) => {
          await runNow(w, job)
          await waitFor(() => runs.list().runs.filter((run) => run.endedAt).length === times, 'the run to end')
        }
        await ran(1)
        await ran(2)
        await w.orch.send('An agent asks', false, { threadId: thread.id, clientRequestId: 'agent-1', agent: { threadId: 'other', title: 'Other' } } as never)
        expect(w.orch.getMessages(thread.id).find((message) => message.content === 'An agent asks')?.origin).toBeDefined()
        expect(asks()).toEqual([true, true])
        const [asked] = runs.list().runs
        await w.orch.send('Pin lodash 4', false, { threadId: thread.id, clientRequestId: 'person-1' })
        expect(asks()).toEqual([false, false])
        // The newest run that asked went on with the turn the answer started, and ended with it.
        expect(states.at(-1)).toBe('running')
        await waitFor(() => runs.get(asked!.id)?.state === 'done', 'the answered run to end')
        expect(runs.get(asked!.id)!.endedAt! > asked!.endedAt!).toBe(true)
      } finally {
        runs.close()
      }
    })
  })

  describe('the thread a job keeps', () => {
    it('is one for all its runs, named after it, and stays where the person has it', async () => {
      const pi = piAdapter(() => 'Lesson done.')
      const w = boot([pi])
      const job = addJob(w, { projectId: projectOf(w).id })
      const { threadId } = await runToEnd(w, job)
      expect(w.store.getThread(threadId!)).toMatchObject({ name: 'Report', scheduledJobId: job.id, startedAt: expect.any(String) })
      expect(w.store.getThread(threadId!)?.archivedAt).toBeUndefined()
      expect(w.jobs.getJob(job.id)?.ownThreadId).toBe(threadId)

      // Put away once, it stays away; the next run is still there, with all that was said.
      await w.orch.archiveThread(threadId!, true, { waitForStop: true })
      expect((await runToEnd(w, job)).threadId).toBe(threadId)
      expect(w.store.getThread(threadId!)?.archivedAt).toBeDefined()
      expect(madeThreads(w, job.id)).toHaveLength(1)
      expect(pi.turns.map((turn) => turn.prompt).filter((prompt) => prompt.includes('Your last results'))).toEqual([])
    })

    it('is made anew when it is gone or the project is another, and starts with the last three results', async () => {
      let lesson = 0
      const pi = piAdapter(() => `Lesson ${lesson += 1}.`)
      const w = boot([pi])
      const job = addJob(w, { projectId: projectOf(w).id })
      const first = await runToEnd(w, job)
      for (let run = 0; run < 3; run += 1) await runToEnd(w, job)
      removeThread(w, first.threadId!)

      const next = await runToEnd(w, job)
      expect(next.threadId).not.toBe(first.threadId)
      const ask = pi.turns.at(-1)!.prompt
      expect(ask).toMatch(/write the report\n\nYour last results:\n\n.*: Lesson 2\.\n\n.*: Lesson 3\.\n\n.*: Lesson 4\./)
      expect(ask).not.toContain('Lesson 1.')
      expect((await runToEnd(w, job)).threadId).toBe(next.threadId)

      w.jobs.updateJob(job.id, { projectId: undefined })
      const moved = await runToEnd(w, job)
      expect(moved.threadId).not.toBe(next.threadId)
      expect(w.store.getThread(moved.threadId!)?.projectId).toBeUndefined()
      expect(pi.turns.at(-1)!.prompt).toContain('Your last results:')
    })

    it('is told nothing a private thread said', async () => {
      const pi = piAdapter(() => 'Lesson done.')
      const w = boot([pi])
      const secret = w.store.createThread('Diary', undefined, undefined, { localOnly: true })
      const job = addJob(w, { threadId: secret.id })
      const said = await runToEnd(w, job)
      w.service.updateJob(job.id, { threadId: undefined })
      expect(w.jobs.getJob(job.id)!.runHistory).toEqual([])
      // Nor what a run that was still going said after it.
      w.jobs.updateJob(job.id, { runHistory: [said] })
      const own = await runToEnd(w, job)
      expect(own.threadId).not.toBe(secret.id)
      expect(pi.turns.at(-1)!.prompt).not.toContain('Lesson done.')
    })

    it('runs on the job\'s model as it is now, the default one too', async () => {
      const pi = piAdapter(() => 'pi')
      const claude = claudeAdapter(() => 'claude')
      const w = boot([pi, claude])
      const job = addJob(w, { projectId: projectOf(w).id, selection: CLAUDE_SELECTION })
      const first = await runToEnd(w, job)
      w.jobs.updateJob(job.id, { selection: undefined })
      const second = await runToEnd(w, job)
      expect(second.threadId).toBe(first.threadId)
      expect([claude.turns.length, pi.turns.length]).toEqual([1, 1])
    })

    it('is left empty by no run that failed before its turn', async () => {
      const w = boot([piAdapter(() => 'pi')])
      const job = addJob(w, { projectId: projectOf(w).id, workspace: { kind: 'project' } })
      vi.spyOn(w.jobs, 'markOccurrenceAdmitted').mockReturnValueOnce(false)
      expect(await runToEnd(w, job)).toMatchObject({ status: 'error' })
      const again = await runToEnd(w, job)
      expect(again).toMatchObject({ status: 'ok' })
      expect(madeThreads(w, job.id).map((thread) => thread.id).filter((id) => w.orch.getMessages(id).length === 0)).toEqual([])
      expect(w.jobs.getJob(job.id)?.ownThreadId).toBe(again.threadId)
    })

    it.each([['asked for', { newThreadEachRun: true }], ['a new worktree each run', { workspace: { kind: 'newWorktree' as const } }]])('is not used when each run gets a new one: %s', async (_name, extra) => {
      const pi = piAdapter(() => 'Checked.')
      const w = boot([pi])
      const job = addJob(w, { projectId: projectOf(w).id, ...extra })
      const first = await runToEnd(w, job)
      const second = await runToEnd(w, job)
      expect(second.threadId).not.toBe(first.threadId)
      expect(w.jobs.getJob(job.id)?.ownThreadId).toBeUndefined()
      expect(pi.turns.at(-1)!.prompt).not.toContain('Your last results')
    })

    it('is where a saved agent\'s runs go too, told the last results once', async () => {
      const w = boot([claudeAdapter(() => 'unused')])
      const asked: string[] = []
      w.orch.setScheduledAgentRunner(async ({ prompt }) => {
        asked.push(prompt)
        return { status: 'completed', text: `Report ${asked.length}.`, agent: { definitionId: 'agent-1', name: 'Reporter', revision: 1 } } as never
      })
      const job = addJob(w, { projectId: projectOf(w).id, agent: { definitionId: 'agent-1' } })
      const first = await runToEnd(w, job)
      removeThread(w, first.threadId!)
      const second = await runToEnd(w, job)
      expect((await runToEnd(w, job)).threadId).toBe(second.threadId)
      expect(second.threadId).not.toBe(first.threadId)
      expect(asked).toEqual(['write the report', expect.stringMatching(/Your last results:\n\n.*: Report 1\./), 'write the report'])
      // Its prompts are the job's, not something the person typed.
      expect(w.orch.getMessages(second.threadId!).map((message) => message.scheduled?.jobName)).toEqual(['Report', undefined, 'Report', undefined])
    })

    it('is where a workflow starts too; one that starts anew each run goes back to the thread it waits in', () => {
      const w = boot([piAdapter(() => 'pi')])
      const threadOf = (job: ScheduledJob, occurrenceAt: string): string => {
        const { ownThreadId } = w.jobs.getJob(job.id)!
        return (w.orch as any).resolveScheduledWorkflowThread({
          jobId: job.id, jobName: job.name, occurrenceAt, permissionMode: job.permissionMode, newThreadEachRun: opensThreadEachRun(job), ownThreadId,
          onThreadChosen: (threadId: string, keep: boolean) => { if (keep) w.jobs.updateJob(job.id, { ownThreadId: threadId }) }
        })
      }
      const own = addJob(w, { prompt: '/report' })
      expect(threadOf(own, 'monday')).toBe(threadOf(own, 'tuesday'))
      const each = addJob(w, { prompt: '/report', newThreadEachRun: true })
      expect(threadOf(each, 'monday')).toBe(threadOf(each, 'monday'))
      expect(threadOf(each, 'monday')).not.toBe(threadOf(each, 'tuesday'))
    })

    it('is where a waiting workflow goes on, also when the job\'s next runs go elsewhere', () => {
      const w = boot([piAdapter(() => 'pi')], { start: false })
      const job = addJob(w, { prompt: '/report', permissionMode: 'ask', schedule: { kind: 'interval', minutes: 5 } })
      const claimed = () => {
        makeDue(w, job)
        return w.jobs.claimDueJobs().find((due) => due.id === job.id)!
      }
      const threadOf = (due: ScheduledJob): string => (w.orch as any).resolveScheduledWorkflowThread({
        jobId: job.id, jobName: job.name, occurrenceAt: PAST, permissionMode: due.permissionMode, newThreadEachRun: opensThreadEachRun(due), ownThreadId: due.ownThreadId, claim: due.runClaim, resumeWaiting: due.runClaim?.resumedWaiting, workspace: due.workspace,
        onThreadChosen: (threadId: string, keep: boolean) => { w.jobs.markClaimThread(job.id, due.runClaim!.token, threadId, keep) }
      })
      let due = claimed()
      const threadId = threadOf(due)
      for (const change of [{ workspace: { kind: 'worktree' as const, path: '/elsewhere' } }, { workspace: undefined, permissionMode: 'accept_edits' as const, newThreadEachRun: true }]) {
        w.jobs.markJobRun(job.id, false, 'Waiting for an answer', undefined, false, due.runClaim!.token, 'waiting', { threadId })
        w.jobs.updateJob(job.id, change)
        due = claimed()
        expect(threadOf(due)).toBe(threadId)
      }
      w.jobs.markJobRun(job.id, true, 'Done', undefined, false, due.runClaim!.token)
      expect(threadOf(claimed())).not.toBe(threadId)
    })

    it('fixes the mode of a chosen thread that had none yet, for an agent that may do no more', () => {
      const w = boot([piAdapter(() => 'pi')])
      const fork = w.store.createThread('Fork of Lesson', undefined, undefined, { permissionMode: 'accept_edits', started: true, firstSendPending: true })
      expect(w.orch.jobRefusal('ask', { threadId: fork.id })).toContain('may do more')
      expect(w.store.getThread(fork.id)?.firstSendPending).toBe(true)
      expect(w.orch.jobRefusal('accept_edits', { threadId: fork.id })).toBeUndefined()
      expect(w.store.getThread(fork.id)?.firstSendPending).toBeUndefined()
      expect(w.store.getThread(fork.id)?.permissionMode).toBe('accept_edits')
    })
  })

  describe('a job whose thread is archived', () => {
    it('runs in it and puts it back, unless the run failed, asks something or someone wrote in it', async () => {
      const during: Array<string | undefined> = []
      let reply = () => 'All good.'
      const w = boot([piAdapter(() => { during.push(w.store.getThread(thread.id)?.archivedAt); return reply() })])
      const runs = new AutomationRuns({ profileHome: fx.home })
      const project = projectOf(w)
      const thread = w.store.createThread('Lesson', project.id, project.path, ON_PRIMARY)
      const job = addJob(w, { threadId: thread.id })
      const archived = () => Boolean(w.store.getThread(thread.id)?.archivedAt)
      const run = async (status = 'ok') => {
        const times = w.jobs.getJob(job.id)!.runHistory?.length ?? 0
        await runNow(w, job)
        await waitFor(() => (w.jobs.getJob(job.id)!.runHistory?.length ?? 0) > times && w.jobs.getJob(job.id)!.lastStatus === status, `the run to end ${status}`)
      }
      try {
        w.service.setRunLedger(runs)
        // Open before the run: it is the person's to put away.
        await run()
        expect(archived()).toBe(false)

        await w.orch.archiveThread(thread.id, true, { waitForStop: true })
        await run()
        expect(archived()).toBe(true)
        expect(during).toEqual([undefined, undefined])
        expect(w.jobs.getJob(job.id)!.state).not.toBe('paused')

        reply = () => { runs.report({ threadId: thread.id }, { level: 'needs_you', summary: 'Go on?' }); return 'Go on?' }
        await run()
        expect(archived()).toBe(false)

        // It is still the run's: the next good one puts it back.
        reply = () => 'All good.'
        await run()
        expect(archived()).toBe(true)

        reply = () => { throw new Error('No connection') }
        await run('error')
        expect(archived()).toBe(false)

        await w.orch.archiveThread(thread.id, true, { waitForStop: true })
        reply = () => { void w.orch.unarchiveOnSend(thread.id, 'local'); return 'All good.' }
        await run()
        expect(archived()).toBe(false)
      } finally {
        runs.close()
      }
    })

    it('stays while another automation\'s run waits on it', async () => {
      const release = gate()
      const w = boot([piAdapter(async (input) => { if (input.prompt.includes('second')) await release.promise; return 'All good.' })])
      const project = projectOf(w)
      const thread = w.store.createThread('Shared', project.id, project.path, ON_PRIMARY)
      const archived = () => Boolean(w.store.getThread(thread.id)?.archivedAt)
      const first = addJob(w, { threadId: thread.id, prompt: 'the first' })
      const second = addJob(w, { threadId: thread.id, prompt: 'the second' })
      await w.orch.archiveThread(thread.id, true, { waitForStop: true })
      w.jobs.triggerJob(first.id, 'local')
      w.jobs.triggerJob(second.id, 'local')
      await w.tick()
      await waitFor(() => w.jobs.getJob(first.id)!.lastStatus === 'ok', 'the first run to end')
      expect(archived()).toBe(false)
      release.resolve()
      await waitFor(() => w.jobs.getJob(second.id)!.lastStatus === 'ok', 'the second run to end')
      await waitFor(archived, 'the thread to go back')
    })

    it('leaves a message the archive held where it is', async () => {
      const release = gate()
      const pi = piAdapter(async (input) => { if (input.prompt.includes('hold')) await release.promise; return 'ok' })
      const w = boot([pi])
      const project = projectOf(w)
      const thread = w.store.createThread('Busy', project.id, project.path, ON_PRIMARY)
      w.orch.setThreadModelOverride(thread.id, PI)
      const job = addJob(w, { threadId: thread.id })
      await w.orch.send('hold', false, { threadId: thread.id, clientRequestId: 'person-1', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the busy turn')
      await w.orch.send('delete the branch', false, { threadId: thread.id, clientRequestId: 'person-2', awaitMode: 'ack' })
      const waiting = () => w.engine.queue.list(thread.id).map((item) => item.content)
      expect(waiting()).toEqual(['delete the branch'])
      const archived = w.orch.archiveThread(thread.id, true, { waitForStop: true })
      release.resolve()
      await archived
      const left = waiting()
      await runNow(w, job)
      await waitFor(() => w.jobs.getJob(job.id)!.lastStatus === 'ok', 'the run to end')
      await w.tick()
      expect(pi.turns.map((turn) => turn.prompt).filter((prompt) => prompt.includes('delete the branch'))).toEqual([])
      expect(waiting()).toEqual(left)
      expect(w.store.getThread(thread.id)?.archivedAt).toBeDefined()
    })
  })

  describe('an automation its own run deletes', () => {
    it('ends that run in the inbox when its turn ends, and at the next tick one that was left going', async () => {
      const remove: Array<() => void> = []
      const w = boot([claudeAdapter(() => { remove.shift()!(); return 'The Mac build is out.' })])
      const runs = new AutomationRuns({ profileHome: fx.home })
      try {
        const run = async (name: string) => {
          const job = addJob(w, { name, projectId: projectOf(w).id, selection: CLAUDE })
          remove.push(() => w.service.deleteJob(job.id))
          await runNow(w, job)
          const turn = () => w.engine.listRuns(runs.list().runs.find((entry) => entry.jobName === name)?.threadId ?? '')[0]
          await waitFor(() => turn()?.status === 'completed', 'the turn to end')
          expect(w.jobs.getJob(job.id)).toBeUndefined()
        }
        w.service.setRunLedger(runs)
        await run('Retry')
        await waitFor(() => Boolean(runs.list().runs[0]?.endedAt), 'the run to end')
        expect(runs.list().runs[0]).toMatchObject({ jobName: 'Retry', state: 'done' })

        // As one that ended with nobody to say so: a restart, or a version that did not.
        w.service.setRunLedger({ begin: (input) => runs.begin(input), update: (...change) => runs.update(...change), finish: (input) => runs.finish(input), openRuns: () => [] })
        await run('Left')
        const left = () => runs.list().runs.find((entry) => entry.jobName === 'Left')
        expect(left()).toMatchObject({ state: 'running' })
        w.service.setRunLedger(runs)
        await w.tick()
        expect(left()).toMatchObject({ state: 'done' })
      } finally {
        runs.close()
      }
    })

    it('ends a saved agent\'s run with what it returned, and as failed one that a restart cut off', async () => {
      const w = boot([claudeAdapter(() => 'unused')])
      const runs = new AutomationRuns({ profileHome: fx.home })
      try {
        w.service.setRunLedger(runs)
        const release = gate()
        w.orch.setScheduledAgentRunner(async () => {
          await release.promise
          return { status: 'completed', text: 'The Mac build is out.', agent: { definitionId: 'agent-1', name: 'Reporter', revision: 1 } } as never
        })
        const job = addJob(w, { name: 'Retry', projectId: projectOf(w).id, agent: { definitionId: 'agent-1' } })
        runs.begin({ jobId: 'gone', jobName: 'Cut off', occurrenceKey: 'monday' })
        await runNow(w, job)
        await waitFor(() => runs.list().runs.some((entry) => entry.jobName === 'Retry' && entry.threadId), 'the agent to start')
        w.service.deleteJob(job.id)
        await w.tick()
        const stateOf = (name: string) => runs.list().runs.find((entry) => entry.jobName === name)?.state
        expect([stateOf('Retry'), stateOf('Cut off')]).toEqual(['running', 'failed'])
        release.resolve()
        await waitFor(() => stateOf('Retry') === 'done', 'the run to end')

        // A workflow that stops to ask did not finish.
        const asks = addJob(w, { name: 'Release', prompt: '/release' })
        vi.spyOn(w.orch, 'runIsolatedScheduledJob').mockImplementationOnce(async () => {
          w.service.deleteJob(asks.id)
          return { text: '', silent: false, waiting: true }
        })
        await runNow(w, asks)
        await waitFor(() => stateOf('Release') === 'failed', 'the workflow\'s run to end')
      } finally {
        runs.close()
      }
    })
  })

  describe('jobs made before these fields existed', () => {
    it('runs a job with only the old fields as a turn on its thread, on the thread\'s model, and writes the reply once', async () => {
      const pi = piAdapter((input) => `pi: ${input.prompt}`)
      const claude = claudeAdapter((input) => `claude: ${input.prompt}`)
      const w = boot([pi, claude])
      const project = projectOf(w)
      const thread = w.store.createThread('Existing target', project.id, project.path)
      w.orch.setThreadModelOverride(thread.id, CLAUDE)
      // The shape a job had before: name, prompt, schedule, target thread, repeat; no model or workspace.
      const job = w.jobs.createJob({ name: 'Old job', prompt: 'summarise', schedule: { kind: 'interval', minutes: 30 }, threadId: thread.id, repeat: { times: 2 } })
      makeDue(w, job)
      expect(job.selection).toBeUndefined()
      expect(job.mode).toBeUndefined()
      expect(job.workspace).toBeUndefined()

      await w.tick()
      const record = await finished(w, job.id)

      expect(record).toMatchObject({ status: 'ok', threadId: thread.id })
      expect(claude.turns).toHaveLength(1)
      expect(pi.turns).toHaveLength(0)
      expect(w.orch.getMessages(thread.id).filter((message) => message.role === 'assistant')).toHaveLength(1)
      expect(w.jobs.getJob(job.id)?.repeat).toMatchObject({ times: 2, completed: 1 })
    })
  })

  describe('a job whose Who is a saved agent', () => {
    it('keeps which messages are the run\'s, so what it said is found, also when it failed after', async () => {
      const w = boot([claudeAdapter(() => 'unused')])
      const runs = new AutomationRuns({ profileHome: fx.home })
      try {
        w.service.setRunLedger(runs)
        w.orch.setScheduledAgentRunner(async () => ({ status: 'failed', text: 'Half of it is done.', error: 'No access', agent: { definitionId: 'agent-1', name: 'Reporter', revision: 1 } }) as never)
        const job = addJob(w, { projectId: projectOf(w).id, workspace: { kind: 'project' }, agent: { definitionId: 'agent-1' } })
        await runNow(w, job)
        await waitFor(() => Boolean(runs.list().runs[0]?.endedAt), 'the run to end')
        const run = runs.list().runs[0]!
        expect(run).toMatchObject({ state: 'failed', error: 'No access' })
        const messages = w.orch.getMessages(run.threadId!)
        expect(await runAnswer(run, runs.turnsOf(run.id), async () => ({ messages }))).toMatchObject({ text: 'Half of it is done.' })
      } finally {
        runs.close()
      }
    })

    it('fails a saved agent\'s run whose project folder is gone with what to do, before the agent starts (#2847)', async () => {
      const w = boot([claudeAdapter(() => 'unused')])
      const project = projectOf(w)
      const runner = vi.fn(async () => { throw new Error('the agent should not start') })
      w.orch.setScheduledAgentRunner(runner)
      const job = addJob(w, { projectId: project.id, workspace: { kind: 'project' }, agent: { definitionId: 'agent-1' } })
      const setups: Array<{ ok: boolean; failure?: { reason: string; retryable: boolean } }> = []
      w.orch.on('workspace-setup', (event) => setups.push(event))
      const away = `${fx.repo}-unplugged`
      renameSync(fx.repo, away)
      try {
        await runNow(w, job)
        const record = await finished(w, job.id)
        expect(record).toMatchObject({ status: 'error', error: expect.stringContaining(`This project's folder can't be found: ${project.path}.`) })
        expect(runner).not.toHaveBeenCalled()
        expect(setups).toEqual([expect.objectContaining({ ok: false, failure: expect.objectContaining({ retryable: false }) })])
      } finally {
        renameSync(away, fx.repo)
      }
    })
  })
})
