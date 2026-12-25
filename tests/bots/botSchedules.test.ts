/**
 * Path step 3, "One scheduler": a bot's schedules are automations whose Who is the bot, in the shared scheduled-job
 * store, and the one `ScheduledJobService` claims their occurrences. Each due occurrence is one run activation keyed
 * `sched:<botId>:<scheduleId>:<occurrenceAt>`, so a repeated hand-over (after a crash) inserts nothing. The bot keeps
 * its own rules: skipped while it is paused or its last run of the schedule still waits, at most once a minute, missed occurrences collapse into one, and nothing runs before the bot startup pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type BotJobWhen } from '../../src/mms/scheduled/botJobs'
import { botFixture, createBot, flush, runDispatch, T0, type BotFixture } from './botFixture'

const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  ;({ botId } = await createBot(f, { name: 'Site editor', reply: 'Hi.' }))
})

afterEach(() => {
  vi.restoreAllMocks()
  f.close()
})

/** A schedule every 5 minutes, after the startup pass. */
async function scheduled(prompt = 'Tidy the site.', minutes = 5): Promise<string> {
  const { scheduleId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes }, prompt }, 'owner')
  await f.bots.reconcileOnStartup()
  return scheduleId
}

const runs = () => f.store.listActivations(botId).filter((row) => row.lane === 'run').sort((a, b) => occurrence(a).localeCompare(occurrence(b)))
const occurrence = (row: { trigger: { kind: string } }) => ('occurrenceAt' in row.trigger ? String(row.trigger.occurrenceAt) : '')
const entry = () => f.book.list(botId)[0]!

