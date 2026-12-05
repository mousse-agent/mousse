import { isLocalOnlyThread } from '../../shared/threadLineage'
import type { ScheduledJob, Thread } from '../../shared/types'
import type { InboxRun, TuningNote } from '../../shared/automationInbox'
import { threadFolderIsLocalOnly } from '../data/localOnlyThreads'

/**
 * Which automations another of the user's computers may see and change here (over Bridge). A bot's schedule is its
 * bot's, and bots are a Net feature of their own; a private thread (`Thread.localOnly`) or a bot's thread answers as
 * if it did not exist, so an automation bound to one, or added by one, does too.
 */

/**
 * Whether a thread is one other computers never see. A thread in the trash, or deleted for good, is not listed: its
 * lifecycle record says where its folder is, and its own `meta.json` whether it was private; one whose folder is gone
 * counts as private (`threadFolderIsLocalOnly`), so what it held stays hidden as long as it is kept. A thread this
 * computer has no record of at all is not private.
 */
export function privateThreadOf(threads: {
  getThread(id: string): Thread | undefined
  listAllThreads(): Thread[]
  lifecycleStore?: { get(id: string): { location: string } | undefined }
}): (threadId: string) => boolean {
  let all: Thread[] | undefined
  return (threadId) => {
    const thread = threads.getThread(threadId)
    if (!thread) {
      const record = threads.lifecycleStore?.get(threadId)
      return record ? threadFolderIsLocalOnly(record.location, true) : false
    }
    if (thread.botOwned) return true
    all ??= threads.listAllThreads()
    return isLocalOnlyThread(thread, all)
  }
}

/** Whether another computer may see and change this automation. */
export function jobSharedWithComputers(job: ScheduledJob, isPrivate: (threadId: string) => boolean): boolean {
  if (job.bot) return false
  // A draft is this computer's manager's work in progress; it moves once it is an automation.
  if (job.draft) return false
  if (job.threadId && isPrivate(job.threadId)) return false
  // An automation that wakes on a private thread's pull request names that thread and its pull request.
  if (job.trigger?.threadEvent && isPrivate(job.trigger.threadEvent.threadId)) return false
  // One an agent on another computer made names a thread there: a private one never reached this computer.
  if (job.createdBy && !job.createdBy.node && isPrivate(job.createdBy.threadId)) return false
  return true
}

/**
 * Whether another computer may see and act on a run of the inbox: a run of an automation it may see (one deleted since
 * can no longer be checked, so it is not shown), in a thread it may see.
 */
export function runSharedWithComputers(run: Pick<InboxRun, 'jobId' | 'threadId'>, job: ScheduledJob | undefined, isPrivate: (threadId: string) => boolean): boolean {
  if (!job || !jobSharedWithComputers(job, isPrivate)) return false
  return !(run.threadId && isPrivate(run.threadId))
}

/**
 * Whether another computer may see a Tuning note: one of an automation it may see, made on a run it may see (its text
 * quotes the run's report). A note on a run that is gone can no longer be checked, so it is not shown.
 */
export function noteSharedWithComputers(note: Pick<TuningNote, 'jobId' | 'runId'>, job: ScheduledJob | undefined, run: Pick<InboxRun, 'jobId' | 'threadId'> | undefined, isPrivate: (threadId: string) => boolean): boolean {
  if (!job || !jobSharedWithComputers(job, isPrivate)) return false
  if (!note.runId) return true
  return Boolean(run) && runSharedWithComputers(run!, job, isPrivate)
}
