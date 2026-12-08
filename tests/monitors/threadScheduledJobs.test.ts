/**
 * The scheduled jobs a thread's agent made show with that thread's background work (`thread.backgroundWork`), as a
 * profile opens it (`MmsProfileServices`, its real scheduler): listed when made, marked when paused, gone when deleted
 * or ended, and the thread is told each time. They outlive the thread, so they never make it busy and never hold its
 * archive.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { scheduledJobsByThread } from '../../src/mms/scheduled/threadJobs'
import type { ScheduledJob } from '../../src/shared/types'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function profile(): MmsProfileServices {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-thread-jobs-')))
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.load(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID(), allowLegacyProjectData: false }
  )
  cleanup.push(() => services.stop())
  return services
}

describe('a thread\'s scheduled jobs in its background work', () => {
  it('are listed when its agent makes one, marked when paused, gone when deleted; the thread is told each time, and is never busy or held from archive by them', () => {
    const services = profile()
    const thread = services.threads.createThread('Planner')
    const other = services.threads.createThread('Other')
    const told: string[] = []
    services.orchestrator.on('background-work', ({ threadId }: { threadId: string }) => told.push(threadId))

    // As `schedule_create` makes it: the scheduler's own create, with the maker recorded.
    const job = services.scheduled.createJob({
      name: 'Check the nightly',
      prompt: 'Read the nightly build log and report failures.',
      schedule: { kind: 'interval', minutes: 120 },
      createdBy: { threadId: thread.id, runId: 'run-1' }
    })
    expect(told).toContain(thread.id)
    expect(told).not.toContain(other.id)
    const listed = services.orchestrator.backgroundWork(thread.id)
    expect(listed.jobs).toEqual([{ id: job.id, name: 'Check the nightly', schedule: { kind: 'interval', minutes: 120 }, nextRunAt: job.nextRunAt }])
    // Shown, never run: nothing in the items, not busy, and archive is not held by it.
    expect(listed.items).toEqual([])
    expect(listed.busy).toBe(false)
    expect(services.orchestrator.archiveBlockers(thread.id)).toEqual([])
    expect(services.orchestrator.backgroundWork(other.id).jobs).toBeUndefined()

    told.length = 0
    services.scheduled.pauseJob(job.id)
    expect(told).toEqual([thread.id])
    expect(services.orchestrator.backgroundWork(thread.id).jobs).toEqual([expect.objectContaining({ id: job.id, paused: true, nextRunAt: null })])

    told.length = 0
    services.scheduled.resumeJob(job.id)
    expect(told).toEqual([thread.id])
    expect(services.orchestrator.backgroundWork(thread.id).jobs?.[0]?.paused).toBeUndefined()

    told.length = 0
    services.scheduled.updateJob(job.id, { name: 'Check the nightly and the beta' })
    expect(told).toEqual([thread.id])
    expect(services.orchestrator.backgroundWork(thread.id).jobs?.[0]?.name).toBe('Check the nightly and the beta')

    told.length = 0
    services.scheduled.deleteJob(job.id)
    expect(told).toEqual([thread.id])
    expect(services.orchestrator.backgroundWork(thread.id).jobs).toBeUndefined()
  })

  it('go when the scheduler ends one at its time, with nothing else changing, and the thread is told', async () => {
    const services = profile()
    const thread = services.threads.createThread('Planner')
    const told: string[] = []
    services.orchestrator.on('background-work', ({ threadId }: { threadId: string }) => told.push(threadId))
    const ends = new Date(Date.now() + 60 * 60_000)
    services.scheduled.createJob({
      name: 'Watch the beta',
      prompt: 'Check the beta channel.',
      schedule: { kind: 'interval', minutes: 24 * 60 },
      createdBy: { threadId: thread.id },
      expiresAt: ends.toISOString()
    })
    expect(services.orchestrator.backgroundWork(thread.id).jobs).toHaveLength(1)

    told.length = 0
    // The next tick after its end: the job ends without a run, as the only change.
    services.scheduled.setClock(() => new Date(ends.getTime() + 60_000))
    await services.scheduled.tickNow()
    expect(told).toContain(thread.id)
    expect(services.orchestrator.backgroundWork(thread.id).jobs).toBeUndefined()
  })
})

describe('which jobs a thread lists', () => {
  const now = new Date('2026-12-04T10:00:00.000Z')
  const job = (id: string, fields: Partial<ScheduledJob> = {}): ScheduledJob => ({
    id,
    name: id,
    prompt: `Do ${id}`,
    schedule: { kind: 'interval', minutes: 60 },
    enabled: true,
    state: 'scheduled',
    nextRunAt: '2026-12-04T11:00:00.000Z',
    createdBy: { threadId: 't1' },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...fields
  }) as ScheduledJob

  it.each([
    ['a job of another thread', job('j', { createdBy: { threadId: 't2' } })],
    ['a job a person made', job('j', { createdBy: undefined })],
    ['a bot\'s schedule', job('j', { bot: { botId: 'b1', scheduleId: 's1' } as ScheduledJob['bot'] })],
    ['a draft', job('j', { draft: { draftId: 'd1' } as ScheduledJob['draft'], enabled: false })],
    ['a job that ended', job('j', { state: 'completed', nextRunAt: null })],
    ['a job whose time is up', job('j', { expiresAt: '2026-12-04T09:00:00.000Z' })],
    ['a job since bound to a private thread, from a shared one', job('j', { threadId: 'private-1' })]
  ])('leaves out %s', (_name, left) => {
    expect(scheduledJobsByThread([left], now, (id) => id.startsWith('private')).get('t1')).toBeUndefined()
  })

  it('keeps a job bound to a private thread in the private thread that made it', () => {
    const made = job('j', { threadId: 'private-2', createdBy: { threadId: 'private-1' } })
    expect(scheduledJobsByThread([made], now, (id) => id.startsWith('private')).get('private-1')).toHaveLength(1)
  })

  it('lists due ones soonest first, then those run only when started, then paused or turned-off ones, each on one line', () => {
    const listed = scheduledJobsByThread([
      job('off', { enabled: false }),
      job('later', { nextRunAt: '2026-12-04T15:00:00.000Z' }),
      job('manual', { schedule: { kind: 'manual' }, nextRunAt: null }),
      job('paused', { state: 'paused' }),
      job('soon', { name: '  Check\n the   deploy ', nextRunAt: '2026-12-04T10:30:00.000Z' }),
      job('unnamed', { name: '', prompt: 'Summarise\nthe inbox', nextRunAt: '2026-12-04T12:00:00.000Z' })
    ], now).get('t1')!
    expect(listed.map((entry) => entry.id)).toEqual(['soon', 'unnamed', 'later', 'manual', 'off', 'paused'])
    expect(listed[0]!.name).toBe('Check the deploy')
    expect(listed[1]!.name).toBe('Summarise the inbox')
    expect(listed.filter((entry) => entry.paused).map((entry) => entry.id)).toEqual(['off', 'paused'])
  })
})
