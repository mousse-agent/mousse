import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { recordTickerHeartbeat, ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { asCreateScheduledJobInput, asScheduledJobPatch } from '../src/mms/protocol/validators'
import { jobRecordRun, type ScheduledRunEnded } from '../src/shared/automations'
import { tellMeOf } from '../src/shared/types'

const PAST = '2026-01-01T00:00:00.000Z'

describe('Tell me', () => {
  it('reads a job saved before levels as its level, and a value it does not know as Worth a look', () => {
    expect(tellMeOf({})).toBe('look')
    expect(tellMeOf({ tellMe: 'loud' })).toBe('look')
    expect(tellMeOf({ tellMe: 'news' })).toBe('look')
    expect(tellMeOf({ tellMe: 'problems' })).toBe('needs_you')
  })

  it('is accepted on create and change (the old words too), and nothing else is', () => {
    expect(asCreateScheduledJobInput({ name: 'a', prompt: 'b', schedule: { kind: 'manual' }, tellMe: 'every' }).tellMe).toBe('every')
    expect(asScheduledJobPatch({ tellMe: 'problems' }).tellMe).toBe('needs_you')
    expect(asScheduledJobPatch({ tellMe: 'fyi' }).tellMe).toBe('fyi')
    expect(() => asScheduledJobPatch({ tellMe: 'loud' })).toThrow(/needs_you\|look\|fyi\|every/)
  })
})

describe('the scheduler', () => {
  let home: string
  let previousHome: string | undefined
  beforeEach(() => {
    previousHome = process.env.MOUSSE_HOME
    home = mkdtempSync(join(tmpdir(), 'mousse-automations-'))
    process.env.MOUSSE_HOME = home
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })

  const tick = (service: ScheduledJobService) => (service as unknown as { tickOwned: () => Promise<void> }).tickOwned()
  const settle = async (service: ScheduledJobService) => {
    await Promise.all([...(service as unknown as { inFlight: Map<string, Promise<void>> }).inFlight.values()])
  }
  const start = (service: ScheduledJobService) => { (service as unknown as { stopped: boolean }).stopped = false }

  it('keeps an occurrence whose thread is busy due, with its repeat, and runs it on a later tick (#404)', async () => {
    const store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
    let busy = true
    const calls: string[] = []
    const service = new ScheduledJobService({
      runIsolated: async (prompt, ingress) => {
        calls.push(prompt)
        return busy ? { text: '', silent: false, status: 'busy', threadId: ingress?.threadId } : { text: 'Done it.', silent: false }
      }
    }, store)
    start(service)
    const created = store.createJob({ name: 'Workflow', prompt: '/report', schedule: { kind: 'interval', minutes: 60 }, threadId: 't-shared', repeat: { times: 2 } })
    store.updateJob(created.id, { nextRunAt: PAST, state: 'scheduled' })

    await tick(service)
    await settle(service)
    expect(store.getJob(created.id)).toMatchObject({ state: 'scheduled', nextRunAt: PAST, repeat: { times: 2, completed: 0 }, waitingBehind: { threadId: 't-shared' } })
    expect(store.getJob(created.id)?.runHistory).toEqual([])
    expect(store.getJob(created.id)?.runClaim).toBeUndefined()

    busy = false
    await tick(service)
    await settle(service)
    const after = store.getJob(created.id)!
    expect(calls).toHaveLength(2)
    expect(after.runHistory).toEqual([expect.objectContaining({ status: 'ok' })])
    expect(after.repeat).toMatchObject({ completed: 1 })
    expect(after.waitingBehind).toBeUndefined()
    service.stop()
  })

  it('collapses the repeats missed while the computer was off into one run, marked, that runs once', async () => {
    const store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
    const prompts: string[] = []
    const service = new ScheduledJobService({ runIsolated: async (prompt) => { prompts.push(prompt); return { text: 'Bumped.', silent: false } } }, store)
    start(service)
    const daily = store.createJob({ name: 'Deps bump', prompt: 'bump', schedule: { kind: 'cron', expr: '0 3 * * *' } })
    const onTime = store.createJob({ name: 'On time', prompt: 'look', schedule: { kind: 'interval', minutes: 60 } })
    // Off for three days and a bit: the 03:00 four days ago was the one due when it stopped.
    const now = new Date()
    const firstMissed = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 4, 3, 0)
    store.updateJob(daily.id, { nextRunAt: firstMissed.toISOString(), state: 'scheduled' })
    store.updateJob(onTime.id, { nextRunAt: new Date(now.getTime() - 60_000).toISOString(), state: 'scheduled' })
    // Its last tick before it stopped, persisted then.
    recordTickerHeartbeat(true, home, new Date(firstMissed.getTime() - 30_000))
    await tick(service)
    await settle(service)
    expect(prompts.filter((prompt) => prompt.includes('bump'))).toHaveLength(1)
    const after = store.getJob(daily.id)!
    expect(after.runHistory).toHaveLength(1)
    const missed = after.runHistory![0]!.missed!
    expect(missed.since).toBe(firstMissed.toISOString())
    expect(missed.count).toBeGreaterThanOrEqual(4)
    expect(missed.count).toBeLessThanOrEqual(5)
    expect(jobRecordRun(after.runHistory![0]!)).toMatchObject({ state: 'done', missed: { count: missed.count } })
    // The next run is the first after now: nothing of the backlog is left to run.
    expect(Date.parse(after.nextRunAt!)).toBeGreaterThan(Date.now())
    // A run a minute late was not missed.
    expect(store.getJob(onTime.id)!.runHistory![0]!.missed).toBeUndefined()
    service.stop()
  })

  it('never marks a run a busy scheduler delayed as missed while offline, however late', async () => {
    const store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
    const prompts: string[] = []
    const service = new ScheduledJobService({ runIsolated: async (prompt) => { prompts.push(prompt); return { text: 'Done.', silent: false } } }, store)
    start(service)
    const late = store.createJob({ name: 'Late', prompt: 'late', schedule: { kind: 'interval', minutes: 60 } })
    // Due 40 minutes ago, while the scheduler kept ticking (its last tick a minute ago): busy, not offline.
    const now = Date.now()
    store.updateJob(late.id, { nextRunAt: new Date(now - 40 * 60_000).toISOString(), state: 'scheduled' })
    recordTickerHeartbeat(true, home, new Date(now - 60_000))
    await tick(service)
    await settle(service)
    expect(prompts).toEqual(['late'])
    expect(store.getJob(late.id)!.runHistory![0]!.missed).toBeUndefined()
    service.stop()
  })

  it('announces how each run ended once, with whether its Tell me lets it notify', async () => {
    const store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
    const replies = ['[SILENT]', 'Two new comments.']
    const service = new ScheduledJobService({ runIsolated: async () => ({ text: replies.shift()!, silent: false }) }, store)
    start(service)
    const ended: ScheduledRunEnded[] = []
    service.on('runEnded', (event: ScheduledRunEnded) => ended.push(event))
    const created = store.createJob({ name: 'News', prompt: 'look', schedule: { kind: 'interval', minutes: 60 } })
    for (const due of [PAST, '2026-01-01T01:00:00.000Z']) {
      store.updateJob(created.id, { nextRunAt: due, state: 'scheduled' })
      await tick(service)
      await settle(service)
    }
    expect(ended.map((event) => [event.outcome, event.notify])).toEqual([['nothing_new', false], ['done', true]])
    expect(store.getJob(created.id)?.runHistory?.map((record) => jobRecordRun(record).state)).toEqual(['nothing_new', 'done'])
    service.stop()
  })
})
