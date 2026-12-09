import { create } from 'zustand'
import { runWithToast } from './actionToast'
import { readableError } from './errorText'
import { errorCodeOf } from './threadSetup'
import { openStartedThread } from './threadActions'
import { openThreadShown } from './mainAreaAvailable'
import { showToast } from '../components/ui/Toast'
import { useChatsStore } from '../stores/chatsStore'

/**
 * The threads whose title is being regenerated. Kept outside the sidebar, so the sidebar's menu and the
 * "Regenerate title" command share one pending set: either one shows the row as regenerating and neither starts a second.
 */
export const useTitleRegenerationStore = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set() }))

const setPending = (update: (ids: Set<string>) => void) =>
  useTitleRegenerationStore.setState((state) => {
    const ids = new Set(state.ids)
    update(ids)
    return { ids }
  })

export const isRegeneratingTitle = (threadId: string): boolean => useTitleRegenerationStore.getState().ids.has(threadId)

/**
 * Regenerates a thread's title. Does nothing while one is already running for it. A failure shows a toast with Retry;
 * a title that came back the same (`title_unchanged`) shows its own toast.
 */
export async function regenerateThreadTitle(threadId: string): Promise<void> {
  await runWithToast('regenerate the title', async () => {
    if (isRegeneratingTitle(threadId)) return
    setPending((ids) => ids.add(threadId))
    try {
      await window.mousse.threads.regenerateTitle(threadId)
    } catch (error) {
      if (errorCodeOf(error) === 'title_unchanged') {
        showToast({
          message: readableError(error, 'No different title was generated. Kept the current title.'),
          action: { label: 'Retry', run: () => void regenerateThreadTitle(threadId) }
        })
        return
      }
      throw error
    } finally {
      setPending((ids) => ids.delete(threadId))
    }
  }, { retry: true })
}

/**
 * The open thread whose title the command may regenerate: a started thread on screen (a bot's chat pane hides the
 * thread opened before it) that is not a bot's own chat, with none running.
 */
export function regeneratableOpenThreadId(): string | null {
  const thread = openStartedThread()
  if (!thread || !openThreadShown() || isRegeneratingTitle(thread.id)) return null
  if (useChatsStore.getState().snapshot.chats.some((chat) => chat.threadId === thread.id)) return null
  return thread.id
}

/** Regenerate title: the open thread's title, from the palette or a shortcut. */
export function regenerateOpenThreadTitle(): Promise<void> {
  const threadId = regeneratableOpenThreadId()
  return threadId ? regenerateThreadTitle(threadId) : Promise.resolve()
}
