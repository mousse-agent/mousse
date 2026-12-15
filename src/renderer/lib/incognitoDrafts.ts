import type { Thread } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { composerKeyOf } from './composerKey'
import { incognitoGone, noteIncognitoThreads } from './incognitoIds'

/**
 * The ways out of an incognito chat or of a new chat with Incognito on (issue #3164). A new chat with Incognito on is a
 * draft under its own key (`IncognitoDraft`), so the ordinary blank composer is never touched by it. Leaving the draft,
 * or turning Incognito off, discards everything its key holds (`discardIncognitoContents`); its send gives it all to the
 * chat it made (`adoptIncognitoDraft`). Either happens before the draft stops being shown, so nothing it held is ever
 * kept or written as an ordinary draft's.
 */

/**
 * Discards what is held under `key` (a chat's id, or a new incognito chat's draft key): its text, pasted files and voice
 * notes, browser chips, tabs and browser session, queued edits and staged files (`incognitoGone`, which each holder hears).
 */
export function discardIncognitoContents(key: string): void {
  incognitoGone(key)
  // Leaving a chat, the composer gives back what was typed since typing last rested once it has drawn the next one,
  // after this: that text goes too, unless the chat is on screen again by then (Undo). It went to the key it was typed
  // under, which is never the ordinary blank composer's.
  setTimeout(() => {
    const state = useAppStore.getState()
    if ((state.openingThreadId ?? composerKeyOf(state)) === key) return
    state.clearComposerDraft(key)
    state.clearComposerReferences(key)
  }, 0)
}

/**
 * Ends the new chat with Incognito on that the window shows (or `key`), if any: what its key holds goes first, then the
 * ordinary blank composer shows again exactly as it was, its panel included when `restorePanel`. Returns the empty
 * thread Incognito was turned on in, if any.
 */
export function leaveIncognitoDraft(options: { key?: string; restorePanel?: boolean } = {}): string | undefined {
  const draft = useAppStore.getState().incognitoDraft
  if (!draft || (options.key !== undefined && draft.key !== options.key)) return undefined
  discardIncognitoContents(draft.key)
  useAppStore.getState().endIncognitoDraft(draft.key, options.restorePanel === true)
  return draft.from
}

/**
 * A new incognito chat's send made chat `thread` from draft `key`: the one way a draft becomes a chat. The chat is known
 * as incognito first, then everything the key holds (text, chips, tabs, their selection and browser session) moves to
 * it in one update and nothing is left under the key, so no write ever finds it outside an incognito chat's keys.
 */
export function adoptIncognitoDraft(key: string, thread: Pick<Thread, 'id' | 'incognito'>): void {
  noteIncognitoThreads([{ id: thread.id, incognito: true }])
  useAppStore.getState().adoptIncognitoDraft(key, thread.id)
}
