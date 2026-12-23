import { AppError } from '../../shared/errors'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readActions, readActionsCopy, writeActions } from './actionsFile'
import { dirname, join, resolve } from 'node:path'
import { ThreadJournal } from '../data/ThreadJournal'
import type { ConversationBoundary, ThreadAction, ExternalEffect } from '../../shared/threadActions'
import type { ConversationBranchId, WorkspaceActor } from '../../shared/workspace'
import { releaseExecutionLeaseHandle, waitAcquireExecutionLease, type ThreadLeaseHandle } from '../queue/ThreadExecutionLease'
import { RepositoryIdentityError } from '../git/RepositoryIdentity'
import { ThreadWorkspaceManager } from '../workspace/ThreadWorkspaceManager'
import { ChangeReceiptService } from './ChangeReceiptService'
import { assertHeldThreadLease, withGitMutationLocks } from './GitOperationCoordinator'
import { gitWorkCancelled } from '../git/runGitProcess'
import { IN_PROGRESS_GIT_MARKERS } from '../git/gitMarkers'
import { changedPathsAsync, git, gitAsync, tryGitAsync } from './git'
import { coverageNotice, describeGitAsync, turnGapsAsync, readCheckpointSnapshotAsync, releaseCheckpointSnapshotAsync, SnapshotRefusedError, snapshotUncoveredAsync, takeCheckpointSnapshotAsync, takeSnapshotAsync, type Snapshot } from './snapshots'
import { activeHiddenStore } from '../git/hiddenStore'
import { inThreadSnapshotScope, inThreadSnapshotScopeAsync, setSnapshotsOff } from '../workspace/SnapshotWorkspace'
import { turnBoundaryStep } from '../diagnostics/turnBoundary'
import { repositoryFacts } from '../git/repositoryFacts'

export interface RunThreadActionOptions {
  threadId: string
  actor?: WorkspaceActor
  runId?: string
  externalEffects?: ExternalEffect[]
  /** A person's own Git change: refused while an agent works in the folder (`changeFolder`). */
  changesFolder?: boolean
  heldThreadLease?: ThreadLeaseHandle
  turnId: string
  conversationBranchId: ConversationBranchId
  workspacePath: string
  presentationMessageStart: number
  presentationMessageEnd: number
  conversationStartBoundary?: ConversationBoundary
  conversationBoundary: ConversationBoundary
  /** Compare under the owning mutation lock before changing Git or metadata. */
  expectedJournalRevision?: number
  signal?: AbortSignal
  /**
   * `signal` also ends the checkpoint's work, not only its wait for the repository: its Git commands are stopped (and
   * waited for) and the checkpoint is left for recovery. For a stopped turn, which must end in bounded time.
   */
  signalEndsWork?: boolean
  /** Kept on the action as `startNote`; see `ThreadAction.startNote`. */
  startNote?: string
}

export { IN_PROGRESS_GIT_MARKERS }

export class StaleThreadActionRevisionError extends AppError {
  constructor(readonly currentRevision: number) {
    super({ code: 'stale_journal_generation', message: `STALE_JOURNAL_GENERATION:${currentRevision}`, details: { actualRevision: currentRevision }, errorInfo: { category: 'conflict', retryable: false } })
    this.name = 'StaleThreadActionRevisionError'
  }
}

export class ActionExecutionError extends Error {
  constructor(readonly action: ThreadAction, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'ActionExecutionError'
  }
}

/**
 * Where an action starts, as {@link ThreadActionService.snapshotStart} or {@link ThreadActionService.checkTurnStart}
 * found it. `error` is what checking that `startSha` is a commit threw, kept so that `beginTurn` throws it.
 */
export interface TurnStart {
  workspacePath: string
  startSha: string
  /** Why the files could not be snapshotted: `startSha` only stands in for them (`ThreadAction.uncapturedStart`). */
  uncaptured?: string
  error?: unknown
}

export class ThreadActionService {
  private readonly journal: ThreadJournal

  constructor(private readonly threadDirectory: string) {
    this.journal = new ThreadJournal(threadDirectory)
  }

  /** A new list of new objects the caller may change. Parsed from the last read while the file is unchanged (`actionsFile.ts`). */
  list(): ThreadAction[] {
    return readActionsCopy(this.threadDirectory)
  }

