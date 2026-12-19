import type { GitScope } from '../../shared/types'

/**
 * Daemon parameters for a Git mutation. A thread working in its own worktree is named by the thread,
 * so the daemon applies the thread rules there; any other folder is named by its project.
 * The scope comes from the renderer, so anything but a string id is ignored.
 */
export function daemonGitParams(scope: GitScope | null | undefined, args: Record<string, unknown> = {}): Record<string, unknown> {
  const threadId = typeof scope?.workspaceThreadId === 'string' && scope.workspaceThreadId ? scope.workspaceThreadId : undefined
  const projectId = typeof scope?.projectId === 'string' && scope.projectId ? scope.projectId : undefined
  return threadId ? { ...args, threadId } : { ...args, projectId }
}

/**
 * {@link daemonGitParams} for a Git panel read, with the worktree generation the window
 * looked up (a rebuilt worktree is refused, not read as the old one) and a Retry's number (a fresh read, never one
 * already in flight).
 */
export function daemonGitReadParams(scope: GitScope | null | undefined, args: Record<string, unknown> = {}): Record<string, unknown> {
  const params = daemonGitParams(scope, args)
  if (!scope) return params
  const { workspaceGeneration, attempt: retry } = scope
  const generation = Number.isSafeInteger(workspaceGeneration) && params.threadId ? { workspaceGeneration } : {}
  const attempt = Number.isSafeInteger(retry) ? { attempt: retry } : {}
  return { ...params, ...generation, ...attempt }
}
