/**
 * How a file starts, in a few plain lines: what the small card of a file shows of it, here and on another device. The
 * computer that has the file works it out (`src/mms/files/fileStart.ts`); a file with nothing to read has none.
 */
export interface FileStart {
  /** Its own first heading, when it opens with one. */
  title?: string
  /** Its first lines. A tab parts the cells of a table's row; nothing else has one. */
  text: string
  /** Code, or data written like it: shown in the code font. */
  code?: true
}

/** The lines a card has room for, and the letters of one line. */
export const FILE_START_LINES = 10
export const FILE_START_LINE_LENGTH = 240

/** What another computer says of how a file starts, or undefined when it is not that. */
export function asFileStart(value: unknown): FileStart | undefined {
  const start = value as Partial<Record<keyof FileStart, unknown>> | null | undefined
  if (!start || typeof start !== 'object' || typeof start.text !== 'string') return undefined
  const title = typeof start.title === 'string' ? start.title.slice(0, FILE_START_LINE_LENGTH) : ''
  const text = start.text.slice(0, FILE_START_LINES * (FILE_START_LINE_LENGTH + 1))
  return title || text ? { ...(title ? { title } : {}), text, ...(start.code === true ? { code: true } : {}) } : undefined
}
