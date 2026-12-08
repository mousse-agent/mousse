import { useCallback, useSyncExternalStore } from 'react'
import { splitSentMessage, withLeadingQuote } from './composerQuotes'

/**
 * Replying to a message of a thread (#1049). Reply on a message keeps that message's opening as the thread's reply,
 * one at a time: the composer shows it above the text box until the next message is sent or the reply is cancelled.
 * It is kept per thread across thread switches and restarts, as drafts are. On send the opening goes first in the
 * message as a Markdown quote, in the form `composerQuotes.ts` writes a quote, so the sent bubble shows it as a quote
 * pill and the agent reads which message is meant.
 */
export interface ComposerReply {
  /** The message replied to, so the quote can show it again. */
  messageId: string
  /** Its opening, as the agent gets it (`replyOpening`). */
  text: string
}

/** The most characters of a message a reply quotes. */
export const REPLY_OPENING_CHARS = 300
const STORAGE_KEY = 'mousse.composerReplies'
const MAX_KEPT = 200

/**
 * The opening of a message's words, on one line: up to `REPLY_OPENING_CHARS` characters, cut at a word with "…" when
 * the words go on. A long word with no space before the limit is cut where the limit falls.
 */
export function replyOpening(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= REPLY_OPENING_CHARS) return flat
  const room = flat.slice(0, REPLY_OPENING_CHARS)
  const space = room.lastIndexOf(' ')
  const head = space > REPLY_OPENING_CHARS / 2 ? room.slice(0, space) : room.slice(0, REPLY_OPENING_CHARS - 1)
  return `${head.trimEnd()}…`
}

/**
 * What a reply to a sent message quotes: the words its sender wrote, without the quotes it replied with itself (so a
 * reply to a reply quotes the reply). A message that is only quotes quotes them.
 */
export function sentMessageWords(text: string): string {
  const own = splitSentMessage(text)
    .filter((segment) => segment.kind === 'text')
    .map((segment) => segment.text.trim())
    .filter(Boolean)
    .join('\n\n')
  return own || text
}

/** `message` as the agent gets it when it replies to `reply`: the reply's opening first, as a quote. */
export function withReplyQuote(message: string, reply: ComposerReply | undefined): string {
  return reply?.text ? withLeadingQuote(message, reply.text) : message
}

let shared: Map<string, ComposerReply> | null = null
const listeners = new Set<() => void>()

function isReply(value: unknown): value is ComposerReply {
  const entry = value as Partial<ComposerReply> | null
  return typeof entry?.messageId === 'string' && typeof entry.text === 'string' && entry.text.length > 0
}

/** Every thread's reply, read from local storage on first use. */
function replies(): Map<string, ComposerReply> {
  if (shared) return shared
  shared = new Map()
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]') as unknown
    if (Array.isArray(saved)) {
      for (const entry of saved) if (Array.isArray(entry) && typeof entry[0] === 'string' && isReply(entry[1])) shared.set(entry[0], { messageId: entry[1].messageId, text: entry[1].text })
    }
  } catch {
    // A broken saved list starts empty: the drafts keep their words, without a reply.
  }
  return shared
}

function changed(): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...replies()]))
  } catch {
    // Storage full or unavailable: the reply still holds until the app closes.
  }
  for (const listener of listeners) listener()
}

/** The thread's reply, if it has one. */
export function composerReplyFor(threadId: string | null | undefined): ComposerReply | undefined {
  return threadId ? replies().get(threadId) : undefined
}

/** Makes `reply` the thread's reply, in place of any other; null cancels it. The newest replies are kept past the limit. */
export function setComposerReply(threadId: string, reply: ComposerReply | null): void {
  const all = replies()
  if (!reply) {
    if (!all.delete(threadId)) return
  } else {
    // Each pick is its own reply, even of the message already held: a send clears only the one it took.
    all.delete(threadId)
    all.set(threadId, { messageId: reply.messageId, text: reply.text })
    while (all.size > MAX_KEPT) all.delete(all.keys().next().value as string)
  }
  changed()
}

/**
 * Cancels the thread's reply once `sent` (the reply `composerReplyFor` gave when the send began) went with a message.
 * A reply picked since stays, even a new pick of the same message.
 */
export function clearSentReply(threadId: string, sent: ComposerReply): void {
  if (replies().get(threadId) === sent) setComposerReply(threadId, null)
}

/** Puts back a reply whose message did not go, unless another reply was picked since. */
export function restoreUnsentReply(threadId: string, reply: ComposerReply): void {
  if (!replies().has(threadId)) setComposerReply(threadId, reply)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The thread's reply, kept current. */
export function useComposerReply(threadId: string | null | undefined): ComposerReply | undefined {
  const read = useCallback(() => composerReplyFor(threadId), [threadId])
  return useSyncExternalStore(subscribe, read, read)
}

/** For tests: forgets what was read, so the next use reads local storage again. */
export function resetComposerRepliesForTest(): void {
  shared = null
}
