import { isAbsolute } from 'node:path'
import type { ReviewRange, ReviewScope, ReviewSide } from '../../shared/review'
import type { ThreadAction } from '../../shared/threadActions'
import type { ChatMessage } from '../../shared/types'
import { commitExistsAsync } from '../git/reviewDiff'
import { samePath } from '../lifecycle/verifiedDelete'
import { inThreadSnapshotScopeAsync } from '../workspace/SnapshotWorkspace'
import { ThreadWorkspaceManager } from '../workspace/ThreadWorkspaceManager'
import { tryGitAsync } from './git'
import { sameTreeAsync } from './snapshots'
import { ThreadActionService } from './ThreadActionService'

export interface ResolvedReviewScope {
  /** The thread's worktree; paths in the review are relative to it. */
  cwd: string
  range: ReviewRange
  /** Why the range cannot be shown. The range is still set so callers can echo it. */
  unavailable?: string
}

const NOT_CHECKPOINTED = 'This turn was not checkpointed'
const NO_LONGER_AVAILABLE = 'Changes no longer available: the turn was undone or its checkpoint expired'

const commit = (sha: string): ReviewSide => ({ kind: 'commit', sha })

/** Match a single merge of a remote-tracking ref, including the shell wrappers recorded by Codex. */
function upstreamRef(command: string): string | undefined {
  const shell = /^(?:"[^"\r\n]*[\\/]powershell\.exe"[ \t]+-Command|(?:\/usr)?\/bin\/(?:bash|sh|zsh)[ \t]+-lc)[ \t]+(['"])([^'"\r\n]+)\1$/i.exec(command.trim())
  const ref = /^git[ \t]+merge[ \t]+--ff-only[ \t]+((?:origin|refs\/remotes\/[\w.-]+)\/[\w.-][\w./-]*)$/.exec(shell?.[2] ?? command.trim())?.[1]
  if (ref) return ref.startsWith('refs/remotes/') ? ref : `refs/remotes/${ref}`
}

/** The imported tip was recorded by Git during this action and is on the end HEAD's first-parent path. */
async function importedTip(cwd: string, action: ThreadAction, messages: readonly ChatMessage[]): Promise<string | undefined> {
  const before = action.git?.headBefore
  if (!before) return undefined
  const candidates = new Set<string>()
  for (const message of messages) {
    const call = message.activity
    if (message.turnId !== action.turnId || message.actionId !== action.id || call?.kind !== 'command' ||
        call.status !== 'done' || call.exitCode !== 0 || !call.cwd || !isAbsolute(call.cwd) ||
        !samePath(cwd, call.cwd)) continue
    const ref = upstreamRef(call.command)
    const at = new Date(call.startedAt)
    if (!ref || !Number.isFinite(at.getTime())) continue
    const update = /^Updating ([0-9a-f]{4,64})\.\.([0-9a-f]{4,64})\r?\nFast-forward\r?$/m.exec(call.output ?? '')
    if (!update || !before.startsWith(update[1]!)) continue
    const matches = action.commits.filter((sha) => sha.startsWith(update[2]!))
    if (matches.length !== 1) continue
    // A local branch can shadow origin/name. Verify the fully qualified remote tip as it was at the merge.
    // Git warns when the reflog does not go back far enough, even if it returns the earliest available SHA.
    const tip = await tryGitAsync(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}@{${at.toISOString()}}^{commit}`])
    if (tip.ok && !tip.stderr.trim() && tip.stdout.trim() === matches[0]) candidates.add(matches[0]!)
  }
  return candidates.size === 1 ? candidates.values().next().value : undefined
}

/**
 * Maps a turn or thread scope to a Git range in the thread's worktree, or, for a folder without Git, in its hidden
 * snapshot store. Returns null when the thread has no ready workspace of its own: only provisioned workspaces and
 * snapshot workspaces are checkpointed, so a thread without one has no turns to review. The working-tree scope does not
 * go through here.
 */
export async function resolveReviewScope(
  threadDirectory: string, scope: ReviewScope, readMessages?: () => readonly ChatMessage[]
): Promise<ResolvedReviewScope | null> {
  const workspace = await new ThreadWorkspaceManager(threadDirectory).loadOrSnapshotAsync()
  if (!workspace || workspace.lifecycle !== 'ready') return null
  const cwd = workspace.worktreePath
  // Read without blocking the daemon, through the thread's hidden store when it has one.
  const exists = (sha: string): Promise<boolean> => inThreadSnapshotScopeAsync(threadDirectory, cwd, () => commitExistsAsync(cwd, sha))

  if (scope.kind === 'thread') {
    // A folder with no worktree has no base commit: the thread starts where its first recorded action did.
    const base = workspace.snapshotOnly
      ? new ThreadActionService(threadDirectory).list().find((item) => item.scope !== 'conversation' && item.startSha)?.startSha
      : workspace.baseSha
    if (!base) return null
    const range: ReviewRange = { from: commit(base), to: { kind: 'worktree' } }
    return await exists(base) ? { cwd, range } : { cwd, range, unavailable: NO_LONGER_AVAILABLE }
  }
  if (scope.kind !== 'turn') return null

  const action = new ThreadActionService(threadDirectory).list().find((item) => item.turnId === scope.turnId && item.scope !== 'conversation')
  if (!action) return { cwd, range: { from: null, to: { kind: 'worktree' } }, unavailable: NOT_CHECKPOINTED }
  // Start from this turn's own snapshots. Only a proved upstream fast-forward can narrow its review range.
  // An unfinished action maps to the working tree although `beginTurn` starts it with endSha === startSha.
  const unfinished = action.state === 'planned' || action.state === 'running' || action.state === 'checkpointing'
  const to: ReviewSide = unfinished ? { kind: 'worktree' } : commit(action.endSha)
  const range: ReviewRange = { from: commit(action.startSha), to }
  const missing = !await exists(action.startSha) || (to.kind === 'commit' && !await exists(to.sha))
  if (missing) return { cwd, range, unavailable: NO_LONGER_AVAILABLE }
  const git = action.git
  if (action.state === 'completed' && action.startSha !== action.endSha && !workspace.snapshotOnly && git?.headBefore && git.headAfter &&
      git.headBefore !== git.headAfter && !git.rewroteHistory && !git.operationInProgress && readMessages) {
    const imported = await importedTip(cwd, action, readMessages())
    if (imported && await exists(imported) && await sameTreeAsync(cwd, action.startSha, git.headBefore, { exact: false })) {
      // Keep the action's original snapshots for Undo. Both the file list and file contents use this review range.
      return { cwd, range: { from: commit(imported), to } }
    }
  }
  return { cwd, range }
}
