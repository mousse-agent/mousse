/**
 * Pieces of a long transcript, for a reader that cannot take it whole: the newest messages that fit
 * a byte budget, a page of the messages before one, and one image by its place in a message. A
 * message's size is its JSON, so an image held inline counts in full.
 */

import { cursorAt, cursorIndex } from '../../shared/pageCursor'
import { IMAGE_PREVIEW_DATA_CHARS, SNAPSHOT_IMAGE_DATA_CHARS } from '../../shared/imageLimits'

interface Identified {
  id: string
}

/** What is left before the first message a reader was given: load it from `before` with `thread.messages`. */
export interface EarlierMessages {
  /** The cursor of the oldest message the reader has: its id (with the occurrence when the id repeats). */
  before: string
  /** How many older messages there still are. */
  count: number
}

const sizeOf = (message: unknown): number => Buffer.byteLength(JSON.stringify(message) ?? '')

/** The messages of `end` or fewer that are the newest to fit `maxBytes`; always at least one when there is any. */
function takeNewest<T>(messages: readonly T[], end: number, maxBytes: number, maxCount: number): T[] {
  let bytes = 0
  let start = end
  while (start > 0 && end - start < maxCount) {
    const size = sizeOf(messages[start - 1])
    if (start < end && bytes + size > maxBytes) break
    bytes += size
    start -= 1
  }
  return messages.slice(start, end) as T[]
}

/**
 * The newest messages that fit `maxBytes` (the newest one always), in order. `earlier` names the
 * older ones left out, if any.
 */
export function newestMessages<T extends Identified>(
  messages: readonly T[],
  maxBytes: number
): { messages: T[]; earlier?: EarlierMessages } {
  const kept = takeNewest(messages, messages.length, maxBytes, Number.POSITIVE_INFINITY)
  const left = messages.length - kept.length
  return left > 0 ? { messages: kept, earlier: { before: cursorAt(messages, left), count: left } } : { messages: kept }
}

/** The newest messages, at most `limit` of them within `maxBytes`; `earlier` names the older ones left out. */
export function newestPage<T extends Identified>(
  messages: readonly T[],
  limit: number,
  maxBytes: number
): { messages: T[]; earlier?: EarlierMessages } {
  const kept = takeNewest(messages, messages.length, maxBytes, limit)
  const left = messages.length - kept.length
  return left > 0 && kept.length ? { messages: kept, earlier: { before: cursorAt(messages, left), count: left } } : { messages: kept }
}

/** The newest `limit` messages, counted only (no sizes read); `earlier` names the older ones left out. */
export function newestByCount<T extends Identified>(
  messages: readonly T[],
  limit: number
): { messages: T[]; earlier?: EarlierMessages } {
  const left = messages.length - limit
  return left > 0 ? { messages: messages.slice(left), earlier: { before: cursorAt(messages, left), count: left } } : { messages: messages.slice() }
}

/** What is left after the last message a reader was given: load it from `after` with `thread.messages`. */
export interface LaterMessages {
  after: string
  count: number
}

/**
 * Up to `limit` messages immediately after the cursor `after` (`pageCursor`), within `maxBytes`, in order.
 * Undefined when `after` is not in the transcript.
 */
export function messagesAfter<T extends Identified>(
  messages: readonly T[],
  after: string,
  limit: number,
  maxBytes: number
): { messages: T[]; later?: LaterMessages } | undefined {
  const at = cursorIndex(messages, after)
  if (at < 0) return undefined
  let bytes = 0
  let end = at + 1
  while (end < messages.length && end - at - 1 < limit) {
    const size = sizeOf(messages[end])
    if (end > at + 1 && bytes + size > maxBytes) break
    bytes += size
    end += 1
  }
  const kept = messages.slice(at + 1, end) as T[]
  const left = messages.length - end
  return left > 0 && kept.length ? { messages: kept, later: { after: cursorAt(messages, end - 1), count: left } } : { messages: kept }
}

