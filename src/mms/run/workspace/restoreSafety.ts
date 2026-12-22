import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { isProjectFolderWorkspace, ThreadWorkspaceManager } from '../../workspace/ThreadWorkspaceManager'
import type { ThreadWorkspaceMetadata } from '../../../shared/workspace'
import type { RunCapabilities as ProviderCapabilities } from '../../../shared/harness/types'
import { restoreMode, type RestoreMode } from '../policy/featureGates'

/**
 * Restore safety for undo and code revert (docs/run-engine/SPEC.md §16.3). A file restore needs a
 * workspace the thread owns that no other thread's worktree or live working directory overlaps
 * (realpath containment either way).
 */

/** Where another thread works: its own worktree or the directory its live turn runs in. */
export interface WorkspaceClaim {
  threadId: string
  path: string
  kind: 'worktree' | 'live_cwd'
}

export type RestoreDecision =
  | { action: 'proceed'; mode: RestoreMode }
  | { action: 'refuse'; reason: 'workspace_shared'; message: string; conflicts: WorkspaceClaim[] }

/** `realpath` when the path exists, otherwise the resolved path. */
export function canonicalPath(path: string): string {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

/** One path equals or contains the other, after realpath. */
export function pathsOverlap(left: string, right: string): boolean {
  const a = canonicalPath(left)
  const b = canonicalPath(right)
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`) || b.startsWith(a.endsWith(sep) ? a : `${a}${sep}`)
}

/** The thread's own provisioned worktree: ready, owned by the thread and not the primary checkout. */
export function ownsWorktree(threadId: string, metadata: ThreadWorkspaceMetadata | undefined): metadata is ThreadWorkspaceMetadata {
  if (!metadata || metadata.lifecycle !== 'ready' || metadata.threadId !== threadId) return false
  if ((metadata.provenance?.ownerThreadId ?? metadata.threadId) !== threadId) return false
  const primary = metadata.integrationTarget?.checkoutPath
  return !primary || canonicalPath(primary) !== canonicalPath(metadata.worktreePath)
}

/**
 * The decision for one restore. `others` may be a function, read at most once and only when the
 * ownership check passes.
 */
export function evaluateRestore(input: {
  threadId: string
  caps: ProviderCapabilities | null
  metadata: ThreadWorkspaceMetadata | undefined
  others: WorkspaceClaim[] | (() => WorkspaceClaim[])
}): RestoreDecision {
  if (!ownsWorktree(input.threadId, input.metadata))
    return {
      action: 'refuse',
      reason: 'workspace_shared',
      message: 'Files are restored only in a worktree this thread owns.',
      conflicts: []
    }
  const worktree = input.metadata.worktreePath
  const others = typeof input.others === 'function' ? input.others() : input.others
  // A project folder is shared by design: other threads' records of it never stop a restore, which merges in three
  // ways and keeps what they wrote. Only a turn running there now does.
  const shared = isProjectFolderWorkspace(input.metadata)
  const conflicts = others.filter((claim) => claim.threadId !== input.threadId && (!shared || claim.kind === 'live_cwd') && pathsOverlap(claim.path, worktree))
  if (conflicts.length)
    return {
      action: 'refuse',
      reason: 'workspace_shared',
      message: `Another thread works in this workspace (${conflicts.map((claim) => claim.threadId).join(', ')}); restore refused.`,
      conflicts
    }
  return { action: 'proceed', mode: restoreMode(input.caps) }
}

/** Other threads' provisioned worktrees, read from their workspace metadata. */
export function worktreeClaims(threads: Array<{ threadId: string; threadDirectory: string }>): WorkspaceClaim[] {
  const claims: WorkspaceClaim[] = []
  for (const thread of threads) {
    try {
      const metadata = new ThreadWorkspaceManager(thread.threadDirectory).load()
      if (metadata?.worktreePath) claims.push({ threadId: thread.threadId, path: metadata.worktreePath, kind: 'worktree' })
    } catch {
      // Unreadable metadata names no worktree.
    }
  }
  return claims
}
