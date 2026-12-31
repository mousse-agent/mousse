/**
 * Every piece of work says who started it (`Starter`): this computer, another one by its node id, or `unknown`
 * (docs/plans/access-by-device.md, "Who started it").
 *
 * Inputs: who started it (each of the three), what makes the run (the seven places in the run engine and the
 * orchestrator that write one, and the queue, a goal, a schedule, a note, a workflow and a bot's wake-up that lead to
 * one), and whether Mousse restarted between accepting the work and running it.
 *
 * `RESTARTS` is the list to extend: each row accepts work for a starter, restarts, and answers with the runs that came
 * of it, so a rule about what a starter may do can be asserted on the same rows.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import type { RunRecord } from '../../src/mms/run/types'
import { ScheduledJobService } from '../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../../src/mms/scheduled/ScheduledJobStore'
import { writeTriggerPayload } from '../../src/mms/scheduled/webhookFiles'
import { commonStarter, readStarter, type Starter } from '../../src/shared/access'
import { WORKFLOW_RUN_CAPABILITY } from '../../src/shared/workflowRunPlatform'
import { providerResponse } from '../fixtures/agent-platform/agent-runtime-policy/helpers'
import { installExactDefinitionRuntime } from '../fixtures/agent-platform/exactDefinitionRuntime'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../bots/botFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

const PHONE = `nod_${'7'.repeat(26)}` as Starter
const LAPTOP = `nod_${'8'.repeat(26)}` as Starter
const BOTH = commonStarter(['local', PHONE])
const STARTERS: Starter[] = ['local', PHONE, 'unknown']

const undo: Array<() => unknown> = []
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step()
  vi.restoreAllMocks()
})

/** The run database and engine alone; `restart` opens them again as the next daemon does after a crash. */
function engineWorld() {
  let f: DelegationFixture = delegationFixture()
  let pid = 1
  f.engine.reconcileOnBoot()
  undo.push(() => f.dispose())
  return {
    get f() { return f },
    /** `update`: Mousse restarted for one, which also carries on a turn that was itself carried on. */
    restart: (update = false) => {
      if (update) {
        f.engine.noteEnding('update')
        f.engine.shutdown()
      }
      f.dispose(true)
      f = delegationFixture({ profileHome: f.profileHome, pid: ++pid })
      f.engine.reconcileOnBoot({ continueWork: true })
    },
    running: (starter: Starter, threadId = 'parent') => f.runningRun(threadId, `send:${threadId}`, 'gui', starter),
    run: (runId: string) => f.engine.getRun(runId)!,
    last: (threadId: string) => f.engine.listRuns(threadId, { limit: 1 })[0]!
  }
}

/** A whole daemon whose agent replies at once; `restart` ends it as a crash and boots the next one as the profile does. */
function daemonWorld() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-who-started-'))
  const previous = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  let pid = 0
  const boot = () => phase6Daemon(home, [piAdapter(() => 'done')], { pid: ++pid, orchestratorBoot: true })
  let d: Phase6Daemon = boot()
  undo.push(async () => {
    await d.stop().catch(() => undefined)
    if (previous === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return {
    home,
    get d() { return d },
    /** `before`: what is set up before anything left waiting runs. */
    restart: async (before?: (d: Phase6Daemon) => void) => {
      d.store.flushStandaloneIndex()
      await d.crash()
      d = boot()
      before?.(d)
      d.orch.scheduleStartupQueueRecovery()
    },
    thread: () => {
      const made = d.store.createThread('Work')
      d.orch.setThreadModelOverride(made.id, PI)
      return made.id
    },
    /** The runs of `threadId`, oldest first, once `count` of them ended. */
    ended: async (threadId: string, count = 1): Promise<RunRecord[]> => {
      const done = () => d.engine.listRuns(threadId).filter((run) => run.status === 'completed')
      await waitFor(() => done().length >= count, `${count} runs to end`)
      return done().reverse()
    }
  }
}

const remote = {
  node: 'nod_mac', computer: 'Mac', projectId: 'far', projectName: 'Far', permissionMode: 'accept_edits' as const, worktree: true,
  prompt: 'Run the tests', instanceId: null, model: null, deadlineAt: null
}

/** A schedule of `starter`'s in `home`'s store, as the profile runs it; each `tick` runs what is due. */
function scheduler(w: ReturnType<typeof daemonWorld>) {
  const jobs = new ScheduledJobStore(MousseConfigStore.loadProfile(w.home))
  jobs.setRunProbe(w.d.orch.scheduledRunProbe())
  const service = new ScheduledJobService({ runIsolated: (prompt, ingress) => w.d.orch.runIsolatedScheduledJob(prompt, ingress) }, jobs, w.d.store, w.d.projects)
  w.d.orch.setScheduledHooks({ onOccurrenceSettled: (event) => service.occurrenceSettled(event), currentPermissionRequest: () => undefined })
  undo.push(() => service.stop())
  return { jobs, service, tick: () => (service as unknown as { tick(): Promise<void> }).tick() }
}

/** A bot, and a chat turn of it that a message from `starter`'s device started. */
async function botWorld(starter: Starter) {
  const f: BotFixture = botFixture({ deviceReaches: () => true })
  undo.push(() => f.close())
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { name: 'Pip', reply: 'Hello.' })
  const from = starter === 'local' ? undefined : { limit: 'full' as const, ...(starter === 'unknown' ? {} : { node: starter }) }
  await f.bots.service.chatSend({ botId, text: 'Look at the deploy later', clientRequestId: 'm1', ...(from ? { from } : {}) } as never)
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload } = await start(f, activation.id)
  const runOf = (key: string) => {
    const row = f.store.listActivations(botId).find((entry) => entry.idempotencyKey === key)!
    return f.runs.getRun(f.store.dispatch(row.id, 1)!.runId!)!
  }
  return { f, botId, activation, payload, runOf }
}

