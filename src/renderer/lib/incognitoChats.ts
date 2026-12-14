import type { Thread } from '../../shared/types'
import { dismissToastByKey, showToast } from '../components/ui/Toast'
import { useAppStore } from '../stores/appStore'
import { INCOGNITO_UNDO_MS, incognitoChatOf, incognitoLeftToastKey, shownThreadId } from './incognitoList'
import { workspaceWithIncognito } from './newThread'
import { useThreadHistoryStore } from './threadHistory'
import { selectThread } from './threadActions'

type ThreadRef = Pick<Thread, 'id' | 'incognito' | 'lineage'>

/**
 * Incognito chats (`Thread.incognito`) in this window. The service deletes one about 6 s after no window shows it
 * (issue #3164); this window lists it only while it shows it, says it was deleted the moment it leaves it, and offers
 * Undo for that wait: showing it again cancels the delete.
 */

/** The ids of an incognito chat and of every listed thread under it. */
function familyIds(rootId: string, threads: readonly ThreadRef[]): Set<string> {
  return new Set([rootId, ...threads.filter((thread) => thread.lineage?.rootThreadId === rootId).map((thread) => thread.id)])
}

/**
 * Watches the window leave incognito chats: selecting another thread, or the blank new chat. The chat's row goes (the
 * sidebar lists it no longer, `withoutHiddenIncognito`), back and forward forget it, and a toast says it was deleted,
 * with Undo, which shows it again. The toast closes once the service has deleted it, or when it is shown again. A new
 * chat left with Incognito on and nothing sent starts without it next time. Returns what stops it.
 */
export function watchIncognitoLeaves(): () => void {
  const initial = useAppStore.getState()
  let profileId = initial.profileId
  let shown = shownThreadId(initial)
  let shownChat = incognitoChatOf(shown, initial.threads)
  /** Left chats whose toast may still be on screen. */
  const left = new Set<string>()
  return useAppStore.subscribe((state) => {
    if (state.profileId !== profileId) {
      // Another profile's chats are not this list's: nothing of the one before is offered back.
      profileId = state.profileId
      for (const id of left) dismissToastByKey(incognitoLeftToastKey(id))
      left.clear()
      shown = shownThreadId(state)
      shownChat = incognitoChatOf(shown, state.threads)
      return
    }
    // A left chat the service deleted has nothing to undo.
    for (const id of left) {
      if (state.threads.some((thread) => thread.id === id)) continue
      left.delete(id)
      dismissToastByKey(incognitoLeftToastKey(id))
    }
    const nextShown = shownThreadId(state)
    // A chat made for a send is listed after it is shown: it is known as incognito then.
    const nextChat = incognitoChatOf(nextShown, state.threads)
    if (nextShown === shown && nextChat === shownChat) return
    const previous = shown
    const previousChat = shownChat
    shown = nextShown
    shownChat = nextChat
    if (nextShown !== previous) resetUnsentIncognito(previous)
    if (nextChat) {
      left.delete(nextChat)
      dismissToastByKey(incognitoLeftToastKey(nextChat))
    }
    // Only showing another thread, or the blank new chat, leaves it. The same thread no longer incognito (kept) is not.
    if (!previousChat || previousChat === nextChat || nextShown === previous) return
    forgetInHistory(familyIds(previousChat, state.threads))
    if (!state.threads.some((thread) => thread.id === previousChat)) return
    left.add(previousChat)
    showToast({
      key: incognitoLeftToastKey(previousChat),
      message: 'Incognito chat deleted',
      durationMs: INCOGNITO_UNDO_MS,
      action: { label: 'Undo', run: () => void selectThread(previousChat).catch(() => undefined) }
    })
  })
}

/**
 * A new chat (an empty thread or the blank composer) left with Incognito on and nothing sent: its draft goes back to
 * what it was, so the next New chat there starts without Incognito.
 */
function resetUnsentIncognito(threadId: string | null): void {
  const state = useAppStore.getState()
  const draft = state.composerWorkspaceDrafts[threadId ?? '__blank__']
  if (!draft?.incognito) return
  const thread = threadId ? state.threads.find((entry) => entry.id === threadId) : undefined
  // The chat's own thread keeps what it is.
  if (thread?.incognito) return
  state.setComposerWorkspaceDraft(threadId, workspaceWithIncognito(draft, false))
}

function forgetInHistory(ids: ReadonlySet<string>): void {
  useThreadHistoryStore.getState().forget(ids)
}
