import type { ComposerWorkspace } from './newThread'
import { workspaceWithIncognito } from './newThread'
import { useAppStore } from '../stores/appStore'
import { incognitoGone } from './incognitoIds'

/**
 * The one way out of an incognito chat or a new chat with Incognito on (issue #3164). Leaving it, or turning Incognito
 * off, first discards everything it holds (`discardIncognitoContents`); only then does a flag or the selection change,
 * so nothing it held is ever kept or written as an ordinary draft's.
 */

/**
 * Discards what is held under `key` (a thread id, or `__blank__` for the blank new chat): its text, pasted files and
 * voice notes, browser chips, queued edits and staged files (`incognitoGone`, which each holder hears).
 */
export function discardIncognitoContents(key: string): void {
  incognitoGone(key)
  // Leaving a chat, the composer gives back what was typed since typing last rested once it has drawn the next one,
  // after this: that text goes too, unless the chat or draft is on screen again by then (Undo, or Incognito turned off
  // in place).
  setTimeout(() => {
    const state = useAppStore.getState()
    if ((state.openingThreadId ?? state.activeThreadId ?? '__blank__') === key) return
    const threadId = key === '__blank__' ? null : key
    state.clearComposerDraft(threadId)
    state.clearComposerReferences(threadId)
  }, 0)
}

/**
 * Turns Incognito off in a new chat's draft (an empty thread's, or the blank one's for `null`): what it holds goes
 * first, then the draft from before it was turned on comes back. Returns the draft as it is now.
 */
export function turnIncognitoOff(threadId: string | null): ComposerWorkspace | undefined {
  const key = threadId ?? '__blank__'
  const draft = useAppStore.getState().composerWorkspaceDrafts[key]
  if (!draft?.incognito) return draft
  discardIncognitoContents(key)
  const off = workspaceWithIncognito(draft, false)
  useAppStore.getState().setComposerWorkspaceDraft(threadId, off)
  return off
}
