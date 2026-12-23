/**
 * The rows of `thread_read` view `messages`: one per message, from an index, each message's text cut to a number of
 * characters (the first one from `textOffset`). The computer that runs the thread builds them, here for its own agents
 * and for a routed `thread.messages` with `index` (an agent on another computer, issue #1160), so a page reads the same
 * on one computer or two and only what the tool returns crosses.
 */

import { createHash } from 'node:crypto'
import { modelFacingReplyText } from '../../../../shared/applets'
import { makeCursor, readCursor } from './paging'
import { refused } from './refusal'
import type { ToolOutcome } from './types'

/** Where a cut of `text` at `end` falls, moved back one so it never splits a surrogate pair. */
export function cutEnd(text: string, end: number): number {
  if (end >= text.length) return text.length
  const code = text.charCodeAt(end - 1)
  return end > 0 && code >= 0xd800 && code <= 0xdbff ? end - 1 : end
}

/** SHA-256 prefix of a message's full model-facing text, used to detect edited or replaced messages across pages. */
export function messageTextHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url').slice(0, 16)
}

export interface TranscriptMessage {
  id: string
  role: string
  timestamp?: unknown
  content?: unknown
  /** A reply's published applets, which read as one line each instead of their source (`modelFacingReplyText`). */
  presentationParts?: unknown
}

export interface MessageRow {
  index: number
  id: string
  role: string
  timestamp: unknown
  text: string
  textHash: string
  textOffset?: number
  truncated?: true
  totalChars?: number
  nextTextOffset?: number
}

export interface MessageCursorAnchor {
  index: number
  id: string
  textHash: string
}

export interface MessageCursorPosition {
  index: number
  textOffset: number
  /** 'at': anchor is the message at `index`; 'after': anchor is the last row returned on the previous page. */
  mode: 'at' | 'after'
  anchor: MessageCursorAnchor
}

const textOf = (message: TranscriptMessage | undefined): string => (message ? modelFacingReplyText(message) : '')

const isSafeNonNegInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const invalidCursorRefusal = (): ToolOutcome =>
  refused('invalid_arguments', 'cursor is not one thread_read returned: pass cursor from readMore.args (or nextCursor), or leave it out for the first page.', {
    data: { reason: 'invalid_cursor' }
  })

/** Refusal for a continuation cursor whose target messages have changed since it was issued. */
export function staleCursorRefusal(targetId: string, restartHint = 'Omit cursor to start again.'): ToolOutcome {
  return refused('invalid_arguments', `This cursor is stale because the thread's messages changed. ${restartHint}`, {
    data: { reason: 'stale_cursor', threadId: targetId }
  })
}

/** Opaque continuation cursor bound to the caller, canonical target thread, view `messages`, and message anchor. */
export function makeMessageCursor(callerThreadId: string, targetId: string, position: MessageCursorPosition): string {
  return makeCursor(callerThreadId, 'thread_read', { threadId: targetId, view: 'messages' }, position as unknown as Record<string, unknown>)
}

/** Decode and validate a `thread_read` `messages` cursor bound to `callerThreadId` and canonical `targetId`. */
export function readMessageCursor(
  callerThreadId: string,
  targetId: string,
  cursor: unknown
): { position?: MessageCursorPosition } | { refused: ToolOutcome } {
  const parsed = readCursor(callerThreadId, 'thread_read', { threadId: targetId, view: 'messages', cursor })
  if ('refused' in parsed) return parsed
  if (!parsed.position) return {}
  const pos = parsed.position as Record<string, unknown>
  const anchor = pos.anchor as Record<string, unknown> | undefined
  if (
    !isSafeNonNegInt(pos.index) ||
    !isSafeNonNegInt(pos.textOffset) ||
    (pos.mode !== 'at' && pos.mode !== 'after') ||
    !anchor ||
    typeof anchor !== 'object' ||
    !isSafeNonNegInt(anchor.index) ||
    typeof anchor.id !== 'string' ||
    anchor.id.length === 0 ||
    typeof anchor.textHash !== 'string' ||
    anchor.textHash.length === 0
  ) {
    return { refused: invalidCursorRefusal() }
  }
  if (pos.mode === 'at' && anchor.index !== pos.index) return { refused: invalidCursorRefusal() }
  if (pos.mode === 'after' && (pos.textOffset !== 0 || anchor.index + 1 !== pos.index)) return { refused: invalidCursorRefusal() }
  return {
    position: {
      index: pos.index,
      textOffset: pos.textOffset,
      mode: pos.mode,
      anchor: { index: anchor.index, id: anchor.id, textHash: anchor.textHash }
    }
  }
}

