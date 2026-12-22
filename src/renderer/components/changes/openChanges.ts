import { isSideChatThread } from '../../../shared/threadLineage'
import { openThread } from '../../lib/openThread'
import { openSurface } from '../../lib/surfaces'
import { useAppStore } from '../../stores/appStore'
import { useChangesStore } from '../../stores/changesStore'
import { readWorkspaceAvailability } from '../review/reviewData'
import { openTurnFile } from './turnFileOpen'

/** The thread whose Changes tab shows what `threadId` changed: its own, or for a side chat its parent's. */
function changesThread(threadId: string): string {
  const thread = useAppStore.getState().threads.find((entry) => entry.id === threadId)
  return (thread && isSideChatThread(thread) && thread.lineage?.parentThreadId) || threadId
}

/**
 * Opens a turn's changes in the Changes tab from a chat edit line or the changed-files summary under a turn. A summary
 * without a turn id (a transcript from before turns were recorded) opens the whole thread. A thread with no worktree
 * of its own has no turns, so the tab opens on its uncommitted changes.
 *
 * With `file` (a file row was clicked: the path the agent wrote, absolute or relative to the worktree) the file opens
 * wherever it can be seen: in the Changes tab when its list has it, otherwise as a diff against its own repository,
 * in the Files tab, or with a line saying it is gone (`turnFileOpen`).
 *
 * The Changes tab is the open thread's, so a turn of a subagent shown beside it opens the subagent first. A side chat
 * lives only in its parent's panel and works in its parent's folder: the parent stays open, and its own changes show,
 * which hold the side chat's.
 */
export async function openTurnInChanges(threadId: string | null, turnId: string | undefined, file?: string): Promise<void> {
  const shown = threadId && changesThread(threadId)
  if (shown && useAppStore.getState().activeThreadId !== shown) {
    await openThread(shown)
    if (useAppStore.getState().activeThreadId !== shown) return
  }
  // A side chat's turn is not one of its parent's.
  const turn = shown === threadId ? turnId : undefined
  if (threadId && shown && file) return openTurnFile(shown, turn, file, threadId)
  if (!shown || (await readWorkspaceAvailability(shown)) !== 'own') {
    openSurface('git')
    return
  }
  const store = useChangesStore.getState()
  if (turn) store.openTurn(shown, turn)
  else store.openThread(shown)
  openSurface('git')
}
