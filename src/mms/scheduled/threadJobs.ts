import type { BackgroundScheduledJob } from '../../shared/backgroundWork'
import type { ScheduledJob } from '../../shared/types'
import { isExpired } from './agentJobLimits'

/** A job's name in the thread's background work is cut to this many characters. */
const NAME_CHARS = 120

/**
 * The scheduled jobs each thread's agent made (`createdBy.threadId`), as its background work lists them: those still on
 * or paused, soonest first and paused ones last. A bot's schedules, drafts, and jobs that ended (a spent repeat, a time
 * up) are left out.
 */
export function scheduledJobsByThread(jobs: readonly ScheduledJob[], now: Date = new Date()): Map<string, BackgroundScheduledJob[]> {
  const byThread = new Map<string, BackgroundScheduledJob[]>()
  for (const job of jobs) {
    const threadId = job.createdBy?.threadId
    if (!threadId || job.bot || job.draft || job.state === 'completed' || isExpired(job, now)) continue
    const paused = !job.enabled || job.state === 'paused'
    const name = oneLine(job.name) || oneLine(job.prompt) || 'Scheduled job'
    const entry: BackgroundScheduledJob = { id: job.id, name, schedule: job.schedule, nextRunAt: paused ? null : job.nextRunAt, ...(paused ? { paused: true as const } : {}) }
    const list = byThread.get(threadId)
    if (list) list.push(entry)
    else byThread.set(threadId, [entry])
  }
  for (const list of byThread.values()) list.sort(soonestFirst)
  return byThread
}

const oneLine = (text: string | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_CHARS)

/** Due ones by their next run, then those with no next run (run only when started), then paused ones. */
function soonestFirst(a: BackgroundScheduledJob, b: BackgroundScheduledJob): number {
  const rank = (job: BackgroundScheduledJob) => (job.paused ? 2 : job.nextRunAt ? 0 : 1)
  return rank(a) - rank(b) || (a.nextRunAt ?? '').localeCompare(b.nextRunAt ?? '') || a.name.localeCompare(b.name)
}