describe('bot schedules in the shared scheduler', () => {
  it('a schedule whose last run still runs is skipped, never stacked', async () => {
    const tidy = await scheduled()
    const other = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Check links.' }, 'owner').scheduleId
    // The two schedules' runs run side by side.
    await f.tickSchedules(new Date(T0 + 5 * MIN))
    expect(runs().map((row) => row.status)).toEqual(['running', 'running'])
    expect((await f.tickSchedules(new Date(T0 + 10 * MIN))).inserted).toEqual([])
    expect(f.book.list(botId).map((schedule) => [schedule.scheduleId, schedule.skip?.reason])).toEqual(expect.arrayContaining([[tidy, 'previous_run_still_running'], [other, 'previous_run_still_running']]))
  })

  it("a later run ends an earlier run of its schedule that stopped for its owner, but not one the owner's Pause cut off", async () => {
    await scheduled()
    const work = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!.work?.map((item) => item.id)
    await f.tickSchedules(new Date(T0 + 5 * MIN))
    const [cut] = runs()
    // A restart cut its tool call off: it waits for its owner to check what the call did, held on the bot's work list.
    f.store.moveActivation(cut!.id, ['running'], 'paused', { endReason: 'unknown_calls' })
    expect(work()).toEqual([cut!.id])
    // The next occurrence does the same job again, so the held run ends.
    await f.tickSchedules(new Date(T0 + 10 * MIN))
    const next = runs()[1]!
    expect(f.store.activation(cut!.id)).toMatchObject({ status: 'cancelled', endReason: 'superseded' })
    expect(work()).toEqual([next.id])
    // A run the owner's Pause cut off goes on at Resume: a later run leaves it be.
    f.store.moveActivation(next.id, ['running'], 'paused', { endReason: 'owner_paused' })
    await f.tickSchedules(new Date(T0 + 15 * MIN))
    expect(runs()).toHaveLength(3)
    expect(f.store.activation(next.id)).toMatchObject({ status: 'paused', endReason: 'owner_paused' })
  })

  it('a hand-over repeated after a crash inserts nothing and dispatches nothing twice', async () => {
    const scheduleId = await scheduled()
    await f.tickSchedules(new Date(T0 + 5 * MIN))
    const [row] = runs()
    const runId = f.store.dispatch(row!.id, 1)!.runId!
    // The scheduler's move was lost: the same occurrence comes again.
    expect(f.bots.runScheduledOccurrence({ botId, scheduleId, prompt: 'Tidy the site.', occurrenceAt: iso(T0 + 5 * MIN) })).toMatchObject({ kind: 'started' })
    await flush()
    expect(runs()).toHaveLength(1)
    expect(f.store.dispatches(row!.id)).toHaveLength(1)
    expect(f.store.dispatch(row!.id, 1)!.runId).toBe(runId)
  })

  it('an edit from the Automations page keeps Who, Where and May the bot\'s', async () => {
    await scheduled()
    const job = f.scheduler.getJob(entry().jobId)!
    expect(() => f.book.update(job, { selection: { instanceId: 'claude', llmProvider: 'claude', model: 'opus' } }, 'local')).toThrow(/stay the bot's/)
    expect(() => f.book.update(job, { projectId: 'p1' }, 'local')).toThrow(/stay the bot's/)
    expect(() => f.book.update(job, { permissionMode: 'full' }, 'local')).toThrow(/stay the bot's/)
    expect(() => f.book.update(job, { prompt: '/release-notes' }, 'local')).toThrow(/workflow/)
    expect(() => f.book.update(job, { schedule: { kind: 'once', runAt: iso(T0 - MIN) } }, 'local')).toThrow(/in the past/)
    expect(() => f.book.update(job, { schedule: { kind: 'interval', minutes: 0 } }, 'local')).toThrow(/at least 1/)
    f.book.update(job, { name: 'Tidy up', prompt: 'Tidy the blog.', tellMe: 'problems' }, 'local')
    expect(entry()).toMatchObject({ name: 'Tidy up', prompt: 'Tidy the blog.', tellMe: 'needs_you' })
    // The bot's own list shows the same record.
    expect(f.bots.listSchedules(botId)).toEqual([{ scheduleId: entry().scheduleId, label: 'every 5 minutes', nextAt: iso(T0 + 5 * MIN) }])
  })

  it('a paused bot holds one run of its missed occurrences and runs it once on Resume', async () => {
    await scheduled()
    f.bots.pauseBot(botId)
    const { inserted } = await f.tickSchedules(new Date(T0 + 5 * MIN))
    expect(inserted).toHaveLength(1)
    expect(f.store.activation(inserted[0]!)!.status).toBe('queued')
    // Later occurrences while paused never pile up behind it.
    expect((await f.tickSchedules(new Date(T0 + 10 * MIN))).inserted).toEqual([])
    expect((await f.tickSchedules(new Date(T0 + 15 * MIN))).inserted).toEqual([])
    expect(entry()).toMatchObject({ skip: { reason: 'previous_run_still_queued' }, nextAt: iso(T0 + 20 * MIN) })
    expect(f.store.activation(inserted[0]!)!.status).toBe('queued')
    await f.bots.resumeBot(botId)
    expect(f.store.activation(inserted[0]!)!.status).toBe('running')
    expect(f.store.laneActivations(botId, 'run', ['queued', 'running'])).toHaveLength(1)
  })

  it('a schedule paused from the Automations page is not claimed; resuming starts it from now', async () => {
    await scheduled()
    f.scheduler.pauseJob(entry().jobId)
    expect(entry().paused).toBe(true)
    expect((await f.tickSchedules(new Date(T0 + 30 * MIN))).inserted).toEqual([])
    f.scheduler.resumeJob(entry().jobId, 'local')
    expect(entry()).toMatchObject({ paused: false })
  })

  it('a start that fails is tried again by the next tick, never left queued', async () => {
    await scheduled()
    const pump = vi.spyOn(f.bots as unknown as { pump(botId: string): Promise<void> }, 'pump').mockRejectedValue(new Error('SQLITE_BUSY'))
    const { inserted } = await f.tickSchedules(new Date(T0 + 5 * MIN))
    expect(f.store.activation(inserted[0]!)!.status).toBe('queued')
    pump.mockRestore()
    expect((await f.tickSchedules(new Date(T0 + 6 * MIN))).inserted).toEqual([])
    expect(f.store.activation(inserted[0]!)!.status).toBe('running')
  })

  // Tell me floors × every reported level, plus no report (Worth a look).
  const notificationRows = (['needs_you', 'look', 'fyi', 'every'] as const).flatMap((tellMe) =>
    ([undefined, 'quiet', 'fyi', 'look', 'needs_you'] as const).map((level) => ({
      tellMe, level,
      notifies: tellMe === 'every' || (tellMe === 'needs_you' ? level === 'needs_you' : tellMe === 'look' ? level !== 'fyi' && level !== 'quiet' : level !== 'quiet')
    })))
})

describe('a bot automation\'s request URL and one-time run, held until the bot can take them', () => {
  const ownerAdds = (when: BotJobWhen, prompt = 'Look at {{body.title}}.') => f.book.add(botId, { when, prompt }, 'owner', { starter: 'local' })
  const hooked = () => {
    const added = ownerAdds({ kind: 'manual' })
    f.jobStore.setWebhookTrigger(added.jobId, { scheme: 'mousse', secretRef: `scheduled-webhook-${added.jobId}`, createdAt: iso(T0) })
    return added
  }
  let signed = 0
  const send = (jobId: string, title: string) => {
    signed += 1
    return f.jobStore.triggerFromWebhook(jobId, { ts: Math.floor(f.clock.now / 1000), sig: String(signed % 10).repeat(64), body: Buffer.from(JSON.stringify({ title })), now: f.clock.now })
  }
  beforeEach(() => { f.clock.now = Date.now() })

  it('a request that comes before the bots are ready runs once they are', async () => {
    const added = hooked()
    expect(send(added.jobId, 'First')).toMatchObject({ kind: 'accepted' })
    expect((await f.tickSchedules(new Date(f.clock.now))).inserted).toEqual([])
    expect(f.scheduler.getJob(added.jobId)!.pendingTrigger).toBeDefined()
    await f.bots.reconcileOnStartup()
    const { inserted } = await f.tickSchedules(new Date(f.clock.now + 1000))
    expect(inserted).toHaveLength(1)
    expect(f.store.activation(inserted[0]!)!.trigger).toMatchObject({ input: expect.stringContaining('First') })
  })

  it('a request while the bot\'s previous run still goes waits for it, and the next one is answered busy', async () => {
    await f.bots.reconcileOnStartup()
    const added = hooked()
    expect(send(added.jobId, 'First')).toMatchObject({ kind: 'accepted' })
    const [first] = (await f.tickSchedules(new Date(f.clock.now))).inserted
    expect(first).toBeDefined()
    const second = send(added.jobId, 'Second')
    expect(second).toMatchObject({ kind: 'accepted' })
    expect((await f.tickSchedules(new Date(f.clock.now + 1000))).inserted).toEqual([])
    expect(f.scheduler.getJob(added.jobId)!.pendingTrigger).toMatchObject({ occurrenceId: second.kind === 'accepted' ? second.occurrenceId : '' })
    expect(send(added.jobId, 'Third').kind).toBe('pending')
    await runDispatch(f, first!, 1, { text: 'Looked.' })
    const { inserted } = await f.tickSchedules(new Date(f.clock.now + 2000))
    expect(inserted).toHaveLength(1)
    expect(f.store.activation(inserted[0]!)!.trigger).toMatchObject({ input: expect.stringContaining('Second') })
  })

  it("a request's run that stopped for its owner stays when the next request runs: each carries its own message", async () => {
    await f.bots.reconcileOnStartup()
    const added = hooked()
    expect(send(added.jobId, 'First')).toMatchObject({ kind: 'accepted' })
    const [first] = (await f.tickSchedules(new Date(f.clock.now))).inserted
    f.store.moveActivation(first!, ['running'], 'paused', { endReason: 'unknown_calls' })
    expect(send(added.jobId, 'Second')).toMatchObject({ kind: 'accepted' })
    expect((await f.tickSchedules(new Date(f.clock.now + 1000))).inserted).toHaveLength(1)
    expect(f.store.activation(first!)).toMatchObject({ status: 'paused', endReason: 'unknown_calls' })
  })

  it('a one-time automation run early with Run now stays spent through Pause and Resume', async () => {
    await f.bots.reconcileOnStartup()
    const runAt = f.clock.now + 60 * MIN
    const added = ownerAdds({ kind: 'once', runAt: iso(runAt) }, 'Tidy the site.')
    f.scheduler.triggerJob(added.jobId, 'local')
    const [early] = (await f.tickSchedules(new Date(Date.now() + 1000))).inserted
    expect(early).toBeDefined()
    await runDispatch(f, early!, 1, { text: 'Tidied.' })
    expect(f.scheduler.getJob(added.jobId)).toMatchObject({ state: 'completed', nextRunAt: null })
    f.scheduler.pauseJob(added.jobId)
    f.scheduler.resumeJob(added.jobId, 'local')
    expect(f.scheduler.getJob(added.jobId)).toMatchObject({ state: 'completed', nextRunAt: null, enabled: true })
    expect((await f.tickSchedules(new Date(runAt + MIN))).inserted).toEqual([])
  })
})