/** Verify a cursor anchor against a local transcript. */
export function checkMessageCursor(
  all: readonly TranscriptMessage[],
  position: MessageCursorPosition,
  targetId: string,
  restartHint?: string
): ToolOutcome | undefined {
  const message = all[position.anchor.index]
  if (!message) return staleCursorRefusal(targetId, restartHint)
  const text = textOf(message)
  if (message.id !== position.anchor.id || messageTextHash(text) !== position.anchor.textHash)
    return staleCursorRefusal(targetId, restartHint)
  if (position.mode === 'at' && position.textOffset > 0 && position.textOffset >= text.length)
    return staleCursorRefusal(targetId, restartHint)
  return undefined
}

/** Verify a cursor anchor against a single fetched remote row (`checkOffset` false when the row is already sliced). */
export function checkMessageRowAnchor(
  row: Pick<MessageRow, 'index' | 'id' | 'textHash' | 'text' | 'totalChars'> | undefined,
  position: MessageCursorPosition,
  targetId: string,
  restartHint?: string,
  checkOffset = true
): ToolOutcome | undefined {
  if (!row || row.index !== position.anchor.index) return staleCursorRefusal(targetId, restartHint)
  if (row.id !== position.anchor.id || row.textHash !== position.anchor.textHash)
    return staleCursorRefusal(targetId, restartHint)
  if (checkOffset && position.mode === 'at' && position.textOffset > 0 && position.textOffset >= (row.totalChars ?? row.text.length))
    return staleCursorRefusal(targetId, restartHint)
  return undefined
}

/** Why internal `textOffset` cannot be read in the message at `afterIndex`, or undefined when it can. */
export function textOffsetProblem(all: readonly TranscriptMessage[], afterIndex: number, textOffset: number): string | undefined {
  const first = textOf(all[afterIndex])
  if (textOffset > 0 && afterIndex < all.length && textOffset >= first.length)
    return `textOffset ${textOffset} is past the end of message ${afterIndex}, which has ${first.length} characters`
  return undefined
}

/** Whether `all` has any readable row at or after `fromIndex` (skipping empty system markers as `messageRows` does). */
export function hasReadableMessage(all: readonly TranscriptMessage[], fromIndex: number): boolean {
  for (let index = Math.max(0, fromIndex); index < all.length; index += 1) {
    const message = all[index]!
    if (message.role !== 'system' || textOf(message).length > 0) return true
  }
  return false
}

/**
 * The rows from `afterIndex`, `limit` at most, built one at a time so a reader that stops early reads no further. A
 * system row with no text (a tool call's or a step's marker) says nothing to a reader and is left out, unless the page
 * reads on in it (`textOffset`); every row keeps its transcript index and full-text hash.
 */
export function* messageRows(
  all: readonly TranscriptMessage[],
  page: { afterIndex: number; limit: number; textOffset: number; maxChars: number }
): Generator<MessageRow> {
  let yielded = 0
  for (let index = page.afterIndex; index < all.length && yielded < page.limit; index += 1) {
    const message = all[index]!
    const text = textOf(message)
    const from = index === page.afterIndex ? page.textOffset : 0
    if (message.role === 'system' && text.length === 0 && from === 0) continue
    yielded += 1
    const end = cutEnd(text, from + page.maxChars)
    yield {
      index,
      id: message.id,
      role: message.role,
      timestamp: message.timestamp,
      text: text.slice(from, end),
      textHash: messageTextHash(text),
      ...(from > 0 ? { textOffset: from } : {}),
      ...(end < text.length ? { truncated: true as const, totalChars: text.length, nextTextOffset: end } : {})
    }
  }
}
