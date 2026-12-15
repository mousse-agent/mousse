import type { BrowserTabState, Thread } from '../../shared/types'
import type { ComposerWorkspace } from './newThread'
import { isIncognitoThread } from './incognitoIds'

/**
 * Browser tabs of an incognito chat (issue #3164). A tab the person or the agent opens while an incognito chat, or a new
 * chat with Incognito on, is on screen is that chat's own: never a tab kept in every thread. The blank new chat has no
 * thread yet, so its tabs are owned by `BLANK_INCOGNITO_OWNER` until its send makes the chat, which takes them. Such
 * tabs are never saved and close when the chat is discarded or deleted (`appStore`). A tab kept in every thread may
 * still show there, but it does not take the chat's pages: a page it would open there opens in a tab of the chat's
 * instead, and what it shows is not noted for it meanwhile.
 */

/** The owner of the blank new chat's tabs while Incognito is on in it. */
export const BLANK_INCOGNITO_OWNER = '__blank__'

interface ShownChat {
  activeThreadId: string | null
  threads: readonly Pick<Thread, 'id' | 'incognito'>[]
  composerWorkspaceDrafts: Readonly<Record<string, ComposerWorkspace | undefined>>
}

/** The owner of the tabs of the chat on screen when it is incognito (or a new chat with Incognito on); else null. */
export function incognitoTabOwner(state: ShownChat): string | null {
  const key = state.activeThreadId ?? BLANK_INCOGNITO_OWNER
  return state.composerWorkspaceDrafts[key]?.incognito === true || isIncognitoThread(state.activeThreadId, state.threads) ? key : null
}

/** The owner a tab opened now takes: an incognito chat's own, else the thread on screen (none: kept in every thread). */
export function browserTabOwner(state: ShownChat): string | null {
  return incognitoTabOwner(state) ?? state.activeThreadId
}

/** Whether a tab shows in the chat on screen (`activeThreadId`): its own, or one kept in every thread. */
export function tabShownIn(tab: Pick<BrowserTabState, 'ownerThreadId'>, activeThreadId: string | null): boolean {
  return tab.ownerThreadId === null || tab.ownerThreadId === (activeThreadId ?? BLANK_INCOGNITO_OWNER)
}

/** The key of a tab owner's selected tab (`browserActiveTabByThread`): the blank new chat's is `__standalone__`. */
export function tabSelectionKey(ownerThreadId: string | null): string {
  return ownerThreadId === null || ownerThreadId === BLANK_INCOGNITO_OWNER ? '__standalone__' : ownerThreadId
}