type Profile = Awaited<ReturnType<MousseMainService['getProfileServices']>>

/**
 * A workflow that starts another, which asks for a word and then runs an agent; the first runs one after it. `begin`
 * starts it. Mousse restarts before the word is given, so both agents run after it.
 */
async function workflowRuns(begin: (profile: Profile, workflow: { slug: string; definitionId: string; threadId: string }) => Promise<unknown>, waits = true, resumedBy?: Starter): Promise<RunRecord[]> {
  const home = mkdtempSync(join(tmpdir(), 'mousse-who-started-'))
  const previous = process.env.MOUSSE_HOME
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  let main!: MousseMainService
  const boot = async (): Promise<Profile> => {
    main = await MousseMainService.create({ homeDir: home, repoRoot: home, headless: true, ownerKind: 'daemon' })
    await main.start()
    const profile = await main.getProfileServices(main.getInstallationHost()!.manager.list()[0]!.id)
    const auth = profile.providerAuth
    const provider = auth.models.getProviders().find((entry) => auth.models.getModels(entry.id).length > 0)!
    vi.spyOn(auth, 'has').mockReturnValue(true)
    vi.spyOn(auth.credentials, 'listProviderIds').mockReturnValue([provider.id])
    installExactDefinitionRuntime({ orchestrator: profile.orchestrator, providerId: provider.id, profileHome: profile.getProfileHomeDir(),
      next: async () => providerResponse([{ type: 'text', text: 'done' }], 'stop') })
    profile.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: auth.models.getModels(provider.id)[0]!.id } })
    main.afterReady()
    return profile
  }
  undo.push(async () => {
    await main.stop()
    if (previous === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  let profile = await boot()
  const publish = (slug: string, steps: Array<Record<string, unknown> & { id: string }>, capabilities: string[]) => {
    const registry = profile.platform.workflowDefinitions
    const path = ['start', ...steps.map((step) => step.id), 'end']
    const saved = registry.saveDraft({ bundle: { assets: [], manifest: {
      schemaVersion: 1, id: randomUUID(), name: slug, slug, entryNodeId: 'start', inputSchema: { type: 'object' }, outputSchema: {}, permissions: { capabilities },
      nodes: [{ id: 'start', type: 'start', version: 1, config: {} }, ...steps.map((step) => ({ version: 1, ...step })), { id: 'end', type: 'end', version: 1, config: {} }],
      edges: path.slice(1).map((to, index) => ({ from: path[index]!, port: index === 0 ? 'next' : 'success', to }))
    } } as never })
    return registry.publish({ definitionId: saved.definitionId, expectedDraftSemanticHash: saved.semanticHash, expectedHeadRevisionId: null })
  }
  const agent = { id: 'work', type: 'instruction', config: { text: 'Do it.' } }
  const inner = publish('inner', [{ id: 'ask', type: 'ask-user', config: { prompt: 'Which one?', answerSchema: { type: 'string' } } }, agent], ['model.invoke', 'human.input'])
  const outer = publish('outer', [{ id: 'inner', type: 'subworkflow', config: { workflow: { id: inner.definitionId, revision: inner.head!.revisionId } } }, agent], ['model.invoke', 'human.input'])
  await begin(profile, { slug: 'outer', definitionId: outer.definitionId, threadId: profile.threads.createThread('Workflow').id })
  const owner = { profileId: profile.profileId, deferExecution: true }
  const runtime = () => profile.platform.workflowRuns.runtime
  /** The step that asks, once the workflows are there; what they want to do before it, or after, is allowed. */
  const go = <T>(done: (runs: Awaited<ReturnType<ReturnType<typeof runtime>['get']>>[]) => T | undefined) => vi.waitFor(async () => {
    const runs = await Promise.all((await runtime().list(owner)).map((run) => runtime().get(run.runId, owner)))
    for (const { manifest, pendingWaits } of runs) {
      expect(manifest.terminalError).toBeUndefined()
      for (const wait of pendingWaits ?? []) if (wait.approvalId && !wait.childRunId) await runtime().approve(manifest.runId, owner, { approvalId: wait.approvalId, approved: true, actorId: 'me' }).catch(() => undefined)
    }
    const found = done(runs)
    expect(found).toBeTruthy()
    return found!
  }, { timeout: 10_000 })
  const asking = () => go((runs) => runs.find((run) => run.manifest.parentRunId && run.manifest.state === 'waiting-input'))
  if (waits) await asking()
  if (resumedBy) {
    // The first is paused and resumed as a window here, or another computer, asks for it; the one it started waits meanwhile.
    const connection = { id: 'c1', binding: { profileId: profile.profileId, epoch: 1 }, capabilities: new Set([WORKFLOW_RUN_CAPABILITY]), ...(resumedBy === 'local' ? { clientType: 'gui' } : { clientType: 'bridge', ...(resumedBy === 'unknown' ? {} : { bridgeCaller: { node: resumedBy } }) }) }
    const call = (method: string, runId: string) => main.domains.dispatch({ mms: profile, connection, globalSequence: () => 0 } as never, method, { profileId: profile.profileId, runId })
    const { runId } = (await runtime().list(owner)).find((run) => !run.parentRunId)!
    expect(await call('workflowRuns.pause', runId)).toMatchObject({ state: 'interrupted' })
    await call('workflowRuns.resume', runId)
    expect((await runtime().list(owner)).map((run) => run.starter)).toEqual([resumedBy, resumedBy])
  }
  await main.stop()
  profile = await boot()
  const ask = await asking()
  await runtime().answer(ask.manifest.runId, owner, { instanceKey: ask.pendingWaits![0]!.instanceKey, data: 'this one' })
  await go((runs) => runs.length === 2 && runs.every((run) => run.manifest.state === 'succeeded'))
  const runs = profile.threads.listAllThreads().flatMap((thread) => profile.runEngine.listRuns(thread.id)).filter((run) => run.source === 'definition')
  expect(runs, 'the agent of each workflow ran').toHaveLength(2)
  return runs
}

const note = (senderRunId: string) => ({ kind: 'agent_note' as const, senderThreadId: 'sender', senderRunId, senderTitle: null, senderAccess: 'agent' as const, from: 'sibling' as const, text: 'Look.', attention: 'needed' as const })

/** The seven places that write a run. */
const PLACES: Array<[place: string, make: (starter: Starter) => Promise<RunRecord>]> = [
  ['a message that is sent', async (starter) => {
    const w = engineWorld()
    return w.running(starter)
  }],
  ['a subagent its run starts', async (starter) => {
    const w = engineWorld()
    const { childRunId } = await w.f.delegate((await w.running(starter)).runId, 'call-1')
    return w.run(childRunId)
  }],
  ['another task for a subagent on another computer', async (starter) => {
    const w = engineWorld()
    const first = await w.f.delegate((await w.running('local', 'earlier')).runId, 'call-1', { remote })
    w.f.engine.remoteSubagents.update(first.delegationId, { remoteThreadId: 'far-thread', remoteRunId: 'far-run', state: 'running' })
    await w.f.engine.settleRemoteRun(first.childRunId, 'completed', undefined, 'Done')
    w.f.engine.remoteSubagents.update(first.delegationId, { state: 'done' })
    w.f.finish(w.last('earlier').runId)
    const parent = await w.f.runningRun('earlier', 'send:again', 'gui', starter)
    const next = await w.f.engine.requestRemoteFollowUp({
      childThreadId: first.childThreadId, clientRequestId: 'follow-up-1',
      delegation: { parentThreadId: 'earlier', parentRunId: parent.runId, prompt: 'Again', wake: 'always', workspace: 'isolated' },
      remote: { ...remote, remoteThreadId: 'far-thread' }
    })
    return w.run(next.childRunId)
  }],
  ['an action here with no agent, such as an undo', async (starter) => {
    const w = engineWorld()
    return w.run((await w.f.engine.runLocalAction({ threadId: 't', starter, source: 'undo' }, async () => 'ok')).runId)
  }],
  ['the wake of a thread its subagent answers', async (starter) => {
    const w = engineWorld()
    const parent = await w.running(starter)
    const { childRunId } = await w.f.delegate(parent.runId, 'call-1')
    w.f.finish(parent.runId)
    // Someone else wrote in the thread meanwhile: the wake is still for the work that asked.
    w.f.finish((await w.f.runningRun('parent', 'send:other', 'gui', LAPTOP)).runId)
    w.f.finish(childRunId)
    return w.run(w.f.reconciler.runOnce().wakes.wakes[0]!)
  }],
  ['the turn that carries on after a restart', async (starter) => {
    const w = engineWorld()
    await w.running(starter)
    w.restart()
    expect(w.last('parent').source).toBe('restart')
    return w.last('parent')
  }],
  ['a waiting message that had no run yet', async (starter) => {
    const w = daemonWorld()
    const threadId = w.thread()
    w.d.orch.enqueueForThread(threadId, { content: 'later' }, { starter, source: 'gui' })
    w.d.orch.recoverAndDrainPendingQueues()
    return (await w.ended(threadId))[0]!
  }]
]

/** Work that is accepted, then Mousse restarts, then it runs. */
const RESTARTS: Array<[work: string, runs: (starter: Starter) => Promise<RunRecord[]>]> = [
  ['a message whose turn had not started', async (starter) => {
    const w = engineWorld()
    const sent = await w.f.engine.dispatch({ kind: 'send', starter, threadId: 't', clientRequestId: 'send-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    w.restart()
    return [w.run(sent.runId)]
  }],
  ['a turn cut off twice in a row', async (starter) => {
    const w = engineWorld()
    await w.running(starter)
    w.restart()
    const { runId } = w.last('parent')
    w.f.engine.markStarting(runId)
    w.f.engine.markRunning(runId)
    w.restart(true)
    expect(w.last('parent').runId).not.toBe(runId)
    return [w.run(runId), w.last('parent')]
  }],
  ['a waiting message', async (starter) => {
    const w = daemonWorld()
    const threadId = w.thread()
    w.d.orch.enqueueForThread(threadId, { content: 'later' }, { starter, source: 'gui' })
    expect(w.d.engine.queue.list(threadId), 'it waits when Mousse goes down').toHaveLength(1)
    await w.restart()
    return w.ended(threadId)
  }],
  ['a goal, over its next turns', async (starter) => {
    const w = daemonWorld()
    const threadId = w.thread()
    const drain = vi.spyOn(w.d.orch as unknown as { scheduleQueueDrain(): void }, 'scheduleQueueDrain').mockImplementation(() => undefined)
    w.d.orch.threadGoal(threadId, 'set', starter, 'Ship it')
    expect(w.d.engine.listRuns(threadId), 'nothing ran before the restart').toEqual([])
    drain.mockRestore()
    await w.restart()
    // The agent reports nothing: the goal gives it a second turn before it stops.
    const runs = await w.ended(threadId, 2)
    expect(w.d.store.getThread(threadId)?.goal?.starter).toBe(starter)
    return runs
  }],
  ['a schedule', async (starter) => {
    const w = daemonWorld()
    const threadId = w.thread()
    const job = scheduler(w).jobs.createJob({ name: 'Report', prompt: 'Write it', schedule: { kind: 'manual' }, threadId, starter })
    await w.restart()
    const after = scheduler(w)
    after.service.start()
    // Its time has come; nobody pressed Run now.
    after.jobs.updateJob(job.id, { nextRunAt: new Date().toISOString() })
    await after.tick()
    return w.ended(threadId)
  }],
  ['Run now, on another device\'s schedule', async (starter) => {
    const w = daemonWorld()
    const threadId = w.thread()
    const before = scheduler(w)
    const job = before.jobs.createJob({ name: 'Report', prompt: 'Write it', schedule: { kind: 'manual' }, threadId, starter: LAPTOP })
    before.jobs.triggerJob(job.id, starter)
    await w.restart()
    const after = scheduler(w)
    after.service.start()
    await after.tick()
    const runs = await w.ended(threadId)
    expect(after.jobs.getJob(job.id)!.starter, 'the schedule is still whose it was').toBe(LAPTOP)
    return runs
  }],
  ['Resend, on another device\'s schedule', async (starter) => {
    const w = daemonWorld()
    const threadId = w.thread()
    const before = scheduler(w)
    const job = before.jobs.createJob({ name: 'Hook', prompt: 'Handle it', schedule: { kind: 'manual' }, threadId, starter: LAPTOP, webhook: true } as never)
    before.jobs.updateJob(job.id, { trigger: { webhook: { enabledAt: new Date().toISOString() } } } as never)
    writeTriggerPayload(w.home, { occurrenceId: 'first', jobId: job.id, receivedAt: new Date().toISOString(), bodyBytes: 2, body: '{}' })
    before.jobs.resendWebhook(job.id, 'first', starter)
    await w.restart()
    const after = scheduler(w)
    after.service.start()
    await after.tick()
    return w.ended(threadId)
  }],
  ['a note to an idle thread', async (starter) => {
    const w = engineWorld()
    postNote(w.f.engine, 'note-1', note('run-1'), 'idle', starter)
    w.restart()
    return [w.run(w.f.reconciler.runOnce().wakes.wakes[0]!)]
  }],
  ['a bot\'s wake-up', async (starter) => {
    const w = await botWorld(starter)
    const { wakeId } = await w.f.bots.tools.wakes!.add(w.botId, w.activation.id, { brief: 'Check it.', dueAt: new Date(w.f.clock.now + 60_000).toISOString() })
    await finish(w.f, w.payload, 'completed', { text: 'Later, then.' })
    await w.f.restart({ down: 120_000 })
    await w.f.bots.deliverDueReminders()
    return [w.runOf(`wake:${wakeId}`)]
  }],
  ['a bot\'s reminder that starts work', async (starter) => {
    const w = await botWorld(starter)
    const { reminderId } = w.f.bots.tools.reminders.add(w.botId, w.activation.id, { dueAt: new Date(w.f.clock.now + 60_000).toISOString(), text: 'Checking.', work: { title: 'Check', brief: 'Check it.' } })
    await finish(w.f, w.payload, 'completed', { text: 'Later, then.' })
    await w.f.restart({ down: 120_000 })
    await w.f.bots.deliverDueReminders()
    return [w.runOf(`reminder:${reminderId}`)]
  }],
  ['a bot\'s schedule', async (starter) => {
    const w = await botWorld(starter)
    const { scheduleId } = w.f.bots.tools.schedules!.add(w.botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Check it.' }, w.activation.id)
    await finish(w.f, w.payload, 'completed', { text: 'Every hour, then.' })
    await w.f.restart()
    const { inserted } = await w.f.tickSchedules(new Date(w.f.clock.now + 61 * 60_000))
    expect(w.f.store.activation(inserted[0]!)!.trigger).toMatchObject({ kind: 'schedule', scheduleId })
    return [w.f.runs.getRun(w.f.store.dispatch(inserted[0]!, 1)!.runId!)!]
  }],
  ['a workflow, and the workflow it starts', (starter) => workflowRuns((profile, { definitionId, threadId }) =>
    profile.platform.workflowRuns.start({ profileId: profile.profileId, definitionId, threadId, requestId: randomUUID(), input: {} }, { connectionId: 'window', source: 'gui', starter }))],
  ['a paused workflow another device resumes, and the one it had started', (starter) => workflowRuns((profile, { definitionId, threadId }) =>
    profile.platform.workflowRuns.start({ profileId: profile.profileId, definitionId, threadId, requestId: randomUUID(), input: {} }, { connectionId: 'window', source: 'gui', starter: LAPTOP }), true, starter)],
  ['a waiting message that starts a workflow', (starter) => workflowRuns(async ({ platform, orchestrator }, { slug, threadId }) => {
    vi.spyOn(orchestrator as unknown as { scheduleQueueDrain(): void }, 'scheduleQueueDrain').mockImplementation(() => undefined)
    const command = await platform.workflowChat.prepare(threadId, { content: `/${slug}`, requestId: randomUUID() }, 'gui', starter)
    const sent = await orchestrator.send(command, false, { threadId, starter, source: 'gui', forceQueue: true, awaitMode: 'ack' })
    expect(sent.queued, 'it waits when Mousse goes down').toBe(true)
  }, false)],
  ['a schedule that starts a workflow', (starter) => workflowRuns(async ({ orchestrator }, { slug, threadId }) => {
    await orchestrator.runIsolatedScheduledJob(`/${slug}`, { jobId: 'job', occurrenceAt: new Date().toISOString(), threadId, starter })
    // The command is the job's too, not something the person typed.
    expect(orchestrator.getMessages(threadId).filter((message) => message.role === 'user')).toMatchObject([{ content: `/${slug}`, scheduled: { jobId: 'job' } }])
  })]
]

describe('a run says who started it', () => {
  it.each(PLACES)('%s', async (_place, make) => {
    for (const starter of STARTERS) expect((await make(starter)).starter).toBe(starter)
  })
})

describe('work accepted before a restart is still whoever\'s started it after', () => {
  it.each(RESTARTS)('%s', async (_work, runs) => {
    for (const starter of STARTERS) {
      const made = await runs(starter)
      expect(made.length).toBeGreaterThan(0)
      expect(made.map((run) => run.starter)).toEqual(made.map(() => starter))
    }
  })
})

/** Work that waits in a thread of its own when Mousse goes down, and would run once it is back. */
const LEFT: Array<[work: string, leave: (w: ReturnType<typeof daemonWorld>, threadId: string, starter: Starter) => void | ((after: ReturnType<typeof daemonWorld>) => Promise<void>)]> = [
  ['a waiting message', (w, threadId, starter) => { w.d.orch.enqueueForThread(threadId, { content: 'later' }, { starter, source: 'gui' }) }],
  ['a goal', (w, threadId, starter) => { w.d.orch.threadGoal(threadId, 'set', starter, 'Ship it') }],
  ['a note', (w, threadId, starter) => {
    postNote(w.d.engine, `note-${threadId}`, note('run-1'), threadId, starter)
    return async (after) => { new Reconciler({ store: after.d.engine.store, outbox: after.d.engine.outbox, tools: after.d.engine.tools, capabilitiesFor: (id) => after.d.orch.capabilitiesForThread(id) }).runOnce() }
  }],
  ['a schedule', (w, threadId, starter) => {
    const job = scheduler(w).jobs.createJob({ name: 'Report', prompt: 'Write it', schedule: { kind: 'manual' }, threadId, starter })
    return async (after) => {
      const again = scheduler(after)
      again.service.start()
      again.jobs.triggerJob(job.id, starter)
      await again.tick()
    }
  }]
]

describe('work left before a restart does not start after it if its starter may not work here any more', () => {
  it.each(LEFT)('%s', async (_work, leave) => {
    const w = daemonWorld()
    const drain = vi.spyOn(w.d.orch as unknown as { scheduleQueueDrain(): void }, 'scheduleQueueDrain').mockImplementation(() => undefined)
    const [theirs, mine] = [w.thread(), w.thread()]
    const carryOn = [leave(w, theirs, PHONE), leave(w, mine, 'local')]
    expect([theirs, mine].flatMap((id) => w.d.engine.listRuns(id)), 'nothing ran before the restart').toEqual([])
    drain.mockRestore()
    await w.restart((d) => d.engine.store.setStarterAccess({ mayStart: (starter) => starter !== PHONE, sameStarter: (a, b) => a === b, covers: (a, b) => a === b }))
    for (const go of carryOn) await go?.(w)
    expect((await w.ended(mine))[0]!.starter).toBe('local')
    await waitFor(() => w.d.engine.store.listNonTerminalRunsOf([theirs]).length === 0 && w.d.engine.queue.list(theirs).length === 0, 'what was left to be refused')
    const runs = w.d.engine.listRuns(theirs)
    expect(runs.filter((run) => run.status !== 'cancelled')).toEqual([])
    expect(w.d.engine.inbox.listPending(theirs)).toEqual([])
  })
})

describe('a waiting message another device edits came from both from then on', () => {
  it.each([
    ['its words', { content: 'other words' }],
    ['only its mode', { mode: 'build' as const }]
  ])('%s, with a run made for it or not', async (_what, patch) => {
    for (const withRun of [false, true]) {
      const w = daemonWorld()
      const threadId = w.thread()
      const drain = vi.spyOn(w.d.orch as unknown as { scheduleQueueDrain(): void }, 'scheduleQueueDrain').mockImplementation(() => undefined)
      const { orch, engine } = w.d
      const [edited, moved] = ['one', 'two'].map((content) => orch.enqueueForThread(threadId, { content }, { starter: 'local', source: 'gui' }))
      if (withRun) for (const item of [edited!, moved!]) await (orch as unknown as { ensureQueueItemRun(item: unknown): Promise<string> }).ensureQueueItemRun(item)
      orch.editQueuedItem(threadId, edited!.id, patch, { starter: PHONE, sentFrom: { node: PHONE } })
      orch.reorderQueue(threadId, [moved!.id, edited!.id])
      const whose = () => engine.queue.list(threadId).map((item) => [item.id, item.starter, item.runId ? engine.getRun(item.runId)!.starter : undefined])
      expect(whose()).toEqual([[moved!.id, 'local', withRun ? 'local' : undefined], [edited!.id, BOTH, withRun ? BOTH : undefined]])
      drain.mockRestore()
      await w.restart()
      expect((await w.ended(threadId, 2)).map((run) => run.starter)).toEqual(withRun ? [BOTH, 'local'] : ['local', BOTH])
    }
  })
})

describe('work with several causes', () => {
  it.each([
    ['the same computer', [PHONE, PHONE], PHONE],
    ['two devices', [PHONE, LAPTOP], `mixed:${PHONE}+${LAPTOP}`],
    ['mixed work and one of its devices again', [`mixed:local+${PHONE}`, PHONE], BOTH],
    ['this computer and one not known', ['local', 'unknown'], 'unknown'],
    ['nothing', [], 'unknown']
  ] as Array<[string, Starter[], Starter]>)('from %s', (_from, starters, expected) => {
    expect(commonStarter(starters)).toBe(expected)
  })

  it.each([
    ['a tag in a turn of one device', { starter: PHONE }, PHONE],
    ['a tag in a turn nobody knows the start of', { starter: 'unknown' }, 'unknown'],
    ['a thread on another computer', { node: LAPTOP, starter: LAPTOP }, LAPTOP],
    ['a thread there that a third device also wrote in', { node: LAPTOP, starter: commonStarter([LAPTOP, PHONE]) }, commonStarter([LAPTOP, PHONE])]
  ] as Array<[string, object, Starter]>)('the bot turn for a message of %s', async (_from, said, expected) => {
    const { f, botId } = await botWorld('local')
    await f.bots.threadMessage(botId, 'thread-1', { message: 'Which branch?', title: 'Fix it', requestKey: 'k1', tagged: true, ...said })
    await flush()
    expect(f.store.activationByKey('threadmsg:thread-1:k1')!.trigger.starter).toBe(expected)
  })

  it('one wake takes the notes of one starter, and the others wait for a turn of theirs', () => {
    for (const [second, waiting] of [[LAPTOP, 1], [PHONE, 0]] as const) {
      const w = engineWorld()
      postNote(w.f.engine, 'note-1', note('run-1'), 'idle', PHONE)
      postNote(w.f.engine, 'note-2', note('run-2'), 'idle', second)
      const first = w.run(w.f.reconciler.runOnce().wakes.wakes[0]!)
      expect([first.starter, w.f.engine.inbox.listPending('idle').length]).toEqual([PHONE, waiting])
      w.f.engine.markStarting(first.runId)
      w.f.engine.markTerminal(first.runId, 'completed')
      expect(w.f.reconciler.runOnce().wakes.wakes.map((runId) => w.run(runId).starter)).toEqual(waiting ? [second] : [])
    }
  })
})

it('reads back only what a starter can be', () => {
  for (const starter of [...STARTERS, LAPTOP]) expect(readStarter(starter)).toBe(starter)
  for (const other of [undefined, null, '', 'phone', 'nod_short', 'LOCAL', 7, {}]) expect(readStarter(other)).toBe('unknown')
})
