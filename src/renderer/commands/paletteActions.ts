import { runWithToast } from '../lib/actionToast'
import { openBotMessage } from '../lib/botMessageLink'
import { createAndSelectProjectThread, selectThread } from '../lib/threadActions'
import { scrollToMessage } from '../stores/chatNavigationStore'
import { useAppStore, type PaletteMode } from '../stores/appStore'
import { useChatsStore } from '../stores/chatsStore'
import type { PaletteItem } from './paletteItems'
import { runCommand } from './commandRegistry'
import { loadEarlierUntil } from '../components/EarlierMessagesBar'

interface FocusTarget {
  focus(): void
}

/** The element that had focus when the palette opened; it gets focus back when the palette closes. */
let opener: FocusTarget | null = null

/**
 * Closes the palette, puts focus back on the opener, and only then runs `then` (the chosen command or
 * thread). Focus is restored first and synchronously so a command that moves focus itself, such as
 * Focus composer, keeps it; nothing restores focus later. Escape passes no `then`.
 */
export function closePalette({
  opener: target,
  then,
  setOpen = (open) => useAppStore.getState().setPaletteOpen(open)
}: {
  opener: FocusTarget | null
  then?: () => void
  setOpen?: (open: boolean) => void
}): void {
  setOpen(false)
  target?.focus()
  then?.()
}

/** Opens the palette; `messages` opens it as Search everything, with what was found first and commands last. */
export function openPalette(mode: PaletteMode = 'all'): void {
  opener = typeof document === 'undefined' ? null : (document.activeElement as FocusTarget | null)
  useAppStore.getState().setPaletteOpen(true, mode)
}

/** Closes the palette from any route (Escape, the close button, a click outside, the shortcut). */
export function dismissPalette(then?: () => void): void {
  const target = opener
  opener = null
  closePalette({ opener: target, then })
}

export function togglePalette(): void {
  if (useAppStore.getState().paletteOpen) dismissPalette()
  else openPalette()
}

/** Opens the thread, then scrolls its transcript to the message and highlights it. */
export async function openMessage(threadId: string, messageId: string): Promise<void> {
  await selectThread(threadId)
  // A navigation guard can keep the current thread open; its transcript has no such message.
  if (useAppStore.getState().activeThreadId !== threadId) return
  // A long thread opens at its newest messages; an older hit is in a page that is loaded first.
  await loadEarlierUntil(threadId, messageId).catch(() => false)
  scrollToMessage(messageId)
}

/**
 * Closes the palette, then runs the command or opens the thread, message or project the row stands
 * for. A "+N more" row is not chosen; the palette expands it in place.
 */
export function chooseCommandPaletteItem(item: PaletteItem): void {
  if (item.kind === 'more') return
  dismissPalette(() => {
    if (item.kind === 'command') runCommand(item.id, 'palette')
    else if (item.kind === 'thread') void selectThread(item.id)
    else if (item.kind === 'bot') void useChatsStore.getState().openBot(item.id)
    else if (item.kind === 'chat') void useChatsStore.getState().openChat(item.id)
    // A hit in a bot's or a chat's own thread opens that chat, in the Chats tab (scrolling to the hit in a bot chat).
    else if (item.kind === 'message' && item.place) void (item.place.kind === 'bot' ? openBotMessage(item.place.id, item.id) : useChatsStore.getState().openChat(item.place.id))
    else if (item.kind === 'message') void openMessage(item.threadId, item.id)
    else if (item.threadId) void selectThread(item.threadId)
    else void runWithToast('start a thread', () => createAndSelectProjectThread(item.id), { retry: true })
  })
}
