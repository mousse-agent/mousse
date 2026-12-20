import { useAppStore } from '../stores/appStore'
import { useChatsStore } from '../stores/chatsStore'

/**
 * Opens a bot's chat at one of its messages (`mousse://bot/<id>/message/<messageId>`, docs/plans/owner-answer-relay.md):
 * the chat opens, then scrolls to the message and lights it once it is drawn. The open chat takes the request
 * (`takeBotMessage`); one the chat no longer has (forgotten, or another computer's bot that can't be read) does nothing.
 * The request is made only once the chat it opens is the one shown: an open the person refused (a draft they kept) or a
 * later open overtook leaves none behind for some other open to take.
 */
let pending: { botId: string; messageId: string } | null = null
let latest = 0
const listeners = new Set<() => void>()

export function openBotMessage(botId: string, messageId: string): Promise<void> {
  const attempt = ++latest
  pending = null
  return useChatsStore.getState().openBot(botId).then(() => {
    if (attempt !== latest || useChatsStore.getState().activeBotId !== botId || useAppStore.getState().sidebarMode !== 'chats') return
    pending = { botId, messageId }
    for (const listener of listeners) listener()
  }, () => undefined)
}

/** The message a request asked bot `botId`'s chat to show, once; undefined when none waits. */
export function takeBotMessage(botId: string): string | undefined {
  if (pending?.botId !== botId) return undefined
  const { messageId } = pending
  pending = null
  return messageId
}

/** Calls `listener` on each new request. Returns its removal. */
export function onBotMessageRequest(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
