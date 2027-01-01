/**
 * The last height each inline applet revision measured, so a card that mounts again (the transcript window scrolled
 * it away and back, another thread was opened and this one reopened) starts at that height instead of jumping.
 * In memory for this window only, and bounded: the oldest entry goes first.
 */
const LIMIT = 256
const heights = new Map<string, number>()

/**
 * Goes up from a card to its chat right before the card takes a height that came from a press in the applet: the chat
 * holds what it shows instead of following its end, so what was pressed stays under the pointer. A thread
 * (message-list.tsx) and a bot chat (useBotTranscriptScroll.ts) listen; a chat that is still at its end afterwards follows on.
 */
export const APPLET_OPENS_EVENT = 'mousse-applet-opens'

export function appletHeightKey(profileId: string | null, threadId: string | null, revisionId: string): string {
  return JSON.stringify([profileId, threadId, revisionId])
}

export function rememberedAppletHeight(key: string): number | null {
  return heights.get(key) ?? null
}

export function rememberAppletHeight(key: string, height: number): void {
  heights.delete(key)
  heights.set(key, height)
  if (heights.size > LIMIT) heights.delete(heights.keys().next().value!)
}
