/**
 * `chat-only` blocks: text in a voice mode reply that is shown and not spoken (an email, a draft, a long list). The
 * agent writes it as Markdown in a fenced block with this label:
 *
 *     I've put the email in chat.
 *
 *     ```chat-only
 *     **Subject:** Friday
 *     ```
 *
 * The chat draws the text as normal Markdown, not as code, and everything made from a reply (copy, quotes, previews,
 * notifications) uses it without the two fence lines (`showChatOnly`). Voice mode leaves the block out
 * (`withoutChatOnly`). The phone app reads the same format, so a change here is a change there.
 */
export const CHAT_ONLY_LABEL = 'chat-only'

/** A fenced block outside any other: `start` to `end` covers its fence lines, `bodyStart` to `bodyEnd` its text. */
export interface FencedBlock {
  start: number
  bodyStart: number
  bodyEnd: number
  end: number
  /** The opening fence itself: three or more backticks or tildes. */
  marker: string
  /** Spaces before the opening fence; its text drops as many from each line. */
  indent: number
  chatOnly: boolean
  /** False when the text ends before a closing fence. */
  closed: boolean
}

const OPENING = /^( {0,3})(`{3,}|~{3,})(.*)$/
/** A fence that opens on a list item's own line (`- ```js`); it closes at the item's indent. */
const LISTED_OPENING = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+)(`{3,}|~{3,})(.*)$/

/** The fenced blocks of `text` in order, read as Markdown reads them: a fence closes only at one as long, of the same kind. */
export function fencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = []
  let open: (FencedBlock & { listed: boolean }) | null = null
  for (let offset = 0; offset < text.length; ) {
    const newline = text.indexOf('\n', offset)
    const next = newline === -1 ? text.length : newline + 1
    const line = text.slice(offset, newline === -1 ? text.length : newline).replace(/\r$/, '')
    // A line back at the margin ends the list item, and the fence it left open.
    if (open?.listed && /^\S/.test(line)) {
      open.bodyEnd = open.end = offset
      open = null
    }
    if (open) {
      const close: RegExpExecArray | null = (open.listed ? /^([ \t]*)(`{3,}|~{3,})[ \t]*$/ : /^( {0,3})(`{3,}|~{3,})[ \t]*$/).exec(line)
      if (close && close[2]!.startsWith(open.marker)) {
        open.bodyEnd = offset
        open.end = next
        open.closed = true
        open = null
      }
    } else {
      const own = OPENING.exec(line)
      const opening = own ?? LISTED_OPENING.exec(line)
      // Backticks after a backtick fence make the line inline code, not a fence.
      if (opening && !(opening[2]!.startsWith('`') && opening[3]!.includes('`'))) {
        const label = opening[3]!.trim().split(/\s/, 1)[0]!.toLowerCase()
        open = {
          start: offset, bodyStart: next, bodyEnd: text.length, end: text.length, marker: opening[2]!, indent: own ? own[1]!.length : 0,
          chatOnly: own !== null && label === CHAT_ONLY_LABEL, closed: false, listed: own === null
        }
        blocks.push(open)
      }
    }
    offset = next
  }
  return blocks
}

const MAY_HOLD_BLOCK = /chat-only/i

/** Whether a line still being written may turn out to open a `chat-only` block. */
function mayOpen(line: string): boolean {
  if (/^ {1,3}$/.test(line)) return true
  const start = /^ {0,3}(`+|~+)[ \t]*([a-z-]*)[ \t]*$/i.exec(line)
  return start !== null && (start[1]!.length >= 3 ? CHAT_ONLY_LABEL.startsWith(start[2]!.toLowerCase()) : start[2] === '')
}

/** The end of what is settled in a reply still being written: its last line waits while it may open a block. */
function settledEnd(text: string, blocks: readonly FencedBlock[]): number {
  const lineStart = text.lastIndexOf('\n') + 1
  const last = blocks.at(-1)
  // Inside a block, or after the one its last line closed, that line opens nothing.
  if (last && last.start < lineStart && last.end > lineStart) return text.length
  if (last?.chatOnly && last.start === lineStart) return lineStart
  return mayOpen(text.slice(lineStart)) ? lineStart : text.length
}

/** `text`, which ends a paragraph, with a blank line after it, so what follows is not read as part of it. */
function apart(text: string): string {
  return !text.trim() || /\n[ \t]*\r?\n[ \t]*$/.test(text) ? text : text.endsWith('\n') ? `${text}\n` : `${text}\n\n`
}

/**
 * A reply as it is shown, copied and quoted: each `chat-only` block replaced by its text. With `live` (the reply is
 * still being written) a fence line that is not whole yet is held back, so it never shows as code first.
 */
export function showChatOnly(text: string, { live = false }: { live?: boolean } = {}): string {
  if (!MAY_HOLD_BLOCK.test(text) && !(live && mayOpen(text.slice(text.lastIndexOf('\n') + 1)))) return text
  const blocks = fencedBlocks(text)
  let shown = ''
  let at = 0
  for (const block of blocks) {
    if (!block.chatOnly) continue
    shown = apart(shown + text.slice(at, block.start))
    let body = text.slice(block.bodyStart, block.bodyEnd)
    if (live && !block.closed) body = body.replace(/(^|\n) {0,3}(?:`+|~+)[ \t]*$/, '$1')
    if (block.indent) body = body.replace(new RegExp(`^ {1,${block.indent}}`, 'gm'), '')
    body = showChatOnly(body, { live: live && !block.closed })
    if (block.end < text.length) {
      // A fence the text itself left open ends with the block, not with the reply.
      const inner = fencedBlocks(body).at(-1)
      if (inner && !inner.closed) body = `${body}${body.endsWith('\n') ? '' : '\n'}${inner.marker}\n`
      if (/^[ \t]*\S/.test(text.slice(block.end))) body = apart(body)
    } else if (block.closed && !live) {
      body = body.replace(/\r?\n$/, '')
    }
    shown += body
    at = block.end
  }
  return shown + text.slice(at, live ? Math.max(at, settledEnd(text, blocks)) : text.length)
}

/** Stands where a block was: Markdown that says nothing, but ends the sentence before it. */
const SKIPPED = '\n<!-- -->\n\n'

/**
 * A reply as voice mode says it: without its `chat-only` blocks, and without a last line that may still open one. As
 * the reply grows this only ever grows at its end, so it can be spoken while the reply is being written. Empty when
 * there is nothing but blocks.
 */
export function withoutChatOnly(text: string): string {
  const found = MAY_HOLD_BLOCK.test(text)
  if (!found && !mayOpen(text.slice(text.lastIndexOf('\n') + 1))) return text
  const blocks = fencedBlocks(text)
  let spoken = ''
  let words = false
  let at = 0
  const take = (part: string): void => {
    spoken += part
    words ||= part.trim() !== ''
  }
  for (const block of blocks) {
    // An opening line that is not whole yet may still get another label.
    if (!block.chatOnly || text[block.bodyStart - 1] !== '\n') continue
    take(text.slice(at, block.start))
    spoken += SKIPPED
    at = block.end
  }
  take(text.slice(at, Math.max(at, settledEnd(text, blocks))))
  return words ? spoken : ''
}
