import { useSyncExternalStore } from 'react'
import type { BotPanelBinding } from '../../src/renderer/stores/panelTargetStore'

/** The bot chat the stubbed Chats pane of `botPanelTargetApp.test.ts` shows, if any. */
let chat: BotPanelBinding | null = null
const listeners = new Set<() => void>()
export function setChat(next: BotPanelBinding | null): void {
  chat = next
  for (const listener of listeners) listener()
}
export function useChat(): BotPanelBinding | null {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener) }, () => chat)
}
