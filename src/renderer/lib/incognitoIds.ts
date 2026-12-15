import type { Thread } from '../../shared/types'

/**
 * Which chats are incognito (`Thread.incognito`, issue #3164), as this window knows them: by the row's own field, and by
 * the ids of every incognito row the window has held, kept for the window's life after the row goes. Never saved.
 * Everything the window keeps on disk asks `isIncognitoThread` and writes nothing for one: the workspace (drafts,
 * queued edits, browser chips, panels, tabs) and back and forward.
 *
 * When an incognito chat is deleted, or a new chat with Incognito on is left unsent, `incognitoGone` tells the holders
 * of what is kept in memory under its key (a thread id, or `__blank__` for the blank new chat) to drop it: the store's
 * entries, the composer's files and voice notes, and the files staged for it.
 */

type ThreadRef = Pick<Thread, 'id' | 'incognito'>

/** How many ids the window keeps; the oldest go first. */
const MAX_IDS = 2_000

const seen = new Set<string>()

/** Notes the incognito chats among `threads` (subagents and side chats of one carry `incognito` too). */
export function noteIncognitoThreads(threads: readonly ThreadRef[]): void {
  for (const thread of threads) {
    if (thread.incognito !== true || seen.has(thread.id)) continue
    seen.add(thread.id)
    if (seen.size > MAX_IDS) seen.delete(seen.values().next().value as string)
  }
}

/** Whether `threadId` is an incognito chat: its row in `threads` says so, or it was one when its row was last seen. */
export function isIncognitoThread(threadId: string | null | undefined, threads?: readonly ThreadRef[]): boolean {
  if (!threadId) return false
  return seen.has(threadId) || threads?.some((thread) => thread.id === threadId && thread.incognito === true) === true
}

const goneListeners = new Set<(key: string) => void>()

/** Hears when what is kept under `key` is to be dropped (`incognitoGone`). Returns what stops it. */
export function onIncognitoGone(listener: (key: string) => void): () => void {
  goneListeners.add(listener)
  return () => { goneListeners.delete(listener) }
}

/** An incognito chat was deleted, or a new chat with Incognito on was left unsent: what is kept under `key` goes. */
export function incognitoGone(key: string): void {
  for (const listener of [...goneListeners]) listener(key)
}
