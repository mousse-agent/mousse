import { ThreadJournal } from '../data/ThreadJournal'
import { ThreadActionService } from './ThreadActionService'
import { withGitMutationLocks } from './GitOperationCoordinator'
import { abortKeepingCopy } from './abortKeepingCopy'
import { assertNoAgentWorks } from '../git/agentFolders'
import { gitAsync, requireCleanAsync, tryGitAsync } from './git'
import type { KeptCopy } from './keptCopies'
import { leftMergeRefusalAsync } from './leftMerge'

/** Abort only the Git sequencer belonging to the selected durable operation. */
export class ManagedConflictService {
  constructor(private readonly threadDirectory: string) {}

  /**
   * Aborts the operation's merge or revert. What the abort writes over is kept first as one of the thread's copies
   * (`abortKeepingCopy`, operation `git-abort`), which expires after the thread's Undo window; the copy is returned, with
   * its ref as `preservedRef` and the repository's top folder its paths are relative to (`top`).
   */
  async abort(workspacePath: string, operationId: string): Promise<{ preservedRef: string; top: string; kind: 'merge' | 'revert'; kept: KeptCopy }> {
    return withGitMutationLocks(this.threadDirectory, workspacePath, 'operation-abort', async () => {
      await assertNoAgentWorks(workspacePath)
      const journal = new ThreadJournal(this.threadDirectory)
      const record = journal.latestByOperation().get(operationId)
      // A merge an older version left in progress stays abortable after its record was cancelled on upgrade.
      const leftMerge = record?.state === 'cancelled' && typeof (record.details as { mergeInProgress?: unknown } | undefined)?.mergeInProgress === 'string'
      if (!record || (record.state !== 'recovery_required' && !leftMerge)) throw new Error('No matching operation conflict is active.')
      // A merge an older version left is aborted only while it is that very merge (`leftMergeRefusal`, which the banner
      // shares): one started later, even of the same commit at the same HEAD, is the person's or the agent's. A record that
      // can never be aborted is cleared, so nothing offers it again.
      const refusal = leftMerge ? await leftMergeRefusalAsync(workspacePath, record, journal.history(operationId)) : undefined
      if (refusal) {
        journal.append({ operationId, operationType: record.operationType, state: 'cancelled', details: { mergeNoLongerRecorded: true } })
        throw new Error(refusal)
      }
      const merge = ['publish', 'child-integration', 'change-integration'].includes(record.operationType)
      if (!merge && !['undo', 'redo', 'code-revert'].includes(record.operationType)) throw new Error(`Abort is unavailable for ${record.operationType}`)
      const details = record.details as { preMergeSha?: string; prePublishSha?: string; preUndoSha?: string; startSha?: string; workerHeadSha?: string; currentCommit?: string; actionId?: string }
      const before = details.preMergeSha ?? details.prePublishSha ?? details.preUndoSha ?? details.startSha
      if (!before || await gitAsync(workspacePath, ['rev-parse', 'HEAD']) !== before) throw new Error('Conflict HEAD changed outside the selected operation.')
      const marker = await tryGitAsync(workspacePath, ['rev-parse', '--verify', merge ? 'MERGE_HEAD' : 'REVERT_HEAD'])
      if (!marker.ok) throw new Error('The matching Git sequencer is no longer active.')
      const intent = journal.history(operationId).find((entry) => ['prepared', 'running'].includes(entry.state))
      const sourceSha = (intent?.expectedPreState as { sourceSha?: string } | undefined)?.sourceSha ?? (details as { sourceSha?: string }).sourceSha
      const expected = merge ? details.workerHeadSha ?? sourceSha : details.currentCommit
      if (!expected || marker.stdout !== expected) throw new Error('Git sequencer belongs to another operation.')
      // An abort rewrites conflicted files, edits in them included: they are kept first, so nothing is lost.
      const kind = merge ? 'merge' : 'revert'
      const kept = await abortKeepingCopy({ owner: this.threadDirectory, top: await gitAsync(workspacePath, ['rev-parse', '--show-toplevel']), kind, action: 'Abort', abort: async (beforeStart) => {
        const result = await tryGitAsync(workspacePath, [kind, '--abort'], undefined, { beforeStart })
        if (!result.ok) throw new Error(result.stderr || 'Unable to abort the operation conflict.')
      } })
      if (!kept) throw new Error('The matching Git sequencer is no longer active.')
      const { ref: preservedRef, top } = kept
      // The merge is gone; what else the folder holds is someone's work and stays as it is.
      if (!leftMerge) await requireCleanAsync(workspacePath, 'Thread workspace after abort')
      if (['undo', 'redo'].includes(record.operationType)) {
        const actions = new ThreadActionService(this.threadDirectory)
        const all = actions.list(); const target = all.find((item) => item.id === details.actionId)
        if (target?.state === 'undo_conflict') { target.state = 'completed'; actions.replace(all) }
      }
      journal.append({ operationId, operationType: record.operationType, state: 'cancelled', details: { conflictAborted: true, beforeSha: before, preservedRef } })
      return { preservedRef, top, kind, kept }
    })
  }
}
