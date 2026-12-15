import { create } from 'zustand'
import type { Thread } from '../../shared/types'

/**
 * Which incognito chats (`Thread.incognito`) this window lists. The service deletes one about 6 s after no window shows
 * it (issue #3164); a window lists it only while it shows it, so leaving it takes its row away at once.
 */

/** How long the "Incognito chat deleted" toast offers Undo: the service's wait before it deletes the chat. */
export const INCOGNITO_UNDO_MS = 6_000

/** The composer's placeholder in an incognito chat. */
export const INCOGNITO_COMPOSER_PLACEHOLDER = 'Ask anything. Deleted when you leave.'

type ThreadRef = Pick<Thread, 'id' | 'incognito' | 'lineage'>

/** The toast of one left chat: leaving it again replaces it, and showing it again closes it. */
export function incognitoLeftToastKey(threadId: string): string {
  return `incognito-left:${threadId}`
}

/**
 * The incognito chat `threadId` belongs to: itself, or the root of the subagent or side chat it is. Undefined for a
 * thread of no incognito chat, or one not listed here.
 */
export function incognitoChatOf(threadId: string | null, threads: readonly ThreadRef[]): string | undefined {
  if (!threadId) return undefined
  const thread = threads.find((entry) => entry.id === threadId)
  if (!thread) return undefined
  const rootId = thread.lineage?.rootThreadId ?? thread.id
  const root = rootId === thread.id ? thread : threads.find((entry) => entry.id === rootId)
  return (root ?? thread).incognito === true ? rootId : undefined
}

/** The thread the window shows, or is opening from a click (`openingThreadId`). */
export function shownThreadId(state: { openingThreadId: string | null; activeThreadId: string | null }): string | null {
  return state.openingThreadId ?? state.activeThreadId
}

/**
 * `threads` without the incognito chats this window does not show. An incognito chat is listed only while the window
 * shows it, or one of its subagents or side chats (`shownId`), so leaving it takes its row away at once, while the
 * service still waits before deleting it.
 */
export function withoutHiddenIncognito<T extends ThreadRef>(threads: readonly T[], shownId: string | null): T[] {
  if (!threads.some((thread) => thread.incognito === true)) return threads as T[]
  const shown = incognitoChatOf(shownId, threads)
  return threads.filter((thread) => thread.incognito !== true || (thread.lineage?.rootThreadId ?? thread.id) === shown)
}

/**
 * Whether this window's service makes incognito chats (`INCOGNITO_THREADS_CAPABILITY`). An older one would keep the chat
 * as an ordinary thread, so Incognito is offered only while this is true; false until the service has answered.
 */
export const useIncognitoSupport = create<{ supported: boolean }>(() => ({ supported: false }))

/** Asks main whether this window's service makes incognito chats; read at start and when the service restarts. */
export async function readIncognitoSupport(): Promise<void> {
  let supported = false
  try {
    supported = (await window.mousse.threads.incognitoSupported?.()) === true
  } catch {
    // Not known: not offered.
  }
  useIncognitoSupport.setState({ supported })
}
