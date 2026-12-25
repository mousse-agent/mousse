import { isStricter, LOOSER_THREAD, permissionModeFixed, UNFIXED_THREAD, type PermissionMode } from './permissionMode'
import type { ScheduledJob, Thread } from './types'

/** What of a job says where its runs happen and in which mode. */
export type ScheduledJobPlace = Pick<ScheduledJob, 'threadId' | 'workspace' | 'bot' | 'permissionMode'>

/**
 * Whether the job opens a new thread for each run: it then holds the mode those threads get (`ScheduledJob.permissionMode`).
 * One that runs in a thread (its own, or the owner of its worktree) runs in that thread's mode, and a bot's in its bot's.
 */
export function opensThreads(job: Pick<ScheduledJob, 'threadId' | 'workspace' | 'bot'>): boolean {
  return !job.bot && !job.threadId && job.workspace?.kind !== 'worktree'
}

/**
 * Why an agent in `mode` may not make, change or start `job`, or undefined when it may: its runs may do more than the
 * agent. In a `thread` whose mode a person can still pick they could, so that one takes no job from it yet.
 */
export function jobRefusal(mode: PermissionMode, job: ScheduledJobPlace, threadMode: (threadId?: string) => PermissionMode, thread: Thread | undefined): string | undefined {
  // A job in a worktree without its thread finds that as it runs, in whatever mode it has.
  const runsIn = opensThreads(job) ? job.permissionMode ?? threadMode() : job.threadId ? threadMode(job.threadId) : 'full'
  if (isStricter(mode, runsIn)) return LOOSER_THREAD
  return mode !== 'full' && thread && !permissionModeFixed(thread) ? UNFIXED_THREAD : undefined
}

/** A prompt that starts with `/` runs a workflow, not a turn of an agent. */
export function isWorkflowPrompt(prompt: string | undefined): boolean {
  return typeof prompt === 'string' && prompt.trim().startsWith('/')
}
