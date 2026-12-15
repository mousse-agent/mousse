import type { MainView } from '../../shared/types'
import type { ViewedPullRequest } from '../../shared/pullRequests'

/**
 * A new chat with Incognito on (issue #3164): the window shows it in place of the ordinary blank composer, under a key
 * of its own (`incognito-draft-<uuid>`, `newIncognitoDraftKey`). Everything it holds is kept under that key only: its
 * text, media, browser chips, tabs, tab selection, browser session and queued edits. It never reads or writes the
 * ordinary blank composer's `__blank__` and `__standalone__`, which stay as they were and come back when it ends.
 */
export interface IncognitoDraft {
  key: string
  /** The empty thread Incognito was turned on in: shown again, as it was, when it is turned off there. */
  from?: string
  /** The side panel as the ordinary blank composer had it, put back when Incognito is turned off there. */
  panelBefore?: { open: boolean; view: MainView; openedSurfaceKinds: MainView[]; viewedPullRequest: ViewedPullRequest | null }
}

interface ComposerKeyState {
  activeThreadId: string | null
  incognitoDraft: IncognitoDraft | null
}

/** The incognito draft's key while the window shows it, else undefined. */
export function shownIncognitoDraft(state: ComposerKeyState): string | undefined {
  return state.activeThreadId === null ? state.incognitoDraft?.key : undefined
}

/** The key the composer on screen holds its text, workspace and media under: a thread's id, the incognito draft's, or `__blank__`. */
export function composerKeyOf(state: ComposerKeyState): string {
  return state.activeThreadId ?? state.incognitoDraft?.key ?? '__blank__'
}

/** The same key as the store's setters take it: null for the ordinary blank composer (which they keep under `__blank__`). */
export function composerIdOf(state: ComposerKeyState): string | null {
  return state.activeThreadId ?? state.incognitoDraft?.key ?? null
}

/** The key the chat on screen keeps its selected tab and browser chips under: a thread's id, the incognito draft's, or `__standalone__`. */
export function tabsKeyOf(state: ComposerKeyState): string {
  return state.activeThreadId ?? state.incognitoDraft?.key ?? '__standalone__'
}