  /** The actions as last read, shared and frozen: copy one before changing it. */
  view(): readonly ThreadAction[] {
    return readActions(this.threadDirectory)
  }

  get(actionId: string): ThreadAction | undefined {
    const action = this.view().find((item) => item.id === actionId)
    return action && structuredClone(action)
  }

  latest(branchId: ConversationBranchId): ThreadAction | undefined {
    const actions = this.view()
    let at = actions.length - 1
    while (at >= 0 && actions[at]!.conversationBranchId !== branchId) at -= 1
    const action = actions[at]
    return action && structuredClone(action)
  }

  /** Writes the list, unless the file already holds exactly it (`writeActions`). */
  replace(actions: readonly ThreadAction[]): void {
    writeActions(this.threadDirectory, actions)
  }

  currentRevision(): number {
    return this.journal.latestSequence()
  }

  assertExpectedRevision(expectedRevision?: number): number {
    const current = this.currentRevision()
    if (expectedRevision !== undefined && expectedRevision !== current) {
      throw new StaleThreadActionRevisionError(current)
    }
    return current
  }

  private newAction(options: RunThreadActionOptions, startSha: string, actions: readonly ThreadAction[], uncapturedStart?: string): ThreadAction {
    return {
      id: randomUUID(), turnId: options.turnId, conversationBranchId: options.conversationBranchId,
      actor: options.actor ?? { kind: 'main' }, runId: options.runId,
      parentActionId: actions.filter((item) => item.conversationBranchId === options.conversationBranchId).at(-1)?.id,
      presentationMessageStart: options.presentationMessageStart, presentationMessageEnd: options.presentationMessageEnd,
      conversationStartBoundary: options.conversationStartBoundary, conversationBoundary: options.conversationBoundary,
      startSha, endSha: startSha, commits: [], childIntegrations: [], changedPaths: [],
      externalEffects: options.externalEffects ?? [], reversible: true, state: 'running', createdAt: new Date().toISOString(),
      ...(uncapturedStart ? { uncapturedStart } : {}),
      ...(options.startNote ? { startNote: options.startNote } : {})
    }
  }

  /**
   * Checks without blocking the daemon what `beginTurn` checks of a turn's start: that `startSha` is a commit in the
   * thread's folder. A caller that must not wait inside `beginTurn` (the turn is not registered yet) checks first,
   * where it already waits, and passes the result in.
   */
  async checkTurnStart(workspacePath: string, startSha: string): Promise<TurnStart> {
    try {
      await inThreadSnapshotScopeAsync(this.threadDirectory, workspacePath, () => gitAsync(workspacePath, ['rev-parse', '--verify', `${startSha}^{commit}`]))
      return { workspacePath, startSha }
    } catch (error) {
      return { workspacePath, startSha, error }
    }
  }

