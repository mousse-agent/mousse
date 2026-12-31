import { fencedBlocks } from './chatOnly'
import { markdownWords, PREVIEW_SOURCE_CHARS } from './markdownWords'

/**
 * The words of a Group's messages, read as Markdown. They were written by other people and their bots, for a chat: what
 * nobody means as a mark there stays as typed. Threads keep some of it themselves (`guardCasualMarkdown`), and marks
 * inside a line are weighed once they are read (`asTyped` in GroupMessageText.tsx). Browser-safe.
 */

/** Characters that turn the direction of the words after them around: another person's words could read as something else. */
export const TURNS = /[\u202a-\u202e\u2066-\u2069]/g

const QUOTED = /^ {0,3}>(?=\s|$)/
/** More than anybody writes, and what takes seconds to draw: anyone in a Group could hold up the others with one message. */
const MOST_MARKS = 600
const MOST_CODE_BLOCKS = 100
const NESTED = /^[ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+){40}/m
const PARAGRAPHS = /\n(?=[ \t]*(?:\n|[-*+>#|]|\d))/

/** Blank lines, which end a table. Those before a list item are left out when a message is drawn, so they do not. */
const TABLE_ENDS = /\n{2,}(?!\n|[ \t]*(?:[-*+]|\d+[.)])\s)/

/**
 * How many cells the tables of `text` come to, at most. Drawing one fills each row up to its header's columns, so a wide
 * header and thousands of rows of a single `|` ask for millions. Counted in the text: reading it as Markdown makes them.
 */
function cellsIn(text: string): number {
  let cells = 0
  for (const stretch of text.replace(/\r\n?/g, '\n').split(TABLE_ENDS)) {
    let columns = 0
    for (const line of stretch.split('\n')) {
      cells += columns
      if (!/[^\s>|:-]/.test(line)) columns = Math.max(columns, line.match(/-+/g)?.length ?? 0)
    }
  }
  return cells
}

const NUMBERED = /^( {0,3}(\d{1,9}))(?=[.)](?:\s|$))/

/**
 * `text` with a backslash before the marks at the start of a line that are none in a chat, outside code:
 * - a number opens a list only at 1, so `24. December` is a day; a list that began goes on after other words;
 * - a quote is `> ` with words, so `>5 people` and `>>>` are not one, and it ends with its line: an answer typed right
 *   under it is not the quoted person's;
 * - `#` alone would show nothing.
 *
 * Undefined for a message made of marks, which shows as typed.
 */
export function groupMarkdown(text: string): string | undefined {
  const code = fencedBlocks(text)
  // A cell somebody wrote takes at least one character.
  if (code.length > MOST_CODE_BLOCKS || cellsIn(text) > text.length) return undefined
  let counting = false
  const prose = (part: string) => {
    if (!/^ {0,3}[>#\d]/m.test(part)) return part
    const lines = part.split('\n')
    return lines
      .map((line, i) => {
        const quoted = [lines[i - 1], line, lines[i + 1]].map((one) => one !== undefined && QUOTED.test(one))
        if (quoted[1] && (/>\s*\S/.test(line) || quoted[0] || quoted[2])) return line
        const number = NUMBERED.exec(line)
        counting ||= !!number && Number(number[2]) <= 1
        const typed = number && !counting ? line.replace(number[1]!, '$&\\') : line.replace(/^( {0,3})(?=>|#{1,6}\s*$)/, '$1\\')
        return quoted[0] && line.trim() ? `\n${typed}` : typed
      })
      .join('\n')
  }
  let marked = ''
  let at = 0
  for (const { start, end } of [...code, { start: text.length, end: text.length }]) {
    const part = text.slice(at, start)
    if (NESTED.test(part) || part.split(PARAGRAPHS).some((one) => (one.match(/[*_~[]/g)?.length ?? 0) > MOST_MARKS)) return undefined
    marked += prose(part) + text.slice(start, end)
    at = end
  }
  return marked
}

/**
 * What a message says, on one line and without its marks. The numbers of a list stay, a picture is its name, as the
 * message shows it, and paths and names keep their stars and underscores. Only the first `maxChars` are read.
 */
export function groupLine(text: string, maxChars = PREVIEW_SOURCE_CHARS): string {
  // One character more says that there is more.
  const start = text.slice(0, maxChars + 1)
  const marked = (groupMarkdown(start) ?? start)
    .replace(/^([ \t]*\d{1,9})(?=[.)]\s)/gm, '$1\\')
    .replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace('¯\\_(', '¯\\\\\\_(')
    // grid[0][1]
    .replace(/(?<=\])\[(?=[^\]]*\](?!\())/g, '\\[')
    .replace(/(?<=\/)(?:\*+(?=[./])|_+)|(?<!\w)__\w+__(?!\w)/g, (mark) => mark.replace(/[*_]/g, '\\$&'))
  return (markdownWords(marked, { maxChars }) || text.replace(/\s+/g, ' ').trim()).replace(TURNS, '')
}
