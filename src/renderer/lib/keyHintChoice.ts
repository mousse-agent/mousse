import { useSyncExternalStore } from 'react'

/**
 * The owner chose "Send as is" in a chat (or sent a key with plain Send): its "Looks like a key." hint stays away in
 * that chat on this device. Only the chat's id is kept, never any text.
 */
const PREFIX = 'mousse.keyHint.sendAsIs.'
const listeners = new Set<() => void>()

export type KeyHintChat = `thread:${string}` | `bot:${string}` | `group:${string}`

export function keyHintSilenced(chat: KeyHintChat): boolean {
  try { return localStorage.getItem(PREFIX + chat) === '1' } catch { return false }
}

export function silenceKeyHint(chat: KeyHintChat): void {
  if (keyHintSilenced(chat)) return
  try { localStorage.setItem(PREFIX + chat, '1') } catch { /* A full or blocked store only means the hint may come back. */ }
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function useKeyHintSilenced(chat: KeyHintChat | undefined): boolean {
  return useSyncExternalStore(subscribe, () => (chat ? keyHintSilenced(chat) : true))
}
