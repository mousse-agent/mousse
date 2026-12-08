import type { ChangeReceipt, ThreadAction } from '../../shared/threadActions'
import type { UndoRetentionPolicy } from '../../shared/undoRetention'
import { isPromptHistory, PROMPT_HISTORY_VIEW, promptHistoryOf, type PromptHistory } from '../../shared/promptHistory'
import { useAppStore } from '../stores/appStore'

export interface ThreadActionHistory {
  undoTarget?: { actionId: string; turnId: string; messageId: string; journalGeneration: number }
  redoTarget?: { actionId: string; turnId: string; journalGeneration: number }
  undoUnavailableReason?: string
  actions: ThreadAction[]
  receipts: ChangeReceipt[]
  journalGeneration: number
  activeBranchId?: string
  retentionPolicy?: UndoRetentionPolicy
  /** The versions of each edited prompt the conversation shows (`turnId`), oldest first; `current` is the shown one. */
  promptVersions?: Array<{ turnId: string; versions: string[]; current: number }>
  /** No prompt can be edited (a thread with no Git worktree); see `PromptHistorySource.editsUnavailable`. */
  editsUnavailable?: true
}
const reads = new Map<string, { at: number; promise: Promise<ThreadActionHistory> }>()
let profileEpoch = 0
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) { profileEpoch++; reads.clear() }
})
export function invalidateThreadActionHistory(threadId: string): void {
  reads.delete(`${useAppStore.getState().profileId}\0${threadId}`)
}
/** Coalesce a history mounted in many message rows into one task-level request. */
export function readThreadActionHistory(threadId: string, refresh = false): Promise<ThreadActionHistory> {
  const profileId = useAppStore.getState().profileId, epoch = profileEpoch
  const key = `${profileId}\0${threadId}`
  const now = Date.now(), previous = reads.get(key)
  if (previous && (!refresh && now - previous.at < 3000 || previous.at === Infinity)) return previous.promise
  const entry = { at: Infinity, promise: Promise.resolve({} as ThreadActionHistory) }
  entry.promise = window.mousse.actions.list(threadId).then((result) => {
    if (epoch !== profileEpoch || profileId !== useAppStore.getState().profileId) throw new Error('Task history belongs to a previous profile binding.')
    entry.at = Date.now()
    return result as ThreadActionHistory
  }).catch((error) => { if (reads.get(key) === entry) reads.delete(key); throw error })
  reads.set(key, entry)
  // Do not retain every historical task in a long-lived renderer.
  if (reads.size > 50) for (const [id, value] of reads) if (id !== key && value.at !== Infinity) { reads.delete(id); break }
  return entry.promise
}

/**
 * What the thread's prompts show (Undo, Redo, Edit, versions), read from the service now. A service or computer from
 * before the prompts' view answers the whole history, which is summarized here.
 */
export async function readPromptHistory(threadId: string): Promise<PromptHistory> {
  const profileId = useAppStore.getState().profileId, epoch = profileEpoch
  const result = await window.mousse.actions.list(threadId, { view: PROMPT_HISTORY_VIEW })
  if (epoch !== profileEpoch || profileId !== useAppStore.getState().profileId) throw new Error('Task history belongs to a previous profile binding.')
  return isPromptHistory(result) ? result : promptHistoryOf(result as ThreadActionHistory)
}
