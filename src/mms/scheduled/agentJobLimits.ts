import type { ScheduledJob } from '../../shared/types'

export function isExpired(job: Pick<ScheduledJob, 'expiresAt'>, now: Date = new Date()): boolean {
  if (!job.expiresAt) return false
  const at = Date.parse(job.expiresAt)
  return Number.isFinite(at) && at <= now.getTime()
}
