import type { BackgroundScheduledJob } from '../../../shared/backgroundWork'
import { describeSchedule, relativeWhen } from '../../../shared/scheduleLabel'
import { useBackgroundWork } from '../../hooks/useBackgroundWork'
import { useNewDay } from '../../hooks/useNewDay'
import { useAppStore } from '../../stores/appStore'
import { openAutomationRuns } from '../automations/inbox/inboxStore'
import { SideCardSection, type SideCardSectionContext } from './SideCardSection'
import './lineage.css'

/** What a job's row says on its right: "Paused", or when it runs next ("tomorrow 9:00"); nothing when nothing is due. */
export function jobStatus(job: BackgroundScheduledJob, now: Date = new Date()): string {
  if (job.paused) return 'Paused'
  return job.nextRunAt ? relativeWhen(job.nextRunAt, now) : ''
}

function ScheduledJobRow({ job, onOpen }: { job: BackgroundScheduledJob; onOpen?: (jobId: string) => void }) {
  const cadence = describeSchedule(job.schedule)
  const status = jobStatus(job)
  const body = (
    <>
      <span className="lineage-text">
        <span className="lineage-name">{job.name}</span>
        <span className="lineage-model">{cadence}</span>
      </span>
      {status && <span className="lineage-status" title={job.paused ? undefined : `Runs next ${status}`}>{status}</span>}
    </>
  )
  return (
    <li className="lineage-item">
      {onOpen ? (
        <button type="button" className="lineage-row" title={`Open ${job.name} in Automations`} onClick={() => onOpen(job.id)}>
          {body}
        </button>
      ) : (
        <div className="lineage-row" title={job.name}>{body}</div>
      )}
    </li>
  )
}

/**
 * The scheduled jobs an agent in this thread made, one row each (name, cadence, next run or Paused). A row opens its job
 * in Automations, where it is changed, paused or deleted; a thread on another computer keeps its jobs there, so its
 * rows only show. Renders nothing for none.
 */
export function ScheduledJobsList({ jobs, onOpen }: { jobs: readonly BackgroundScheduledJob[]; onOpen?: (jobId: string) => void }) {
  if (jobs.length === 0) return null
  return (
    <ul className="lineage-list">
      {jobs.map((job) => <ScheduledJobRow key={job.id} job={job} {...(onOpen ? { onOpen } : {})} />)}
    </ul>
  )
}

/**
 * Scheduled jobs: the jobs this thread's agent set up with `schedule_create`, from the thread's background work (the
 * same picture the status row above the composer lists). They outlive the thread. Nothing shows while there are none.
 */
export function ScheduledJobsSection({ threadId }: SideCardSectionContext) {
  const work = useBackgroundWork(threadId)
  const remote = useAppStore((state) => Boolean(threadId && state.threads.find((thread) => thread.id === threadId)?.node))
  const jobs = work?.jobs ?? []
  // "tomorrow 9:00" becomes "9:00" at midnight.
  useNewDay(jobs.length > 0)
  if (jobs.length === 0) return null
  return (
    <SideCardSection title="Scheduled jobs" threadId={threadId}>
      <ScheduledJobsList jobs={jobs} {...(remote ? {} : { onOpen: openAutomationRuns })} />
    </SideCardSection>
  )
}
