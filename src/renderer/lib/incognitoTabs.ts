import type { BrowserTabState, Thread } from '../../shared/types'
import type { ComposerWorkspace } from './newThread'
import { isIncognitoThread } from './incognitoIds'

/**
 * Browser tabs of an incognito chat (issue #3164). A tab opened while an incognito chat, or a new chat with Incognito
 * on, is on screen is that chat's own and browses in its own in-memory session (`BrowserTabState.incognitoKey`), never
 * the profile's. A new chat with Incognito on is always the blank composer, with a draft key of its own
 * (`ComposerWorkspace.incognitoDraft`), never an ordinary thread: its tabs are owned by `BLANK_INCOGNITO_OWNER` until its
 * send makes the chat, which takes them and their session. While such a chat is on screen, no other tab is shown or
 * offered there: neither the window's tabs kept in every thread nor an ordinary thread's. Its tabs are never saved, and
 * close, with their session cleared, when the chat is discarded or deleted (`appStore`).
 */

/** The owner of the blank new chat's tabs while Incognito is on in it. */
export const BLANK_INCOGNITO_OWNER = '__blank__'

interface ShownChat {
  activeThreadId: string | null
  threads: readonly Pick<Thread, 'id' | 'incognito'>[]
  composerWorkspaceDrafts: Readonly<Record<string, ComposerWorkspace | undefined>>
}

/** The blank new chat's draft key while Incognito is on in it (`ComposerWorkspace.incognitoDraft`), else undefined. */
export function blankIncognitoDraft(state: Pick<ShownChat, 'composerWorkspaceDrafts'>): string | undefined {
  const blank = state.composerWorkspaceDrafts.__blank__
  return blank?.incognito === true ? blank.incognitoDraft : undefined
}

/** Whether tabs owned by `owner` are an incognito chat's (or the blank new chat's with Incognito on). */
export function isIncognitoTabOwner(state: Pick<ShownChat, 'threads'>, owner: string | null): owner is string {
  if (!owner) return false
  return owner === BLANK_INCOGNITO_OWNER || isIncognitoThread(owner, state.threads)
}

/** The owner of the tabs of the chat on screen when it is incognito (or a new chat with Incognito on); else null. */
export function incognitoTabOwner(state: ShownChat): string | null {
  if (state.activeThreadId === null) return state.composerWorkspaceDrafts.__blank__?.incognito === true ? BLANK_INCOGNITO_OWNER : null
  return isIncognitoThread(state.activeThreadId, state.threads) ? state.activeThreadId : null
}

/** The owner a tab opened now takes: an incognito chat's own, else the thread on screen (none: kept in every thread). */
export function browserTabOwner(state: ShownChat): string | null {
  return incognitoTabOwner(state) ?? state.activeThreadId
}

/**
 * Whether a browser tab shows in the chat on screen (`activeThreadId`): its own, or one kept in every thread, except in
 * an incognito chat (`incognitoOwner`, from `incognitoTabOwner`), which shows only its own.
 */
export function tabShownIn(tab: Pick<BrowserTabState, 'ownerThreadId'>, activeThreadId: string | null, incognitoOwner: string | null = null): boolean {
  if (incognitoOwner) return tab.ownerThreadId === incognitoOwner
  return tab.ownerThreadId === null || tab.ownerThreadId === activeThreadId
}

/** Whether a terminal tab shows in the chat on screen: its own (an incognito chat's, `incognitoOwner`), or one kept in every thread. */
export function terminalShownIn(tab: { ownerThreadId: string | null }, activeThreadId: string | null, incognitoOwner: string | null = null): boolean {
  return tab.ownerThreadId === null || tab.ownerThreadId === (incognitoOwner ?? activeThreadId)
}

/** The key of a tab owner's selected tab (`browserActiveTabByThread`): the blank new chat's is `__standalone__`. */
export function tabSelectionKey(ownerThreadId: string | null): string {
  return ownerThreadId === null || ownerThreadId === BLANK_INCOGNITO_OWNER ? '__standalone__' : ownerThreadId
}
