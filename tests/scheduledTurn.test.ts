/**
 * Scheduled jobs run as turns: a real `OrchestratorService`, Run Engine, effect worker and scheduler
 * over a temporary profile and a real Git repository, with scripted adapters in place of providers.
 * A plain-prompt job is admitted like any send (`schedule:<job>:<occurrence>`), runs on its target or
 * per-run thread with the job's model and workspace, and is held until its run is terminal.
 */
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import type { HarnessDriver } from '../src/mms/harness/driver'
import { adapterDriver } from '../src/mms/run/testkit/harness'
import { Reconciler } from '../src/mms/run/Reconciler'
import { jobPermissionRequest } from '../src/mms/scheduled/jobPermission'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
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
 * (`runIsolatedScheduledJob`). The cases about the level, mode and ceiling a run gets are not about the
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
      onOccurrenceSettled: (event) => service.occurrenceSettled(event),
      // As a profile wires it: a run takes the mode its job holds when it starts.
      currentPermissionRequest: (jobId) => {
        const job = jobs.getJob(jobId)
        return job ? jobPermissionRequest(job) : undefined
      }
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

  const perRunThreads = (w: World, jobId: string) => w.store.listAllThreads().filter((thread) => thread.scheduledJobId === jobId)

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
      createThread: job.createThread,
      jobName: job.name,
      selection: job.selection,
      mode: job.mode,
      permissionMode: job.permissionMode,
      permissionCeiling: job.permissionCeiling,
      workspace: job.workspace,
      claim: {},
      onThreadChosen: (threadId) => { w.jobs.markClaimThread(job.id, claim.token, threadId) },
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
      expect(perRunThreads(w, job.id)).toHaveLength(0)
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
      const { job, claimed } = jobOn(first, { permissionMode: 'ask', permissionCeiling: 'full' })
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

  describe('a job\'s permission mode and ceiling', () => {
    const modeOf = (w: World, record: ScheduledJobRunRecord) => w.engine.bindingForRun(record.runId!)?.policy.permissionMode
    const setProfileDefault = (w: World, mode: 'ask' | 'accept_edits' | 'full') => {
      ;(w.orch as any).settingsStore.get().permissions.defaultMode = mode
    }
    const threadIn = (w: World, mode: 'ask' | 'accept_edits' | 'full') => {
      const project = projectOf(w)
      const thread = w.store.createThread('Target', project.id, project.path, ON_PRIMARY)
      w.store.updateThreadMeta(thread.id, { permissionMode: mode })
      return { project, thread }
    }
    /** A thread whose person-started turn waits for the returned gate, so a scheduled occurrence queues behind it. */
    const holdThread = async (w: World, pi: ScriptedAdapter, mode: 'ask' | 'accept_edits' | 'full') => {
      const { project, thread } = threadIn(w, mode)
      w.orch.setThreadModelOverride(thread.id, PI)
      await w.orch.send('hold', false, { threadId: thread.id, clientRequestId: 'person-1', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the busy turn')
      return { project, thread }
    }
    const holdingAdapter = (release: { promise: Promise<void> }) => piAdapter(async (input) => {
      if (input.prompt.includes('hold')) await release.promise
      return `pi: ${input.prompt}`
    })

    it('runs a strict job on a wider thread strictly, and a wider job on a strict thread strictly', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      const wide = threadIn(w, 'full')
      const strict = threadIn(w, 'ask')
      const strictJob = addJob(w, { name: 'Strict job', threadId: wide.thread.id, projectId: wide.project.id, permissionMode: 'ask', permissionCeiling: 'full' })
      const wideJob = addJob(w, { name: 'Wide job', threadId: strict.thread.id, projectId: strict.project.id, permissionMode: 'full', permissionCeiling: 'full' })

      await runNow(w, strictJob)
      const strictRecord = await finished(w, strictJob.id)
      await runNow(w, wideJob)
      const wideRecord = await finished(w, wideJob.id)

      expect(modeOf(w, strictRecord)).toBe('ask')
      expect(modeOf(w, wideRecord)).toBe('ask')
      // The record shows the mode the run enforced.
      expect(strictRecord.permissionMode).toBe('ask')
      expect(wideRecord.permissionMode).toBe('ask')
      // The job never changes its thread's own mode.
      expect(w.store.getThread(wide.thread.id)?.permissionMode).toBe('full')
    })

    it('caps a job with no mode of its own at its ceiling, on a bound thread and on a per-run thread, and never grants more than the thread or profile', async () => {
      const pi = piAdapter(() => 'pi')
      const w = boot([pi])
      setProfileDefault(w, 'accept_edits')
      const wide = threadIn(w, 'full')
      const bound = addJob(w, { name: 'Bound', threadId: wide.thread.id, projectId: wide.project.id, permissionCeiling: 'ask' })
      const perRun = addJob(w, { name: 'Per run', projectId: wide.project.id, permissionCeiling: 'ask' })
      // A ceiling is a limit, not a grant: a wide ceiling still follows the thread (or the profile default).
      const wideBound = addJob(w, { name: 'Wide bound', threadId: threadIn(w, 'ask').thread.id, projectId: wide.project.id, permissionCeiling: 'full' })
      const widePerRun = addJob(w, { name: 'Wide per run', projectId: wide.project.id, permissionCeiling: 'full' })

      const records: Record<string, ScheduledJobRunRecord> = {}
      for (const job of [bound, perRun, wideBound, widePerRun]) {
        await runNow(w, job)
        records[job.name] = await finished(w, job.id)
      }

      expect(modeOf(w, records.Bound)).toBe('ask')
      expect(modeOf(w, records['Per run'])).toBe('ask')
      expect(modeOf(w, records['Wide bound'])).toBe('ask')
      expect(modeOf(w, records['Wide per run'])).toBe('accept_edits')
    })

    it.each([
      ['tightened', 'full', 'ask', 'ask'],
      ['widened', 'ask', 'full', 'ask']
    ] as const)('runs a queued occurrence in the stricter of the mode it was admitted with and the mode of the job now: job %s while it waited', async (_label, admittedWith, editedTo, expected) => {
      const release = gate()
      const pi = holdingAdapter(release)
      const w = boot([pi])
      const { project, thread } = await holdThread(w, pi, 'full')
      const job = addJob(w, { threadId: thread.id, projectId: project.id, schedule: { kind: 'interval', minutes: 10 }, permissionMode: admittedWith, permissionCeiling: 'full' })
      makeDue(w, job)
      await w.tick()
      await waitFor(() => w.jobs.getJob(job.id)?.pendingOccurrence?.state === 'queued', 'the queued occurrence')
      expect(w.engine.queue.list(thread.id)[0]).toMatchObject({ permissionMode: admittedWith })

      // The job is edited while its occurrence waits. The run has not started, so it takes the narrower of the two.
      w.jobs.updateJob(job.id, { permissionMode: editedTo })
      release.resolve()
      const record = await finished(w, job.id)

      expect(modeOf(w, record)).toBe(expected)
      expect(record.permissionMode).toBe(expected)
    })

    it('keeps a queued strict occurrence strict across a restart', async () => {
      const first = boot([piAdapter(() => 'unused')], { start: false })
      const { project, thread } = threadIn(first, 'full')
      first.orch.setThreadModelOverride(thread.id, PI)
      const job = addJob(first, { threadId: thread.id, projectId: project.id, schedule: { kind: 'interval', minutes: 10 }, permissionMode: 'ask', permissionCeiling: 'full' })
      makeDue(first, job)
      const [claimed] = first.jobs.claimDueJobs()
      // The state a crash leaves for an occurrence that was admitted and waiting behind a busy thread: its run is
      // recorded on the claim and its item, carrying the job's mode, is in the durable queue.
      const { token, occurrenceKey } = claimed.runClaim!
      first.jobs.markClaimThread(job.id, token, thread.id)
      const sent = await first.engine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `schedule:${job.id}:${occurrenceKey}`, source: 'schedule' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.jobs.markOccurrenceAdmitted(job.id, token, sent.runId)
      first.orch.enqueueForThread(thread.id, { content: job.prompt, mode: 'agent' }, {
        starter: 'local',
        source: 'schedule',
        runId: sent.runId,
        permissionMode: 'ask',
        origin: { kind: 'schedule', jobId: job.id, occurrenceKey, jobName: job.name }
      })
      expect(first.engine.queue.list(thread.id)[0]).toMatchObject({ permissionMode: 'ask', runId: sent.runId })
      killOwner(first, job.id)
      await first.crash()

      const pi = piAdapter((input) => `after restart: ${input.prompt}`)
      const second = boot([pi], { pid: 2, recover: true })
      // The restarted daemon drains the thread's saved queue, as a profile does at start.
      second.orch.recoverAndDrainPendingQueues()
      const record = await finished(second, job.id)

      expect(record).toMatchObject({ status: 'ok', runId: sent.runId })
      expect(modeOf(second, record)).toBe('ask')
      expect(record.permissionMode).toBe('ask')
      expect(pi.turns).toHaveLength(1)
    })
  })

  describe('jobs an agent created run no wider than the agent that made them', () => {
    const mode = (w: World, runId: string | undefined) => w.engine.bindingForRun(runId!)?.policy.permissionMode

    it('holds queued and immediate scheduled turns to the creator’s ceiling', async () => {
      const release = gate()
      const pi = piAdapter(async (input) => {
        if (input.prompt.includes('hold')) await release.promise
        return 'pi'
      })
      const w = boot([pi])
      const project = projectOf(w)
      const thread = w.store.createThread('Wide', project.id, project.path, ON_PRIMARY)
      w.store.updateThreadMeta(thread.id, { permissionMode: 'full' })
      const busy = await w.orch.send('hold', false, { threadId: thread.id, clientRequestId: 'person-1', awaitMode: 'ack' })
      await waitFor(() => pi.turns.some((turn) => turn.prompt.includes('hold')), 'the busy turn')
      const creator = { threadId: w.store.createThread('Creator', project.id, project.path, ON_PRIMARY).id }
      const job = addJob(w, { name: 'Queued', threadId: thread.id, projectId: project.id, permissionCeiling: 'accept_edits', createdBy: creator })
      await runNow(w, job)
      await waitFor(() => w.jobs.getJob(job.id)?.pendingOccurrence?.state === 'queued', 'the queued occurrence')
      release.resolve()
      const record = await finished(w, job.id)
      await waitFor(() => w.engine.getRun(busy.runId!)?.status === 'completed', 'the person\'s turn')
      expect(mode(w, record.runId)).toBe('accept_edits')
      expect(mode(w, busy.runId)).toBe('full')

      const direct = addJob(w, { name: 'Direct', threadId: thread.id, projectId: project.id, permissionCeiling: 'ask', createdBy: creator })
      await runNow(w, direct)
      expect(mode(w, (await finished(w, direct.id)).runId)).toBe('ask')
    })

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
        return (threadId: string, runId: string) => w.orch.mcpToolHost().schedules!.limits({ threadId, runId })
      }

      it('a run that cannot be read records the narrowest', async () => {
        const w = boot([piAdapter(() => 'pi')])
        const limits = wireJobs(w)
        expect(limits('no-thread', 'no-run')).toEqual({ permissionCeiling: 'ask' })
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
