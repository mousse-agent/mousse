import type { ProtocolEventType } from './types'
/**
 * Streaming text as appends (`MESSAGE_APPEND_CAPABILITY`). A reply or a thought grows by a few words about twenty
 * times a second, and each update used to carry the whole message: a 20 KB reply sent about 1.7 MB to every window.
 * A client that asks for appends is sent `thread.message-appended` instead, when it holds the update the append
 * follows: the message without its growing text, and the text added since. The full row stays in the replay ring and
 * goes to every other client, so an older client, a replay and a client that missed the update before still get the
 * whole message.
 */

/** A client that rebuilds `thread.message-appended` into `thread.message-updated` asks for this. */
export const MESSAGE_APPEND_CAPABILITY = 'thread.message-append.v1'

/** The event a client that asked for appends is sent in place of a `thread.message-updated` that only added text. */
export const MESSAGE_APPENDED_EVENT = 'thread.message-appended' satisfies ProtocolEventType

/** Text added to one of the message's growing fields: what the client holds is `offset` characters long. */
export interface TextAppend {
  offset: number
  text: string
}

export interface MessageAppend {
  /** The sequence of the update this append follows; the client applies it only on top of that one. */
  base: number
  /** The message as it is now, without the text of the fields below. */
  message: Record<string, unknown>
  /** Added to `content`. */
  content?: TextAppend
  /** Added to `thinking.content`. */
  thinking?: TextAppend
}

type Row = Record<string, unknown>

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Unchanged text shorter than this goes whole in the message: an append of nothing would not save anything. */
const WORTH_APPENDING = 256

function grown(before: unknown, after: unknown): TextAppend | undefined {
  if (typeof before !== 'string' || typeof after !== 'string' || !after.startsWith(before)) return undefined
  return { offset: before.length, text: after.slice(before.length) }
}

/** Whether a field's append carries the field: text was added, or unchanged text long enough to leave out. */
const worth = (append: TextAppend | undefined): append is TextAppend =>
  append !== undefined && (append.text.length > 0 || append.offset >= WORTH_APPENDING)

/**
 * The append that turns `before` into `after`, or undefined when `after` is not `before` with text added (another
 * message, text that was rewritten or cut, a message without text). Every other field goes whole in `message`.
 */
export function appendBetween(before: unknown, after: unknown, base: number): MessageAppend | undefined {
  if (!isRow(before) || !isRow(after) || typeof after.id !== 'string' || before.id !== after.id) return undefined
  const contentGrown = grown(before.content, after.content)
  // Text that was rewritten or cut is sent whole: only an append is safe to rebuild.
  if (typeof after.content === 'string' && typeof before.content === 'string' && !contentGrown) return undefined
  const thinkingBefore = isRow(before.thinking) ? before.thinking.content : undefined
  const thinkingAfter = isRow(after.thinking) ? after.thinking.content : undefined
  const thinkingGrown = grown(thinkingBefore, thinkingAfter)
  if (typeof thinkingAfter === 'string' && typeof thinkingBefore === 'string' && !thinkingGrown) return undefined
  const content = worth(contentGrown) ? contentGrown : undefined
  const thinking = worth(thinkingGrown) ? thinkingGrown : undefined
  if (!content && !thinking) return undefined
  const message: Row = { ...after }
  if (content) delete message.content
  if (thinking) {
    const { content: _text, ...rest } = after.thinking as Row
    message.thinking = rest
  }
  return { base, message, ...(content ? { content } : {}), ...(thinking ? { thinking } : {}) }
}

/** The whole message an append makes of `held`, or undefined when `held` is not the text it follows. */
export function applyAppend(held: unknown, append: MessageAppend): Row | undefined {
  if (!isRow(held) || !isRow(append.message) || held.id !== append.message.id) return undefined
  const message: Row = { ...append.message }
  if (append.content) {
    if (typeof held.content !== 'string' || held.content.length !== append.content.offset) return undefined
    message.content = held.content + append.content.text
  }
  if (append.thinking) {
    const text = isRow(held.thinking) ? held.thinking.content : undefined
    if (typeof text !== 'string' || text.length !== append.thinking.offset || !isRow(message.thinking)) return undefined
    message.thinking = { ...message.thinking, content: text + append.thinking.text }
  }
  return message
}

/** A map that keeps its newest `limit` keys: the messages being streamed, never a whole transcript. */
export class RecentMap<V> {
  private readonly map = new Map<string, V>()
  constructor(private readonly limit: number) {}
  get(key: string): V | undefined {
    return this.map.get(key)
  }
  set(key: string, value: V): void {
    this.map.delete(key)
    this.map.set(key, value)
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value as string)
  }
  delete(key: string): void {
    this.map.delete(key)
  }
  /** Removes every key `matches` accepts. */
  deleteWhere(matches: (key: string) => boolean): void {
    for (const key of [...this.map.keys()]) if (matches(key)) this.map.delete(key)
  }
  clear(): void {
    this.map.clear()
  }
  get size(): number {
    return this.map.size
  }
}

/**
 * Messages followed for appends at once, per profile on the server and per connection. Only messages still being
 * written are followed (`isStreaming`), so this is a few at a time; the bound is for a client that never sees them end.
 */
export const APPEND_TRACKED_MESSAGES = 64

/** The key a message is followed by: its profile, thread and id. */
export function appendKey(profileId: string | undefined, threadId: string | undefined, messageId: string): string {
  return `${profileId ?? ''}\u0000${threadId ?? ''}\u0000${messageId}`
}

/** Whether a key names a message of `threadId` (any profile). */
export function keyInThread(key: string, threadId: string): boolean {
  const first = key.indexOf('\u0000')
  const last = key.lastIndexOf('\u0000')
  return first >= 0 && last > first && key.slice(first + 1, last) === threadId
}

/**
 * What an append is made from or applied to: the id and the two growing texts, never the rest of the message (its
 * images, its tool output), so following a message holds no more than its text.
 */
export interface StreamedText {
  id: string
  content?: string
  thinking?: { content: string }
}

/** The texts of a message an append needs, or undefined when it is not being written (its last update, or a row that never streams). */
export function streamedText(message: unknown): StreamedText | undefined {
  if (!isRow(message) || typeof message.id !== 'string') return undefined
  const thinking = isRow(message.thinking) ? message.thinking : undefined
  const writing = message.streaming === true || thinking?.status === 'streaming'
  if (!writing) return undefined
  return {
    id: message.id,
    ...(typeof message.content === 'string' ? { content: message.content } : {}),
    ...(typeof thinking?.content === 'string' ? { thinking: { content: thinking.content } } : {})
  }
}
