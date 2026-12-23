import { cloneFailureReason, cloneFailureText, cloneVerdict, isCloneFailureReason } from '../../shared/cloneFailure'
import type { CloneStage } from '../../shared/cloneProgress'
import { formatBytes } from '../../shared/storage'
import { formatElapsed, isActive, type GitOperationState } from '../components/git/gitOperationLogic'
import { beginGitOperation, dismissGitOperation, finishGitOperation, reportsNoProgress, useGitOperation, useGitOperationStore } from '../stores/gitOperationStore'
import { readableError } from './errorText'
import { remoteReason } from './remoteComputers'
import { sourceControlClient, THIS_COMPUTER, type CloneInput, type RemoteClone } from './sourceControl'

/** A clone that did not finish: what to tell the person, and what Git printed. */
export class CloneFailure extends Error {
  constructor(message: string, readonly output: readonly string[] = [], readonly cancelled = false) {
    super(message)
  }
}

/** A computer runs one clone at a time, so its clone is followed under the computer's name, whichever dialog started it. */
export const cloneKey = (computer: string): string => `clone:${computer}`

/** The clone running on a computer that this window started, if any. */
export function useRunningClone(computer: string | null): GitOperationState | null {
  const state = useGitOperation(computer === null ? null : cloneKey(computer))
  return state && isActive(state) ? state : null
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The other computer's Mousse does not know `operationId`: it said so before it started anything. */
function knowsNoProgress(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  return code === 'computer_outdated' || (code === 'invalid_params' && textOf(message).includes('operationId'))
}

/** A failed clone in plain words. `computer` names the other computer it ran on. */
export function cloneProblem(error: unknown, computer?: string): CloneFailure {
  const { code, message, details } = (error ?? {}) as { code?: unknown; message?: unknown; details?: { reason?: unknown; gitOutput?: unknown } | null }
  if (code === 'git_cancelled') return new CloneFailure('Clone cancelled', [], true)
  if (code === 'clone_failed') {
    // An older Mousse sends Git's words as the message, and no reason.
    const known = isCloneFailureReason(details?.reason) ? details.reason : undefined
    const printed = known ? (Array.isArray(details?.gitOutput) ? details.gitOutput.map(textOf) : []) : textOf(message).split('\n')
    const output = printed.map((line) => line.trim()).filter(Boolean)
    return new CloneFailure(cloneFailureText(known ?? cloneFailureReason(output.join('\n')), computer, cloneVerdict(output)), output)
  }
  if (code === 'deadline_exceeded') return new CloneFailure(cloneFailureText('time_limit', computer))
  // The connection went while it cloned: that computer goes on without this one.
  if (computer && code === 'outcome_uncertain') return new CloneFailure(`${computer} went offline during the clone, which may still finish there. When it is back, check its projects before you clone again.`)
  return new CloneFailure(computer ? remoteReason(error, computer) : readableError(error, 'Git could not clone the repository.'))
}

/**
 * Clones a repository on this computer or another (`computer` and its name), followed under `cloneKey` while it runs.
 * Every clone of the app goes through here. Rejects with a `CloneFailure`.
 */
export async function cloneOn(computer: string, computerName: string, input: CloneInput): Promise<RemoteClone> {
  const key = cloneKey(computer)
  const other = computer === THIS_COMPUTER ? undefined : computerName
  const running = useGitOperationStore.getState().operations[key]
  if (running && isActive(running)) throw new CloneFailure(cloneFailureText('busy', other))
  dismissGitOperation(key)
  const operationId = beginGitOperation(key, 'clone', Date.now(), { computer })
  try {
    try {
      return await sourceControlClient.clone(computer, { ...input, operationId })
    } catch (error) {
      if (!knowsNoProgress(error)) throw error
      reportsNoProgress(operationId)
      return await sourceControlClient.clone(computer, input)
    }
  } catch (error) {
    throw cloneProblem(error, other)
  } finally {
    // The dialog shows how it ended; nothing stays behind here.
    finishGitOperation(key, operationId, 'done')
  }
}

const STAGE_TEXT: Record<CloneStage, string> = {
  checking: 'Checking GitHub sign-in',
  connecting: 'Connecting to GitHub',
  preparing: 'GitHub is preparing the download',
  downloading: 'Downloading',
  unpacking: 'Unpacking',
  files: 'Checking out files',
  large_files: 'Downloading large files',
  finishing: 'Finishing'
}

/** Silence worth a word: Git reports several times a second while it moves. */
const QUIET_MS = 10_000

export interface CloneView {
  title: string
  /** How much of the stage is done; null when Git does not say. */
  percent: number | null
  /** What was downloaded, how fast, and for how long it has run. */
  facts: string
  /** Said when there is no progress to show. */
  note: string | null
  canCancel: boolean
}

/** What a running clone shows. `computer` names the other computer it runs on. */
export function describeClone(state: GitOperationState, now: number, computer?: string): CloneView {
  const { progress, reportsNothing } = state
  const quiet = now - state.heardAt
  return {
    title: state.cancelling ? 'Cancelling…' : `${progress ? STAGE_TEXT[progress.stage] : computer && !reportsNothing ? `Connecting to ${computer}` : 'Cloning'}…`,
    percent: state.cancelling ? null : progress?.percent ?? null,
    facts: [
      progress?.receivedBytes === undefined ? '' : formatBytes(progress.receivedBytes),
      progress?.bytesPerSecond === undefined ? '' : `${formatBytes(progress.bytesPerSecond)}/s`,
      formatElapsed(now - state.startedAt)
    ].filter(Boolean).join(' · '),
    note: reportsNothing ? `${computer ?? 'This computer'} has an older Mousse that shows no progress and cannot cancel`
      : quiet >= QUIET_MS ? `No news from ${computer ?? 'Git'} for ${formatElapsed(quiet)}` : null,
    canCancel: state.cancellable && !state.cancelling
  }
}
