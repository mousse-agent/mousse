import type { ScheduledJob } from './types'

/**
 * Whether the job opens a new thread for each run: it then holds the mode those threads get (`ScheduledJob.permissionMode`).
 * One that runs in a thread (its own, or the owner of its worktree) runs in that thread's mode, and a bot's in its bot's.
 */
export function opensThreads(job: Pick<ScheduledJob, 'threadId' | 'workspace' | 'bot'>): boolean {
  return !job.bot && !job.threadId && job.workspace?.kind !== 'worktree'
}

/** A prompt that starts with `/` runs a workflow, not a turn of an agent. */
export function isWorkflowPrompt(prompt: string | undefined): boolean {
  return typeof prompt === 'string' && prompt.trim().startsWith('/')
}
