import type { Thread } from '../../shared/types'
import { dismissToastByKey, showToast } from '../components/ui/Toast'
import { useAppStore } from '../stores/appStore'
import { INCOGNITO_UNDO_MS, incognitoChatOf, incognitoLeftToastKey, shownThreadId } from './incognitoList'
import { discardIncognitoContents, turnIncognitoOff } from './incognitoDrafts'
import { useThreadHistoryStore } from './threadHistory'
import { selectThread } from './threadActions'
import { isThreadShownOrOpening } from './openThread'
import { errorCodeOf } from './threadSetup'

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
 * with Undo, which shows it again; once the service has deleted it, Undo says it is gone. The toast closes when it is
 * shown again. A new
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
    // A left chat the service deleted keeps its toast for its time: an Undo then says the chat is gone (`undoLeave`),
    // rather than the toast going from under the pointer.
    for (const id of left) if (!state.threads.some((thread) => thread.id === id)) left.delete(id)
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
    const family = familyIds(previousChat, state.threads)
    // What it held goes now (text, files, chips, queued edits, staged files): Undo shows the chat, not an unsent draft.
    for (const id of family) discardIncognitoContents(id)
    forgetInHistory(family)
    if (!state.threads.some((thread) => thread.id === previousChat)) return
    left.add(previousChat)
    showToast({
      key: incognitoLeftToastKey(previousChat),
      message: 'Incognito chat deleted',
      durationMs: INCOGNITO_UNDO_MS,
      action: { label: 'Undo', run: () => void undoLeave(previousChat) }
    })
  })
}

/**
 * A new chat (an empty thread or the blank composer) left with Incognito on and nothing sent: everything kept for it goes,
 * as its placeholder says, before its draft goes back to what it was (`turnIncognitoOff`), so the next New chat there
 * starts without Incognito and without what it held.
 */
function resetUnsentIncognito(threadId: string | null): void {
  const state = useAppStore.getState()
  const draft = state.composerWorkspaceDrafts[threadId ?? '__blank__']
  if (!draft?.incognito) return
  const thread = threadId ? state.threads.find((entry) => entry.id === threadId) : undefined
  // The chat's own thread keeps what it is.
  if (thread?.incognito) return
  turnIncognitoOff(threadId)
  // The composer gives back text typed just before a switch by keyboard once it has drawn the next chat, after this.
  setTimeout(() => {
    const now = useAppStore.getState()
    if (shownThreadId(now) !== threadId && !now.composerWorkspaceDrafts[threadId ?? '__blank__']?.incognito) discardTyped(threadId)
  }, 0)
}

function discardTyped(threadId: string | null): void {
  const state = useAppStore.getState()
  state.clearComposerDraft(threadId)
  state.clearComposerReferences(threadId)
}

function forgetInHistory(ids: ReadonlySet<string>): void {
  useThreadHistoryStore.getState().forget(ids)
}

/** Says a left chat could not be taken back: its delete had begun when Undo was pressed. */
function sayGone(threadId: string): void {
  showToast({ key: `incognito-gone:${threadId}`, message: 'That incognito chat is already gone' })
}

/**
 * Undo: the window takes the chat back first, which cancels its delete, then shows it. A delete that had begun is
 * final (the service answers `deleted`): the chat is said to be gone, and nothing opens. Taken back but not shown (a
 * navigation refused), it is let go again, so it is still deleted.
 */
async function undoLeave(threadId: string): Promise<void> {
  let deleted = false
  try {
    deleted = (await window.mousse.threads.reopen?.(threadId))?.deleted === true
  } catch (error) {
    deleted = errorCodeOf(error) === 'thread_not_found'
  }
  const letGo = () => void window.mousse.threads.focus?.(threadId, false)?.catch(() => undefined)
  if (deleted) {
    sayGone(threadId)
    return
  }
  if (!useAppStore.getState().threads.some((thread) => thread.id === threadId)) {
    letGo()
    sayGone(threadId)
    return
  }
  await selectThread(threadId).catch(() => undefined)
  if (!isThreadShownOrOpening(threadId)) letGo()
}