  /**
   * Durable intent is established before model execution, under its task lease. `startSha` is the snapshot the turn
   * starts from. With `checked` (what found it, for this folder and start), no Git runs here.
   */
  beginTurn(options: RunThreadActionOptions, startSha: string, checked?: TurnStart): ThreadAction {
    if (options.heldThreadLease) assertHeldThreadLease(this.threadDirectory, options.heldThreadLease)
    const existing = this.view().find((item) => item.turnId === options.turnId)
    if (existing) {
      if (existing.startSha !== startSha || existing.conversationBranchId !== options.conversationBranchId) throw new Error('Turn identity was reused for a different workspace boundary.')
      if (existing.state !== 'running') throw new Error('This turn already has a durable result; model execution must not be replayed.')
      return structuredClone(existing)
    }
    new ChangeReceiptService(this.threadDirectory).assertNoPendingOperation()
    this.assertExpectedRevision(options.expectedJournalRevision)
    if (checked && checked.startSha === startSha && checked.workspacePath === options.workspacePath) {
      if ('error' in checked) throw checked.error
    } else {
      inThreadSnapshotScope(this.threadDirectory, options.workspacePath, () => git(options.workspacePath, ['rev-parse', '--verify', `${startSha}^{commit}`]))
    }
    const actions = this.view()
    const action = this.newAction(options, startSha, actions, checked?.uncaptured)
    this.journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'running', expectedPreState: { startSha, actionId: action.id }, details: { action } })
    this.replace([...actions, action])
    return action
  }

  /**
   * Takes the snapshot the next action starts from and makes it the latest one, so the action covers only what changes
   * after it: an edit the person made before stays when the action is undone. Nothing is committed, switched or staged,
   * and a merge or rebase waiting in the worktree is recorded with the files, not refused. The caller holds the thread
   * lease, as for `beginTurn`.
   */
  async snapshotStart(options: Pick<RunThreadActionOptions, 'threadId' | 'workspacePath' | 'heldThreadLease' | 'signal'>): Promise<TurnStart> {
    return withGitMutationLocks(this.threadDirectory, options.workspacePath, 'turn-start', () => { turnBoundaryStep('locks'); return this.snapshotStartHeld(options) }, options.signal, options.heldThreadLease)
  }

  /** `snapshotStart` for a caller that already holds the mutation locks. */
  async snapshotStartHeld({ threadId, workspacePath }: Pick<RunThreadActionOptions, 'threadId' | 'workspacePath'>): Promise<TurnStart> {
    let snapshot: Snapshot
    try {
      snapshot = await takeSnapshotAsync(workspacePath, { reason: 'before the next action', threadId })
    } catch (error) {
      // No snapshot now never stops the turn. The last recorded one stands in only as a placeholder, and the action says so.
      const metadata = await new ThreadWorkspaceManager(this.threadDirectory).loadOrSnapshotAsync()
      const fallback = metadata?.snapshotSha ?? metadata?.headSha ?? ((await tryGitAsync(workspacePath, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).stdout || undefined)
      if (!fallback) throw error
      return { ...await this.checkTurnStart(workspacePath, fallback), uncaptured: String((error as Error).message ?? error).split(/\r?\n/)[0]! }
    }
    await new ChangeReceiptService(this.threadDirectory).adoptSnapshot(workspacePath, snapshot)
    return { workspacePath, startSha: snapshot.sha }
  }

  /** Checkpoint a turn while the caller owns the execution lease, or acquire it for standalone callers. */
  async checkpointExistingTurn(
    options: RunThreadActionOptions,
    startSha: string,
    state: 'completed' | 'stopped' | 'failed'
  ): Promise<ThreadAction> {
    // Where the turn ended is saved first, under the thread's lease alone: a checkpoint that never gets the repository
    // (or is stopped part way) is recovered with this end, not the boundaries the turn began with.
    if (options.heldThreadLease) this.recordTurnEnd(options, state)
    let locked = false
    try {
      return await withGitMutationLocks(this.threadDirectory, options.workspacePath, 'turn-checkpoint', () => { locked = true; turnBoundaryStep('locks'); return this.checkpointTurnHeld(options, startSha, state) }, options.signal, options.heldThreadLease, options.signalEndsWork ? options.signal : undefined)
    } catch (error) {
      // The agent removed its own workspace (a subagent that cleaned up its worktree after its work landed): there is
      // nothing left to snapshot, and the turn's work is not what failed. Only when Git found no repository before the
      // checkpoint began and no `.git` is left at or above the folder; a repository Git refuses still fails.
      if (locked || !(error instanceof RepositoryIdentityError) || error.capability.reason !== 'not-a-repository' || !workspaceRemoved(options.workspacePath)) throw error
      return this.settleWithoutWorkspace(options, startSha, state)
    }
  }

  /**
   * Ends a turn whose workspace folder is gone: the action ends on the last snapshot recorded (where the turn started),
   * cannot be undone, and says why. Needs only the thread's lease; Git is not run.
   */
  private async settleWithoutWorkspace(options: RunThreadActionOptions, startSha: string, state: 'completed' | 'stopped' | 'failed'): Promise<ThreadAction> {
    const lease = options.heldThreadLease ?? await waitAcquireExecutionLease(this.threadDirectory, { source: 'turn-checkpoint', signal: options.signal })
    try {
      if (options.heldThreadLease) assertHeldThreadLease(this.threadDirectory, lease)
      const actions = this.list()
      const completed = actions.find((item) => item.turnId === options.turnId && item.state !== 'running')
      if (completed) return completed
      let action = actions.find((item) => item.turnId === options.turnId && item.state === 'running')
      if (!action) {
        new ChangeReceiptService(this.threadDirectory).assertNoPendingOperation()
        this.assertExpectedRevision(options.expectedJournalRevision)
        action = this.newAction(options, startSha, actions)
        actions.push(action)
        this.journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'running', expectedPreState: { startSha, actionId: action.id } })
      }
      action.presentationMessageEnd = options.presentationMessageEnd
      action.conversationBoundary = options.conversationBoundary
      action.externalEffects = options.externalEffects ?? action.externalEffects
      if (options.startNote) action.startNote = options.startNote
      action.endSha = action.startSha
      action.commits = []
      action.changedPaths = []
      action.reversible = false
      action.workspaceRemoved = true
      action.notice = 'The workspace folder was removed during this turn, so no snapshot of its end was recorded.'
      action.state = state
      action.completedAt = new Date().toISOString()
      actions.splice(actions.indexOf(action), 1); actions.push(action)
      this.replace(actions)
      this.appendCheckpointCompleted(action, state)
      return action
    } finally {
      if (!options.heldThreadLease) releaseExecutionLeaseHandle(lease)
    }
  }

  /**
   * Saves where a turn ended (`recordTurnEnd`) and nothing else: no repository lease, no Git. For a turn cut off by the
   * service stopping; the next turn's recovery takes its snapshot with this end.
   */
  recordTurnEndOnly(options: RunThreadActionOptions, state: 'completed' | 'stopped' | 'failed'): void {
    if (options.heldThreadLease) this.recordTurnEnd(options, state)
  }

  /**
   * Saves on a running turn's action where the turn ended: its last message, its context boundary, its external effects
   * and the state it ended in, in the action list and in the journal entry that recovery reads. Needs only the thread's
   * lease (as `beginTurn`); nothing in the repository is touched.
   */
  private recordTurnEnd(options: RunThreadActionOptions, state: 'completed' | 'stopped' | 'failed'): void {
    assertHeldThreadLease(this.threadDirectory, options.heldThreadLease!)
    const actions = this.view()
    const found = actions.find((item) => item.turnId === options.turnId && item.state === 'running')
    if (!found) return
    const action = structuredClone(found)
    action.presentationMessageEnd = options.presentationMessageEnd
    action.conversationBoundary = options.conversationBoundary
    action.externalEffects = options.externalEffects ?? action.externalEffects
    if (options.startNote) action.startNote = options.startNote
    this.replace(actions.map((item) => item === found ? action : item))
    this.journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'running', expectedPreState: { startSha: action.startSha, actionId: action.id }, details: { action: structuredClone(action), actionState: state } })
  }

  /** `checkpointExistingTurn` for a caller that already holds the mutation locks. */
  private async checkpointTurnHeld(options: RunThreadActionOptions, startSha: string, state: 'completed' | 'stopped' | 'failed'): Promise<ThreadAction> {
    // The list as it is now; the action this turn changes is copied, the others are written back as they are.
    let actions = this.view()
    const completed = actions.find((item) => item.turnId === options.turnId && item.state !== 'running')
    if (completed) {
      if (completed.startSha !== startSha || completed.conversationBranchId !== options.conversationBranchId || completed.runId !== options.runId ||
          completed.presentationMessageStart !== options.presentationMessageStart || completed.presentationMessageEnd !== options.presentationMessageEnd ||
          !isDeepStrictEqual(completed.conversationBoundary, options.conversationBoundary) || !isDeepStrictEqual(completed.conversationStartBoundary, options.conversationStartBoundary) ||
          !isDeepStrictEqual(completed.actor ?? { kind: 'main' }, options.actor ?? { kind: 'main' })) throw new Error('Turn identity was reused for a different workspace boundary or context payload.')
      if (this.journal.latestOf(completed.id)?.state !== 'completed') throw new Error('Checkpoint result requires operation recovery.')
      return structuredClone(completed)
    }
    const running = actions.find((item) => item.turnId === options.turnId && item.state === 'running')
    let action = running && structuredClone(running)
    if (action) actions = actions.filter((item) => item !== running)
    else {
      new ChangeReceiptService(this.threadDirectory).assertNoPendingOperation()
      this.assertExpectedRevision(options.expectedJournalRevision)
      action = this.newAction(options, startSha, actions)
      this.replace([...actions, action])
      this.journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'running', expectedPreState: { startSha, actionId: action.id } })
    }
    action.presentationMessageEnd = options.presentationMessageEnd
    action.conversationBoundary = options.conversationBoundary
    action.externalEffects = options.externalEffects ?? action.externalEffects
    if (options.startNote) action.startNote = options.startNote
    try {
      await this.checkpoint(options.workspacePath, action, state)
      // Admission order differs from completion order when a turn snapshots before child spawn.
      this.replace([...actions, action])
      this.appendCheckpointCompleted(action, state)
      return action
    } catch (error) {
      this.journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'recovery_required', details: { actionId: action.id, actionState: state, startSha, error: String(error) } })
      throw error
    }
  }

  async runCheckpointedAction<T>(
    options: RunThreadActionOptions,
    mutate: () => Promise<T> | T
  ): Promise<{ result: T; action: ThreadAction }> {
    return withGitMutationLocks(
      this.threadDirectory,
      options.workspacePath,
      options.changesFolder ? { change: 'thread-action' } : 'thread-action',
      async () => {
        new ChangeReceiptService(this.threadDirectory).assertNoPendingOperation()
        const metadata = new ThreadWorkspaceManager(this.threadDirectory).load()
        if (metadata && metadata.lifecycle !== 'ready') throw new Error('Workspace requires recovery before this action.')
        this.assertExpectedRevision(options.expectedJournalRevision)
        const { startSha, uncaptured } = await this.snapshotStartHeld(options)
        const actions = this.list()
        if (actions.some((item) => item.turnId === options.turnId)) throw new Error('This turn already has a durable intent; execution must not be replayed.')
        const action = this.newAction(options, startSha, actions, uncaptured)
        actions.push(action)
        this.replace(actions)
        this.journal.append({
          operationId: action.id,
          operationType: 'action-checkpoint',
          state: 'running',
          expectedPreState: { startSha },
          details: { action: structuredClone(action) }
        })
        let result: T
        try {
          result = await mutate()
        } catch (error) {
          // Whatever the failure left behind is recorded as it is; a snapshot commits nothing, so no hook is bypassed.
          let checkpointComplete = false
          try {
            await this.checkpoint(options.workspacePath, action, 'failed')
            checkpointComplete = true
          } catch (checkpointError) {
            action.state = 'failed'
            action.externalEffects.push({
              kind: 'unknown',
              description: `Partial checkpoint failed: ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}`,
              reversible: false
            })
          }
          this.replace(actions)
          // The mutation's own error is what the caller needs; recovery finishes whatever bookkeeping did not.
          try {
            if (!checkpointComplete) throw new Error('The checkpoint was not recorded.')
            this.appendCheckpointCompleted(action, 'failed')
          } catch (bookkeepingError) {
            this.journal.append({
              operationId: action.id,
              operationType: 'action-checkpoint',
              state: 'recovery_required',
              details: { actionState: action.state, startSha: action.startSha, error: String(bookkeepingError) }
            })
          }
          throw new ActionExecutionError(action, error)
        }
        await this.checkpoint(options.workspacePath, action, 'completed')
        this.replace(actions)
        this.appendCheckpointCompleted(action, 'completed')
        return { result, action }
      },
      options.signal,
      options.heldThreadLease
    )
  }

  /** Recover an interrupted writer as captured code, never replay its model/tools. */
  async recoverPending(workspacePath: string, heldThreadLease?: ThreadLeaseHandle, signal?: AbortSignal): Promise<void> {
    const interrupted = (entry: { operationType: string; state: string }) => entry.operationType === 'action-checkpoint' && ['running', 'prepared', 'git_applied', 'recovery_required'].includes(entry.state)
    // Nothing to finish takes no lock: a worktree the agent removed or emptied does not stop the next turn here.
    if (!this.journal.unsettled().some(interrupted)) return
    return withGitMutationLocks(this.threadDirectory, workspacePath, 'checkpoint-recovery', async () => {
      const receipts = new ChangeReceiptService(this.threadDirectory)
      for (const entry of [...this.journal.unsettled()].reverse()) {
        if (!interrupted(entry)) continue
        const history = this.journal.history(entry.operationId)
        const all = this.list()
        const details = [...history].reverse().map((item) => item.details as { action?: ThreadAction; actionState?: 'completed' | 'stopped' | 'failed'; captured?: Snapshot } | undefined)
        let action = details.find((item) => item?.action)?.action ?? all.find((item) => item.id === entry.operationId)
        if (!action) throw new Error('Interrupted checkpoint has no durable action boundary.')
        action = structuredClone(action)
        const receipt = receipts.list().find((item) => item.operationId === entry.operationId)
        const state = details.find((item) => item?.actionState)?.actionState ?? 'stopped'
        if (receipt) {
          // The snapshot was already taken and recorded; only the action's own record is finished. Files are not touched.
          await receipts.replay(workspacePath, receipt)
          await releaseCheckpointSnapshotAsync(workspacePath, entry.operationId)
          action.receiptId = receipt.id; action.startSha = receipt.beforeSha; action.endSha = receipt.afterSha
          action.commits = receipt.introducedCommits
          action.changedPaths = await changedPathsAsync(workspacePath, action.startSha, action.endSha)
          action.externalEffects = receipt.externalEffects
          if (receipt.git) action.git = receipt.git
          if (receipt.notCovered) action.notCovered = receipt.notCovered
          action.state = state; action.completedAt = receipt.createdAt
        } else {
          // A completed capture belongs to this operation, even if the person saved other files before recovery.
          try {
            const captured = await readCheckpointSnapshotAsync(workspacePath, entry.operationId) ?? details.find((item) => item?.captured)?.captured
            if (captured && !(await tryGitAsync(workspacePath, ['cat-file', '-e', `${captured.sha}^{commit}`])).ok) {
              throw new Error('The interrupted checkpoint snapshot is missing.')
            }
            await this.checkpoint(workspacePath, action, state, captured)
          } catch (error) {
            // The retake failed as well: the operation stays waiting, with what stopped it this time.
            this.journal.append({ operationId: entry.operationId, operationType: entry.operationType, state: 'recovery_required', details: { actionId: action.id, actionState: state, startSha: action.startSha, error: String(error) } })
            throw error
          }
        }
        const index = all.findIndex((item) => item.id === action.id)
        if (index >= 0) all.splice(index, 1)
        all.push(action); this.replace(all)
        this.appendCheckpointCompleted(action, state)
      }
    }, signal, heldThreadLease)
  }

  /**
   * Records the worktree's files as the action's end snapshot and the action's change as a receipt. The branch the
   * thread is on, HEAD and the index are whatever the agent left them; they are described, never checked.
   */
  private async checkpoint(
    workspacePath: string,
    action: ThreadAction,
    state: 'completed' | 'stopped' | 'failed',
    /** The end snapshot an interrupted checkpoint of this action already took (`recoverPending`). */
    taken?: Snapshot
  ): Promise<void> {
    workspacePath = (await repositoryFacts(workspacePath))?.top ?? await gitAsync(workspacePath, ['rev-parse', '--show-toplevel'])
    action.state = 'checkpointing'
    this.journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'prepared', expectedPreState: { startSha: action.startSha }, details: { action, actionState: state } })
    const threadId = (await new ThreadWorkspaceManager(this.threadDirectory).loadOrSnapshotAsync())?.threadId
    let snapshot: Snapshot
    let captured = false
    try {
      snapshot = taken ?? await takeCheckpointSnapshotAsync(workspacePath, { reason: `end of turn ${action.turnId}`, threadId, operationId: action.id })
      captured = !taken
    } catch (error) {
      // A checkpoint that was stopped is not a snapshot that cannot be taken: it fails, and recovery takes it again.
      if (gitWorkCancelled()) throw error
      // A snapshot that cannot be taken never locks the thread: the action ends where it started, says nothing of its
      // files was covered and why, and cannot be undone (there is nothing recorded to restore). A hidden store has no
      // HEAD or branch of the folder's to report.
      const hidden = activeHiddenStore(workspacePath) !== undefined
      const head = hidden ? undefined : (await tryGitAsync(workspacePath, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).stdout || undefined
      const branch = hidden ? undefined : (await tryGitAsync(workspacePath, ['branch', '--show-current'])).stdout || undefined
      const why = error instanceof SnapshotRefusedError ? error.gapReason : `no snapshot could be taken (${String((error as Error).message ?? error).split(/\r?\n/)[0]})`
      snapshot = { sha: action.startSha, tree: await gitAsync(workspacePath, ['rev-parse', `${action.startSha}^{tree}`]), ...(head ? { head } : {}), ...(branch ? { branch } : {}),
        coverageGaps: [{ path: '.', reason: why }] }
      action.reversible = false
      // A folder past what its hidden store keeps: Undo says why until a turn finds it back within bounds.
      if (error instanceof SnapshotRefusedError) setSnapshotsOff(this.threadDirectory, error.message)
    }
    // Recovery can reuse the capture before any receipt or workspace metadata is written.
    if (captured) this.journal.append({
      operationId: action.id, operationType: 'action-checkpoint', state: 'git_applied',
      expectedPreState: { startSha: action.startSha }, details: { action, actionState: state, captured: snapshot }
    })
    // The turn's start could not be captured: the placeholder start is not used. The turn is recorded from its end, so no
    // file is attributed to it and code Undo restores nothing (the conversation still rewinds), and the gap says why.
    if (action.uncapturedStart) {
      action.startSha = snapshot.sha
      snapshot = { ...snapshot, coverageGaps: [{ path: '.', reason: `start of turn not captured: ${action.uncapturedStart}` }, ...(snapshot.coverageGaps ?? [])] }
    }
    // What the start did not cover is the turn's too: a file left out at the start and recorded at the end was not made
    // by the turn, and a file whose exact bytes the start could not hold comes back from it in Git's form only. The
    // turn's gaps are both sides', the start's named as such where the end covered them.
    const startRecord = await snapshotUncoveredAsync(workspacePath, action.startSha)
    const startGaps = [...(startRecord?.gaps ?? []), ...(startRecord?.exactGaps ?? [])]
    if (startGaps.length) {
      const endPaths = new Set((snapshot.coverageGaps ?? []).map((gap) => gap.path))
      const fromStart = startGaps.filter((gap) => !endPaths.has(gap.path)).map((gap) => ({ path: gap.path, reason: `${gap.reason}, at the start of the turn` }))
      if (fromStart.length) snapshot = { ...snapshot, coverageGaps: [...(snapshot.coverageGaps ?? []), ...fromStart] }
    }
    if (snapshot.coverageGaps?.length) {
      const { coverageGaps: _all, ...rest } = snapshot
      const named = await turnGapsAsync(workspacePath, action.startSha, snapshot.sha, _all)
      snapshot = named.length ? { ...rest, coverageGaps: named } : rest
    }
    const { record, commits } = await describeGitAsync(workspacePath, action.startSha, snapshot)
    action.endSha = snapshot.sha
    action.commits = commits
    action.git = record
    const notCovered = coverageNotice(snapshot.coverageGaps)
    if (notCovered) action.notCovered = notCovered
    action.changedPaths = await changedPathsAsync(workspacePath, action.startSha, snapshot.sha)
    turnBoundaryStep('describe')
    action.state = state
    action.completedAt = new Date().toISOString()
    const receipts = new ChangeReceiptService(this.threadDirectory)
    // Changes recorded inside the action (a subagent's result, a nested snapshot) belong to it. A snapshot has no ancestry to test,
    // so the window is the action's own: nothing else writes to this thread while its turn holds the lease.
    const integrations = receipts.list().filter((item) => item.operationId !== action.id && item.createdAt >= action.createdAt && (item.kind === 'integration' || item.kind === 'checkpoint') && item.afterSha !== item.beforeSha)
    action.externalEffects = [...new Map([...action.externalEffects, ...integrations.flatMap((item) => item.externalEffects)].map((effect) => [JSON.stringify(effect), effect])).values()]
    const receipt = await receipts.record(workspacePath, {
      operationId: action.id, kind: 'checkpoint', actor: action.actor ?? { kind: 'main' },
      actionId: action.id, turnId: action.turnId, runId: action.runId,
      beforeSha: action.startSha, afterSha: action.endSha, introducedCommits: action.commits,
      contributions: integrations.map((item) => ({ receiptId: item.id, baseSha: item.beforeSha, resultSha: item.afterSha })),
      externalEffects: action.externalEffects, git: record
    })
    if (captured || taken) await releaseCheckpointSnapshotAsync(workspacePath, action.id)
    action.receiptId = receipt.id
  }

  private appendCheckpointCompleted(
    action: ThreadAction,
    state: 'completed' | 'stopped' | 'failed'
  ): void {
    this.journal.append({
      operationId: action.id,
      operationType: 'action-checkpoint',
      state: 'completed',
      details: {
        actionState: state,
        startSha: action.startSha,
        endSha: action.endSha,
        commits: action.commits
      }
    })
  }
}

/** The folder is gone, or nothing at or above it is a Git repository any more: the workspace was removed, not broken. */
function workspaceRemoved(path: string): boolean {
  if (!existsSync(path)) return true
  for (let at = resolve(path); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return false
    if (dirname(at) === at) return true
  }
}