/**
 * Up to `limit` messages immediately before the cursor `before` (`pageCursor`), within `maxBytes`, in order.
 * Undefined when `before` is not in the transcript.
 */
export function messagesBefore<T extends Identified>(
  messages: readonly T[],
  before: string,
  limit: number,
  maxBytes: number
): { messages: T[]; earlier?: EarlierMessages } | undefined {
  const at = cursorIndex(messages, before)
  if (at < 0) return undefined
  const kept = takeNewest(messages, at, maxBytes, limit)
  const left = at - kept.length
  return left > 0 && kept.length
    ? { messages: kept, earlier: { before: cursorAt(messages, left), count: left } }
    : { messages: kept }
}

interface WithImages {
  images?: Array<{ name: string; mimeType: string; data?: string }>
}

/**
 * The message with image data kept for its newest images while `remaining` base64 characters last, and what is left.
 * Once one image does not fit, it and every older one keep only their name and type, and nothing is left. Applied
 * from the newest message back, this is the image budget of a remote reader's transcript.
 */
export function keepImagesWithin<T extends WithImages>(message: T, remaining: number): { message: T; remaining: number } {
  if (!Array.isArray(message?.images)) return { message, remaining }
  const images = message.images.slice()
  for (let at = images.length - 1; at >= 0; at -= 1) {
    const image = images[at]!
    const size = typeof image.data === 'string' ? image.data.length : 0
    if (size <= remaining) {
      remaining -= size
    } else {
      remaining = 0
      images[at] = { name: image.name, mimeType: image.mimeType }
    }
  }
  return { message: { ...message, images }, remaining }
}

/**
 * Messages or queued messages as a window is sent them in one update: image data kept while `budget` base64
 * characters last, in order, and each image past it reduced to its name and type (fetched with `thread.messageImage`
 * by its `messageId` or `queueItemId`). A queue goes out whole on every change, and a message with large images goes
 * to every window and into the replay ring, so each update stays small however large the images are.
 */
export function withImageBudget<T extends WithImages>(items: readonly T[], budget = IMAGE_PREVIEW_DATA_CHARS): T[] {
  let remaining = budget
  return items.map((item) => {
    if (!Array.isArray(item?.images) || !item.images.length) return item
    const kept = keepImagesWithin(item, remaining)
    remaining = kept.remaining
    return kept.message
  })
}

/**
 * A transcript as a window is sent it whole: image data kept for the newest images while `budget` base64 characters
 * last, every older one by name and type (fetched with `thread.messageImage` when shown), so a thread holding messages
 * with many large images still fits one response.
 */
export function withNewestImages<T extends WithImages>(messages: readonly T[], budget = SNAPSHOT_IMAGE_DATA_CHARS): T[] {
  let remaining = budget
  const out = messages.slice()
  for (let at = out.length - 1; at >= 0; at -= 1) {
    const message = out[at]!
    if (!Array.isArray(message?.images) || !message.images.length) continue
    const kept = keepImagesWithin(message, remaining)
    out[at] = kept.message
    remaining = kept.remaining
  }
  return out
}

/** The message with each image reduced to its name and type; the data is fetched with `thread.messageImage`. */
export function withoutImageBytes<T extends WithImages>(message: T): T {
  if (!Array.isArray(message.images) || !message.images.length) return message
  return {
    ...message,
    images: message.images.map((image) => ({ name: image.name, mimeType: image.mimeType }))
  }
}

/** One image of a message or a queued message, whole (`data` is base64), or undefined when there is none at `index`. */
export function imageAt(
  owner: WithImages | undefined,
  index: number
): { name: string; mimeType: string; data: string } | undefined {
  const image = owner?.images?.[index]
  if (!image || typeof image.data !== 'string') return undefined
  return { name: image.name, mimeType: image.mimeType, data: image.data }
}
