import { isStricter, LOOSER_THREAD, type PermissionMode } from './permissionMode'
import type { ScheduledJob } from './types'

/** What of a job says where its runs happen and in which mode. */
export type ScheduledJobPlace = Pick<ScheduledJob, 'threadId' | 'workspace' | 'bot' | 'permissionMode'>

/**
 * Whether the job makes the threads it runs in (one it keeps, or a new one for each run): it then holds the mode they get
 * (`ScheduledJob.permissionMode`). One that runs in a chosen thread, or in the owner of its worktree, runs in that thread's
 * mode, and a bot's in its bot's.
 */
export function opensThreads(job: Pick<ScheduledJob, 'threadId' | 'workspace' | 'bot'>): boolean {
  return !job.bot && !job.threadId && job.workspace?.kind !== 'worktree'
}

/** Whether each run gets a new thread: it was chosen, or each run gets a new worktree. */
export function opensThreadEachRun(job: Pick<ScheduledJob, 'threadId' | 'workspace' | 'bot' | 'newThreadEachRun'>): boolean {
  return opensThreads(job) && (job.newThreadEachRun === true || job.workspace?.kind === 'newWorktree')
}

/**
 * Why an agent in `mode` may not make, change or start `job`, or undefined when it may: its runs may do more than the
 * agent. Its saved agent is not looked at: a scheduled one changes nothing without asking a person, whatever its settings
 * (`prepareTrustedToolDispatch`, `askPersonForTool`).
 */
export function jobRefusal(mode: PermissionMode, job: ScheduledJobPlace, threadMode: (threadId?: string) => PermissionMode): string | undefined {
  // A job in a worktree without its thread finds that as it runs, in whatever mode it has.
  const runsIn = opensThreads(job) ? job.permissionMode ?? threadMode() : job.threadId ? threadMode(job.threadId) : 'full'
  return isStricter(mode, runsIn) ? LOOSER_THREAD : undefined
}

/** A prompt that starts with `/` runs a workflow, not a turn of an agent. */
export function isWorkflowPrompt(prompt: string | undefined): boolean {
  return typeof prompt === 'string' && prompt.trim().startsWith('/')
}
