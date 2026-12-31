import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { parseDiffFromFile, type FileDiffMetadata } from '@pierre/diffs'
import type { ReviewFileSide } from '../../../shared/review'
import { errorText } from '../../lib/errorText'
import { diffUnsafeCSS } from '../../lib/diffTheme'
import { DelayedLoader } from '../ui/DelayedLoader'
import { isPlaceholderSide, placeholderFor } from '../review/reviewModel'
import { contentHash, hunksFromMetadata, type HunkRange } from './changesModel'

/**
 * One file's diff from its two sides, wherever they are read from: a folder on this computer (`ChangesDiff`) or a pull
 * request on GitHub (`PullRequestFileDiff`). Reading, comparing, how it is drawn and what shows in its place are the
 * same for both; comments and actions are each one's own.
 */

export interface FileSides {
  original: ReviewFileSide
  modified: ReviewFileSide
}

/**
 * Code reads as typed: no ligatures (`===`, `=>`, `>=`, `...` stay separate characters). In the unified view a
 * removed line's number is left out of the one-column gutter so the numbers read in order (its red marker stays).
 */
export const NO_LIGATURES = `
:host, [data-diff], [data-file], [data-code], [data-line], [data-column-number] {
  --diffs-font-features: "liga" 0, "calt" 0;
  font-variant-ligatures: none;
  font-feature-settings: "liga" 0, "calt" 0;
}
`
const UNIFIED_GUTTER = `
[data-diff-type='single'] [data-column-number][data-line-type='change-deletion'] [data-line-number-content] {
  visibility: hidden;
}
/* The gutter draws the whole "more lines" bar; without this the code column's own bar shows as a scrap at its end. */
[data-diff-type='single'] [data-content] > [data-separator='line-info'] {
  background: none;
}
[data-diff-type='single'] [data-content] > [data-separator='line-info'] > * {
  visibility: hidden;
}
`

/** How a diff is drawn: hunks with "more lines" between them, a changed word marked in its line. `background` is as in `diffSurfaceStyle`. */
export function diffDrawing({ themeType, split, wrap = false, background }: { themeType: 'light' | 'dark'; split: boolean; wrap?: boolean; background?: string }) {
  return {
    theme: { dark: 'github-dark', light: 'github-light' } as const,
    themeType,
    unsafeCSS: diffUnsafeCSS(themeType, background) + NO_LIGATURES + (split ? '' : UNIFIED_GUTTER),
    diffStyle: split ? ('split' as const) : ('unified' as const),
    disableFileHeader: true,
    hunkSeparators: 'line-info' as const,
    expansionLineCount: 20,
    lineDiffType: 'word-alt' as const,
    overflow: wrap ? ('wrap' as const) : ('scroll' as const)
  }
}

export interface FileRead<T> {
  /** The sides last read for `key`; they stay while `version` reads them again. */
  sides: T | null
  error: string | null
  retry: () => void
}

/** Reads the sides `key` names, and again in place when `version` changes. */
export function useFileSides<T extends FileSides>(key: string, version: unknown, read: () => Promise<T>): FileRead<T> {
  const [loaded, setLoaded] = useState<{ key: string; sides: T } | null>(null)
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null)
  const [retries, setRetries] = useState(0)
  const reader = useRef(read)
  reader.current = read
  useEffect(() => {
    let cancelled = false
    reader.current().then(
      (sides) => {
        if (cancelled) return
        setLoaded({ key, sides })
        setFailed(null)
      },
      (error: unknown) => {
        if (!cancelled) setFailed({ key, message: errorText(error) })
      }
    )
    return () => {
      cancelled = true
    }
  }, [key, version, retries])
  return {
    sides: loaded?.key === key ? loaded.sides : null,
    error: failed?.key === key ? failed.message : null,
    retry: () => {
      setFailed(null)
      setRetries((value) => value + 1)
    }
  }
}

const textOf = (side: ReviewFileSide): string => (side && 'content' in side ? side.content : '')

export interface FileComparison {
  /** Null while there are no sides, and for a side that has no text to compare. */
  metadata: FileDiffMetadata | null
  hunks: HunkRange[]
  oldText: string
  newText: string
}

export function useFileComparison(sides: FileSides | null, { path, oldPath, ignoreWhitespace }: { path: string; oldPath?: string; ignoreWhitespace: boolean }): FileComparison {
  const comparable = sides !== null && !isPlaceholderSide(sides.original) && !isPlaceholderSide(sides.modified)
  const oldText = sides ? textOf(sides.original) : ''
  const newText = sides ? textOf(sides.modified) : ''
  const metadata = useMemo(() => {
    if (!sides || !comparable) return null
    const metadata = parseDiffFromFile(
      sides.original === null ? null : { name: oldPath ?? path, contents: oldText },
      sides.modified === null ? null : { name: path, contents: newText },
      { context: 3, ignoreWhitespace }
    )
    // The library takes two diffs with one key for the same, and names a file's after its path alone: another version of
    // the file would keep the first one's colours and lines.
    metadata.cacheKey = [oldPath ?? '', path, contentHash(oldText), contentHash(newText), ignoreWhitespace].join('\0')
    return metadata
  }, [sides, comparable, oldPath, path, oldText, newText, ignoreWhitespace])
  const hunks = useMemo(() => (metadata ? hunksFromMetadata(metadata) : []), [metadata])
  return { metadata, hunks, oldText, newText }
}

/** What shows in a diff's place: that it loads or could not, why it has none, or nothing when there is one to draw. */
export function diffInstead({ sides, error, retry }: FileRead<FileSides>, { metadata, hunks }: FileComparison, ignoreWhitespace: boolean): ReactNode {
  if (error && !sides) {
    return (
      <div className="changes-card-note" role="alert">
        <span title={error}>Couldn't load this diff</span>
        <button type="button" className="changes-link" onClick={retry}>Retry</button>
      </div>
    )
  }
  if (!sides) return <div className="changes-card-note"><DelayedLoader size="small" label="Loading diff" /></div>
  if (!metadata) {
    const status = sides.original === null ? 'added' : sides.modified === null ? 'deleted' : 'modified'
    return <div className="changes-card-note">{placeholderFor(isPlaceholderSide(sides.modified) ? sides.modified : sides.original, status) ?? 'Not shown'}</div>
  }
  if (hunks.length === 0) return <div className="changes-card-note">{ignoreWhitespace ? 'Only whitespace changed' : 'No changed lines'}</div>
  return null
}
