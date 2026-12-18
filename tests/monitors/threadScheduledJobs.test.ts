/**
 * The scheduled jobs a thread's agent made show with that thread's background work (`thread.backgroundWork`), as a
 * profile opens it (`MmsProfileServices`, its real scheduler): listed when made, marked when paused, gone when deleted
 * or ended, and the thread is told each time. They outlive the thread, so they never make it busy and never hold its
 * archive.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { scheduledJobsByThread } from '../../src/mms/scheduled/threadJobs'
import type { ScheduledJob } from '../../src/shared/types'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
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
})
