import { isThreadStarted } from '../../shared/threadTitle'
import { openSubagentParentRow } from '../../shared/threadLineage'
import type { Thread } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { useChatsStore } from '../stores/chatsStore'
import { botThreadShownNow } from './botThread'

/**
 * A thread this window showed, by the id of its row in the lists: a subagent's thread counts as the row it sits under.
 * `archived`: it was archived already when it was opened.
 */
export interface UsedThread {
  id: string
  archived?: true
}

/** The thread on screen and the one before it: one of the two is always the last one that is not open. */
const USED_THREADS = 2

/**
 * The threads used last, newest first, with `shownId` on screen. A chat with no message sent yet is not used, and
 * counts from its first message. `opened`: it came on screen now, rather than being there already.
 */
export function withUsedThread(used: readonly UsedThread[], shownId: string, threads: readonly Thread[], opened: boolean): readonly UsedThread[] {
  if (!opened && used[0]?.id === shownId) return used
  const id = openSubagentParentRow(shownId, threads) ?? shownId
  const thread = threads.find((entry) => entry.id === id)
  if (!thread || !isThreadStarted(thread)) return used
  const archived = Boolean(thread.archivedAt)
  if (used[0]?.id === id && (!opened || Boolean(used[0].archived) === archived)) return used
  return [{ id, ...(archived ? { archived } : {}) }, ...used.filter((entry) => entry.id !== id)].slice(0, USED_THREADS)
}

let shown: string | null = null

function noteShownThread(): void {
  const state = useAppStore.getState()
  // The same thread the list shows as open, once it is on screen: none beside a bot's or a Group's chat.
  const now = state.sidebarMode === 'projects' || botThreadShownNow() ? state.activeThreadId : null
  const opened = now !== shown
  shown = now
  if (now === null) return
  const usedThreads = withUsedThread(state.usedThreads, now, state.threads, opened)
  if (usedThreads !== state.usedThreads) useAppStore.setState({ usedThreads })
}

useAppStore.subscribe((state, previous) => {
  if (state.activeThreadId !== previous.activeThreadId || state.sidebarMode !== previous.sidebarMode || state.threads !== previous.threads) noteShownThread()
})
useChatsStore.subscribe((state, previous) => {
  if (state.botThread !== previous.botThread || state.activeBotId !== previous.activeBotId) noteShownThread()
})

/** The thread used last beside the one open in the list (`openRowId`, null for none): its row is marked a little. */
export function useLastUsedThread(openRowId: string | null): UsedThread | undefined {
  return useAppStore((state) => state.usedThreads.find((used) => used.id !== openRowId))
}

/** Whether `thread`'s row has the mark. Archiving a thread takes it away; one opened from Archived keeps it there. */
export function isLastUsedThread(used: UsedThread | undefined, thread: Thread): boolean {
  return used?.id === thread.id && isThreadStarted(thread) && (!thread.archivedAt || used.archived === true)
}
