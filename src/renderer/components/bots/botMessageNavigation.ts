/**
 * One landing on a message of a bot's chat at a time: a quote, a pinned line, Open in chat, "Same file as above" and
 * the find bar all start theirs here, and starting one stops any other still loading or drawing for that chat. Leaving
 * the chat (switching to another, or closing it) stops it too.
 */

export interface BotNavigation {
  /** False once a newer landing started for the chat, or the chat was left. */
  isCurrent(): boolean
}

const current = new Map<string, number>()
/** Open views of each chat (`holdBotNavigation`). */
const holders = new Map<string, number>()
let count = 0

/** Starts a landing in `botId`'s chat; any other one there stops. */
export function beginBotNavigation(botId: string): BotNavigation {
  const token = ++count
  current.set(botId, token)
  return { isCurrent: () => current.get(botId) === token }
}

/** Stops the landing in `botId`'s chat; only when it is still `navigation`, if one is given. */
export function cancelBotNavigation(botId: string, navigation?: BotNavigation): void {
  if (!navigation || navigation.isCurrent()) current.delete(botId)
}

/**
 * Marks `botId`'s chat as shown; the returned release stops its landing once no view shows it. The check waits a
 * microtask so a view that is put back at once (React's StrictMode runs effects twice) keeps its landing.
 */
export function holdBotNavigation(botId: string): () => void {
  holders.set(botId, (holders.get(botId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (holders.get(botId) ?? 1) - 1
    if (left > 0) holders.set(botId, left)
    else holders.delete(botId)
    queueMicrotask(() => { if (!holders.has(botId)) cancelBotNavigation(botId) })
  }
}
