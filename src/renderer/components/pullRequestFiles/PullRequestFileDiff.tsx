import { useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { FileDiff, useVirtualizer } from '@pierre/diffs/react'
import { VirtualizedFileDiff, type DiffLineAnnotation, type FileDiff as FileDiffInstance } from '@pierre/diffs'
import type { PullRequestFile, PullRequestFileContent } from '../../../shared/pullRequestFiles'
import { diffSurfaceStyle, useDiffThemeType } from '../../lib/diffTheme'
import { useDiffWorkersReady } from '../../lib/diffWorkers'
import { diffDrawing, diffInstead, useFileComparison, useFileSides } from '../changes/fileDiff'
import type { HunkRange } from '../changes/changesModel'
import type { ActivityThread } from '../pullRequestActivityLogic'
import { JumpContext } from '../pullRequestPanelMemory'
import { ThreadView, useGoToRemark } from '../PullRequestRemarks'
import { gapAround, isDrawn, threadPlace, type LinePlace } from './filesModel'
import { PictureSides } from './PictureSides'

/** Where a file was left: a line at the top of the view, so it is found again whatever was measured or opened before it. */
export interface FilePosition extends LinePlace {
  /** Pixels the line is below the top. */
  offset: number
}

interface PullRequestFileDiffProps {
  file: PullRequestFile
  read: () => Promise<PullRequestFileContent>
  /** Reads the file again when it changes. */
  version: string
  onRetry: () => void
  split: boolean
  wrap: boolean
  ignoreWhitespace: boolean
  threads: readonly ActivityThread[]
  now: number
  /** The change J and K are at. */
  focusedHunk: number | null
  onHunks: (hunks: HunkRange[]) => void
  /** A line to go to, once. */
  goTo: LinePlace | null
  onWent: () => void
  position: FilePosition | null
  onPosition: (position: FilePosition) => void
}

type Annotation = { thread: ActivityThread }

/** Room above a line that was gone to. */
const ABOVE = 96

/**
 * One file of a pull request, read-only: its diff with the comments under their lines, and after it the ones whose
 * lines it does not show. Only what is on screen is drawn, however long the file is; the scroller around it does that.
 */
export function PullRequestFileDiff({
  file, read, version, onRetry, split, wrap, ignoreWhitespace, threads, now, focusedHunk, onHunks, goTo, onWent, position, onPosition
}: PullRequestFileDiffProps) {
  const { path, oldPath } = file
  const content = useFileSides<PullRequestFileContent>(path, version, read)
  const comparison = useFileComparison(content.sides, { path, oldPath, ignoreWhitespace })
  const { metadata, hunks } = comparison
  const themeType = useDiffThemeType()
  const canDraw = useDiffWorkersReady()
  const scroller = useVirtualizer()
  const drawn = useRef<{ node: HTMLElement; diff: VirtualizedFileDiff<Annotation> } | null>(null)
  const [ready, setReady] = useState(false)
  const [marked, setMarked] = useState<LinePlace | null>(null)

  useEffect(() => () => { drawn.current = null }, [])

  const tellHunks = useRef(onHunks)
  tellHunks.current = onHunks
  useEffect(() => tellHunks.current(hunks), [hunks])

  const [inPlace, elsewhere] = useMemo(() => {
    const placed: DiffLineAnnotation<Annotation>[] = []
    const rest: ActivityThread[] = []
    for (const thread of threads) {
      const place = threadPlace(thread)
      if (place && metadata && isDrawn(metadata, place)) placed.push({ side: place.side, lineNumber: place.line, metadata: { thread } })
      else rest.push(thread)
    }
    return [placed, rest]
  }, [threads, metadata])

  const options = useMemo(() => ({
    ...diffDrawing({ themeType, split, wrap }),
    onPostRender: (node: HTMLElement, diff: FileDiffInstance<Annotation>) => {
      if (!(diff instanceof VirtualizedFileDiff)) return
      drawn.current = { node, diff }
      setReady(true)
    }
  }), [themeType, split, wrap])

  const root = () => scroller?.getRoot() as HTMLElement | undefined
  /** Scrolls so that a line is `below` pixels under the top; false when the diff has no such line. */
  const scrollTo = useCallback((place: LinePlace, below: number): boolean => {
    const at = drawn.current
    const view = root()
    const line = at?.diff.getLinePosition(place.line, place.side)
    if (!at || !view || !line) return false
    view.scrollTop = scroller!.getOffsetInScrollContainer(at.node) + line.top - below
    return true
  }, [scroller])

  // Back where the file was left, or to a line a link named, which may be among the hidden ones.
  const started = useRef(false)
  const [settled, setSettled] = useState(!position && !goTo)
  useEffect(() => {
    if (!ready || !metadata) return
    const to = goTo ?? (started.current ? null : position)
    started.current = true
    if (!to) return
    if (goTo) {
      const gap = gapAround(metadata, goTo)
      if (gap) drawn.current?.diff.expandHunk(gap.index, 'both', gap.lines)
      setMarked(goTo)
      onWent()
    }
    // The file's height, and the lines that were hidden, are laid out in the next frame, and a comment above it is
    // measured in the one after; a scroll before that is taken back.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      scrollTo(to, goTo || !position ? ABOVE : position.offset)
      setSettled(true)
    }))
  }, [ready, metadata, goTo])

  useEffect(() => {
    const hunk = focusedHunk === null ? undefined : hunks[focusedHunk]
    if (!hunk) return
    setMarked(null)
    scrollTo(hunk.additions > 0 ? { side: 'additions', line: hunk.newStart } : { side: 'deletions', line: hunk.oldStart }, ABOVE)
  }, [focusedHunk, hunks])

  const tellPosition = useRef(onPosition)
  tellPosition.current = onPosition
  useEffect(() => {
    const view = root()
    if (!view || !metadata || !settled) return
    let frame = 0
    const note = () => {
      frame = 0
      const at = drawn.current
      if (!at) return
      const top = view.scrollTop - scroller!.getOffsetInScrollContainer(at.node)
      const line = at.diff.getNumericScrollAnchor(Math.max(0, top))
      if (line?.side) tellPosition.current({ side: line.side, line: line.lineNumber, offset: line.top - top })
    }
    const scrolled = () => { frame ||= requestAnimationFrame(note) }
    view.addEventListener('scroll', scrolled, { passive: true })
    return () => {
      view.removeEventListener('scroll', scrolled)
      cancelAnimationFrame(frame)
    }
  }, [scroller, metadata, settled])

  // Not seen at its top on the way to where it was left.
  const style = useMemo<CSSProperties>(() => ({ ...diffSurfaceStyle(themeType, 'var(--pane-surface, var(--bg-primary))'), visibility: settled ? undefined : 'hidden' }), [themeType, settled])
  const focused = focusedHunk === null ? undefined : hunks[focusedHunk]
  const selected = focused
    ? focused.additions > 0
      ? { side: 'additions' as const, start: focused.newStart, end: focused.newEnd }
      : { side: 'deletions' as const, start: focused.oldStart, end: focused.oldEnd }
    : marked ? { side: marked.side, start: marked.line, end: marked.line } : null

  const { sides } = content
  const instead = sides?.images
    ? <PictureSides sides={sides} images={sides.images} onRetry={content.retry} />
    : diffInstead({ ...content, retry: () => { onRetry(); content.retry() } }, comparison, ignoreWhitespace)
  return (
    <>
      {instead || !metadata || !canDraw ? instead : (
        <FileDiff
          key={themeType}
          fileDiff={metadata}
          options={options}
          style={style}
          lineAnnotations={inPlace}
          renderAnnotation={({ metadata: { thread } }) => <div className="pr-file-remark"><ThreadView thread={thread} now={now} inDiff="line" /></div>}
          selectedLines={selected}
        />
      )}
      {sides && elsewhere.length > 0 && (
        <section className="pr-file-rest" aria-label="Comments on lines that are not shown">
          <h3 className="pr-file-rest-title">Other comments</h3>
          {elsewhere.map((thread) => <div key={thread.key} className="pr-file-remark"><ThreadView thread={thread} now={now} inDiff="file" /></div>)}
        </section>
      )}
    </>
  )
}
