import { isDefaultThreadName } from '../../shared/threadTitle'
import type { Thread, ThreadActivitySnapshot } from '../../shared/types'
import type { AppState } from '../stores/appStore'

/**
 * A new chat from the click on Send until the service has its first message (`AppState.newChats`, by id). The chat has
 * its thread's id at once: the window works it out from the create request (`threadIdOfRequest`), so its row, message
 * and draft are that thread's before the thread is made. A list from the service that lacks it, or has it as not started
 * yet, shows it as it is here (`withNewChats`). What is on screen decides nothing about its send (`newChatSends.ts`).
 */
export interface NewChat {
  /** The thread without its first message: what the row shows again when that message does not go. */
  thread: Thread
  /** The request that makes it. None for an empty thread the service has already. */
  requestId?: string
  /** Where it was to be made (`newChatPlace`): sent to another place, it is another chat. */
  place?: string
  /** The service was asked for it, so it may have it even when no answer came. */
  asked?: true
  /** The service has it. */
  made?: true
  /** While its first message is on its way: started now, on top of its group, in that message's mode, named from it. */
  sending?: Pick<Thread, 'startedAt' | 'order' | 'permissionMode'> & Partial<Pick<Thread, 'name' | 'titleSource'>>
}

/** Whether the window shows `threadId` as a chat the service does not have yet: nothing asks the service about it. */
export function isUnmadeChat(state: Pick<AppState, 'newChats'>, threadId: string | null | undefined): boolean {
  const chat = threadId ? state.newChats[threadId] : undefined
  return Boolean(chat && !chat.made)
}

/** The thread on screen, for what asks the service about it: null for none, and for a chat not made yet. */
export function shownServiceThread(state: Pick<AppState, 'newChats' | 'activeThreadId'>): string | null {
  return isUnmadeChat(state, state.activeThreadId) ? null : state.activeThreadId
}

/** Chats the person discarded before they were made: one that is made after all is deleted, and never listed. */
export const discardedChats = new Set<string>()

function shownAs(thread: Thread, { sending }: NewChat): Thread {
  if (!sending || (thread.startedAt && !isDefaultThreadName(thread.name))) return thread
  const { startedAt, order, permissionMode, ...named } = sending
  return { ...thread, ...(thread.startedAt ? {} : { startedAt, order, permissionMode }), ...(isDefaultThreadName(thread.name) ? named : {}) }
}

/** `threads` with each new chat as it shows: there while the service does not have it, started while its message goes. */
export function withNewChats(threads: Thread[], newChats: Readonly<Record<string, NewChat>>): Thread[] {
  const missing = new Map(Object.entries(newChats))
  if (!missing.size && !discardedChats.size) return threads
  const listed = threads.flatMap((thread) => {
    if (discardedChats.has(thread.id)) return []
    const chat = missing.get(thread.id)
    missing.delete(thread.id)
    return chat ? shownAs(thread, chat) : thread
  })
  return [...listed, ...[...missing.values()].map((chat) => shownAs(chat.thread, chat))]
}

/**
 * The new chats after a list from the service. One it lists is made, and needs no entry once no message is on its way.
 * A row the window `held` itself says nothing: one other row that changed is put in the list held.
 */
export function newChatsAfterList(newChats: Record<string, NewChat>, threads: readonly Thread[], held: readonly Thread[]): Record<string, NewChat> {
  const listed = threads.filter((thread) => {
    const chat = newChats[thread.id]
    return chat && !(chat.made && chat.sending) && !held.includes(thread)
  })
  if (!listed.length) return newChats
  const next = { ...newChats }
  for (const { id } of listed) {
    if (next[id]!.sending) next[id] = { ...next[id]!, made: true }
    else delete next[id]
  }
  return next
}

/** The new chats saved with a profile that still have words: a message that was on its way is the chat's draft again. */
export function savedNewChats(newChats: unknown, drafts: Readonly<Record<string, string>>): Record<string, NewChat> {
  if (!newChats || typeof newChats !== 'object') return {}
  return Object.fromEntries(Object.entries(newChats as Record<string, NewChat>).flatMap(([id, { sending: _sending, ...chat }]) =>
    !chat.made && chat.thread?.id === id && drafts?.[id]?.trim() ? [[id, chat]] : []))
}

/** Each new chat whose first message is on its way shows Working, until the service first says what the thread does. */
export function withNewChatActivity(activity: ThreadActivitySnapshot, newChats: AppState['newChats'], turnStates: AppState['turnStates']): ThreadActivitySnapshot {
  const waiting = Object.keys(newChats).filter((id) => newChats[id]!.sending && !turnStates[id] && (activity[id] ?? 'idle') === 'idle')
  return waiting.length ? { ...activity, ...Object.fromEntries(waiting.map((id) => [id, 'processing' as const])) } : activity
}
