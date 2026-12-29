import type { ReviewFileSide } from '../../../shared/review'
import type { DiffPart, PullRequestFile, PullRequestFileContent } from '../../../shared/pullRequestFiles'
import type { FileComparison } from '../changes/fileDiff'
import type { ActivityFile, ActivityThread } from '../pullRequestActivityLogic'
import { isDrawn, type LinePlace } from './filesModel'

/**
 * Which lines of a pull request a comment can be written on, and where those lines are after a later push. No React or
 * store imports, so tests can load it.
 */

export interface LineRange {
  side: LinePlace['side']
  start: number
  end: number
}

/** Lines as they were when a comment was written on them, with the ones around them, which tell a `}` from the next. */
export interface LineAnchor {
  before: string[]
  lines: string[]
  after: string[]
}

type Metadata = NonNullable<FileComparison['metadata']>
type Row = { additions: number | null; deletions: number | null }

const AROUND = 3

/** The rows a part of the diff draws, top to bottom, with the numbers each has. */
function rowsOf({ hunkContent }: Metadata['hunks'][number]): Row[] {
  return hunkContent.flatMap((part): Row[] => (part.type === 'context'
    ? Array.from({ length: part.lines }, (_, at) => ({ additions: part.additionLineIndex + at + 1, deletions: part.deletionLineIndex + at + 1 }))
    : [
        ...Array.from({ length: part.deletions }, (_, at) => ({ additions: null, deletions: part.deletionLineIndex + at + 1 })),
        ...Array.from({ length: part.additions }, (_, at) => ({ additions: part.additionLineIndex + at + 1, deletions: null }))
      ]))
}

/** The line drawn under or above another one; null at either end. */
export function lineBeside(metadata: Metadata, { side, line }: LinePlace, step: 1 | -1): LinePlace | null {
  const rows = metadata.hunks.flatMap(rowsOf)
  const at = rows.findIndex((row) => row[side] === line)
  const next = at < 0 ? undefined : rows[at + step]
  return next ? (next.additions !== null ? { side: 'additions', line: next.additions } : { side: 'deletions', line: next.deletions! }) : null
}

const partOf = (parts: readonly DiffPart[], { side, line }: LinePlace): { start: number; end: number } | null => {
  for (const [oldStart, oldLines, newStart, newLines] of parts) {
    const [start, count] = side === 'additions' ? [newStart, newLines] : [oldStart, oldLines]
    if (line >= start && line < start + count) return { start, end: start + count - 1 }
  }
  return null
}

/** Whether the host takes a comment on a line: only where its own diff shows it. Where it gives no diff, ours stands for it. */
export function canComment(file: Pick<PullRequestFile, 'parts'>, metadata: Metadata, place: LinePlace): boolean {
  return isDrawn(metadata, place) && (!file.parts || partOf(file.parts, place) !== null)
}

/** Whether the host takes a comment on all of these lines together: one part of its diff has them. */
export function inParts({ parts }: Pick<PullRequestFile, 'parts'>, { side, start, end }: LineRange): boolean {
  const part = parts && partOf(parts, { side, line: end })
  return !parts || (part !== null && part!.start <= start)
}

/**
 * The lines a comment is for when someone chose from one line to another: of one side, since the host takes no more, and
 * within one part of its diff. Lines that did not change are the new side's. Null where no comment can be.
 */
export function commentRange(file: Pick<PullRequestFile, 'parts'>, metadata: Metadata, from: LinePlace, to: LinePlace): LineRange | null {
  const hunk = metadata.hunks.find((candidate) => isDrawn({ ...metadata, hunks: [candidate] }, to))
  if (!hunk) return null
  const rows = rowsOf(hunk)
  const last = rows.findIndex((row) => row[to.side] === to.line)
  const held = rows.findIndex((row) => row[from.side] === from.line)
  // From another part of the diff: as far as this one goes that way.
  const first = held >= 0 ? held : from.line < to.line ? 0 : rows.length - 1
  const has = (side: LinePlace['side']) => rows[first][side] !== null && rows[last][side] !== null
  const side = !has('additions') && has('deletions') ? 'deletions' : 'additions'
  const lines = rows.slice(Math.min(first, last), Math.max(first, last) + 1).flatMap((row) => row[side] ?? [])
  const near = first <= last ? lines[lines.length - 1] : lines[0]
  const part = file.parts ? partOf(file.parts, { side, line: near }) : { start: 1, end: Infinity }
  return part && { side, start: Math.max(lines[0], part.start), end: Math.min(lines[lines.length - 1], part.end) }
}

const textLines = (side: ReviewFileSide): string[] => (side && 'content' in side ? side.content.split(/\r?\n/) : [])

/** The lines of one side of a file. */
export function sideLines(content: Pick<PullRequestFileContent, 'original' | 'modified'>, side: LineRange['side']): string[] {
  return textLines(side === 'additions' ? content.modified : content.original)
}

/** Whether a file has these lines at this place, as they were when a comment was written on them. */
export function readsAt(anchor: LineAnchor, lines: readonly string[], end: number): boolean {
  return anchor.lines.length > 0 && anchor.lines.every((text, at) => lines[end - anchor.lines.length + at] === text)
}

/**
 * The comments that were made on one commit, at the lines they had there; a page's own are at the newest commit's. Its
 * old side is not the pull request's, so a comment there is only at its line when `lines` has it.
 */
export function threadsOfCommit(files: readonly ActivityFile[], commit: string): ActivityFile[] {
  return files.flatMap((file) => {
    const threads = file.threads.flatMap((thread) => {
      const { made } = thread.root
      return made?.commit === commit ? { ...thread, line: made.line, startLine: made.startLine, outdated: false } : []
    })
    return threads.length > 0 ? { ...file, threads, commentCount: threads.reduce((count, { replies }) => count + 1 + replies.length, 0) } : []
  })
}

/** Whether a line of the old side reads as the one a thread was made on. Long lines are kept cut. */
export function readsAsMade({ root, line }: ActivityThread, lines: readonly string[]): boolean {
  const code = root.code?.lines.at(-1)?.slice(1)
  const text = line === null ? undefined : lines[line - 1]
  return Boolean(code) && text !== undefined && (text === code || (code!.length > 200 && text.startsWith(code!)))
}

export function anchorAt(lines: readonly string[], { start, end }: Pick<LineRange, 'start' | 'end'>): LineAnchor {
  return { before: lines.slice(Math.max(0, start - 1 - AROUND), start - 1), lines: lines.slice(start - 1, end), after: lines.slice(end, end + AROUND) }
}

/**
 * The first line of what `anchor` was put on, in the file as it is now; null when it changed, or when it can't be told
 * from other lines that read the same. Lines whose neighbours changed are still found when nothing else reads like them.
 */
export function findAnchor({ before, lines, after }: LineAnchor, file: readonly string[]): number | null {
  if (lines.length === 0) return null
  const reads = (at: number, words: readonly string[]) => at >= 0 && words.every((word, index) => file[at + index] === word)
  const found: number[] = []
  for (let at = 0; at + lines.length <= file.length; at++) if (reads(at, lines)) found.push(at)
  const whole = found.filter((at) => reads(at - before.length, before) && reads(at + lines.length, after))
  if (whole.length === 1) return whole[0] + 1
  // One short line that is left, a bracket for example, need not be the one it was.
  const says = lines.join('').replace(/[^\p{L}\p{N}]/gu, '').length >= 4
  return whole.length === 0 && found.length === 1 && says ? found[0] + 1 : null
}
