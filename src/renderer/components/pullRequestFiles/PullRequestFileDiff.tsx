import { Fragment, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react'
import { FileDiff, useVirtualizer } from '@pierre/diffs/react'
import { VirtualizedFileDiff, type DiffLineAnnotation, type FileDiff as FileDiffInstance, type OnDiffLineEnterLeaveProps, type SelectedLineRange } from '@pierre/diffs'
import type { PullRequestFile, PullRequestFileContent } from '../../../shared/pullRequestFiles'
import { diffSurfaceStyle, useDiffThemeType } from '../../lib/diffTheme'
import { useDiffWorkersReady } from '../../lib/diffWorkers'
import { addLineComment, usePageDraft, usePullRequestDrafts, type PendingLineComment } from '../../stores/pullRequestDrafts'
import { diffDrawing, diffInstead, useFileComparison, useFileSides } from '../changes/fileDiff'
import { commentTarget, type HunkRange } from '../changes/changesModel'
import type { ActivityThread } from '../pullRequestActivityLogic'
import { JumpContext } from '../pullRequestPanelMemory'
import { ThreadView, useGoToRemark, useRemarkTools } from '../PullRequestRemarks'
import { gapAround, isDrawn, threadPlace, type LinePlace } from './filesModel'
import { LineComment, TakenLine } from './LineComment'
import { anchorAt, canComment, commentRange, lineBeside, readsAsMade, readsAt, sideLines, type LineRange } from './lineComments'
import { PictureSides } from './PictureSides'

/** Where a file was left: a line at the top of the view, so it is found again whatever was measured or opened before it. */
export interface FilePosition extends LinePlace {
  /** Pixels the line is below the top. */
  offset: number
}

/** What the keys do with the lines of the file that is shown. Each says whether it did something. */
export interface LineKeys {
  /** Writes a comment on the lines chosen, else the one under the pointer, else the change J and K are at. */
  comment: () => boolean
  /** Chooses the next line up or down, or with `more` lines up to it. */
  step: (by: 1 | -1, more: boolean) => boolean
  clear: () => boolean
}

/** Both sides, and the commit they were read for, with the parts of them the host takes comments on in that commit. */
export type FileContent = PullRequestFileContent & Pick<PullRequestFile, 'parts'> & { head: string }

interface PullRequestFileDiffProps {
  file: PullRequestFile
  /** Only one commit's changes are shown. */
  ofCommit: boolean
  read: () => Promise<FileContent>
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
  keys: Ref<LineKeys>
}

/** `line`: one that is not sent. `taken`: one the host has, until the page is read with it. */
type Annotation = { kind: 'thread'; thread: ActivityThread } | { kind: 'line' | 'taken'; id: string }
type Placed = DiffLineAnnotation<{ of: Annotation }>
/** What tells where an unsent comment stands; its words change with every key. */
type Standing = Pick<PendingLineComment, 'id' | 'side' | 'line' | 'startLine' | 'head' | 'open' | 'lostIn' | 'anchor'>

const annotationKey = (annotation: Annotation): string => (annotation.kind === 'thread' ? annotation.thread.key : annotation.id)
const sideOf = ({ side }: Pick<PendingLineComment, 'side'>): LinePlace['side'] => (side === 'LEFT' ? 'deletions' : 'additions')
const isRange = (a: LineRange, b: LineRange): boolean => a.side === b.side && a.start === b.start && a.end === b.end

/** The comments on this file, as text that only changes when one of them stands elsewhere. */
function standings(lines: readonly PendingLineComment[] | undefined, path: string): string {
  return JSON.stringify((lines ?? []).filter((line) => line.path === path).map(({ id, side, line, startLine, head, open, lostIn, anchor }): Standing => ({ id, side, line, startLine, head, open, lostIn, anchor })))
}

/**
 * The button beside a line only shows where the host takes a comment, and in the gutter, so it covers no code. A comment
 * under lines that are chosen is not one of them.
 */
const LINE_BUTTON = `
:host([data-no-comment]) [data-gutter-utility-slot] {
  display: none;
}
[data-utility-button] {
  background: var(--accent);
  color: var(--accent-contrast, #fff);
  width: 16px;
  height: 16px;
  margin: 2px calc(-1ch - 1px) 0 0;
}
[data-line-annotation][data-selected-line],
[data-gutter-buffer='annotation'][data-selected-line] {
  background: var(--diffs-bg);
}
`

/** What the diff stands on: the panel itself. */
const GROUND = 'var(--pane-surface, var(--bg-primary))'
/** A pointer that goes less far than this while it is pressed was only pressed. */
const DRAG_PX = 4
/** Room above a line that was gone to. */
const ABOVE = 96
const NO_SIDES = { original: null, modified: null }

/**
 * The button is gone with the rows when those are drawn again, as when their colours arrive, and the diff only brings it
 * back once the mouse moves. A press before that chose the line instead, so the diff is told where the mouse is.
 */
function keepButton({ shadowRoot }: HTMLElement, pointer: PointerEvent | null): void {
  if (!pointer || !shadowRoot || shadowRoot.querySelector('[data-utility-button]')) return
  const { clientX, clientY, pointerType } = pointer
  shadowRoot.elementFromPoint(clientX, clientY)?.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY, pointerType, bubbles: true }))
}

/** What the lines are drawn from. What comes while someone aims at one of them or presses it waits, since it would move them. */
function useStill<T extends readonly unknown[]>(newest: [...T], held: boolean): [...T] {
  const drawn = useRef(newest)
  if (!held) drawn.current = newest
  return drawn.current
}

/**
 * One file of a pull request, read-only: its diff with the comments under their lines, and after it the ones whose
 * lines it does not show. Only what is on screen is drawn, however long the file is; the scroller around it does that.
 */
export function PullRequestFileDiff({
  file, ofCommit, read, version, onRetry, split, wrap, ignoreWhitespace, threads: newestThreads, now, focusedHunk, onHunks, goTo, onWent, position, onPosition, keys
}: PullRequestFileDiffProps) {
  const { path, oldPath } = file
  const { draft, actions } = useRemarkTools()
  const [aimed, setAimed] = useState(false)
  const [pressed, setPressed] = useState(false)
  const [content, threads, held, sent] = useStill([
    useFileSides<FileContent>(path, version, read),
    newestThreads,
    usePageDraft(draft, ({ lines }) => standings(lines, path)),
    usePullRequestDrafts(({ taken }) => standings(taken[draft], path))
  ], aimed || pressed)
  const comparison = useFileComparison(content.sides, { path, oldPath, ignoreWhitespace })
  const { metadata, hunks } = comparison
  const themeType = useDiffThemeType()
  const canDraw = useDiffWorkersReady()
  const scroller = useVirtualizer()
  const drawn = useRef<{ node: HTMLElement; diff: VirtualizedFileDiff<{ of: Annotation }> } | null>(null)
  const [ready, setReady] = useState(false)
  const [marked, setMarked] = useState<LinePlace | null>(null)

  useEffect(() => () => { drawn.current = null }, [])

  const tellHunks = useRef(onHunks)
  tellHunks.current = onHunks
  useEffect(() => tellHunks.current(hunks), [hunks])

  const pending = useMemo(() => JSON.parse(held) as Standing[], [held])
  const sides = content.sides
  const [inPlace, elsewhere] = useMemo(() => {
    const placed: Placed[] = []
    const rest: Annotation[] = []
    const texts = { additions: sideLines(sides ?? NO_SIDES, 'additions'), deletions: sideLines(sides ?? NO_SIDES, 'deletions') }
    const put = (place: LinePlace | null, annotation: Annotation) => {
      if (place && metadata && isDrawn(metadata, place)) placed.push({ side: place.side, lineNumber: place.line, metadata: { of: annotation } })
      else rest.push(annotation)
    }
    for (const thread of threads) {
      const place = threadPlace(thread)
      put(!ofCommit || place?.side !== 'deletions' || readsAsMade(thread, texts.deletions) ? place : null, { kind: 'thread', thread })
    }
    const unsent = (line: Standing, kind: 'line' | 'taken') => {
      const place = { side: sideOf(line), line: line.line }
      const here = !line.lostIn && line.head === sides?.head && readsAt(line.anchor, texts[place.side], place.line)
      // One commit shows the ones on its own lines only.
      if (!ofCommit || (here && metadata && isDrawn(metadata, place))) put(here ? place : null, { kind, id: line.id })
    }
    for (const line of JSON.parse(sent) as Standing[]) unsent(line, 'taken')
    for (const line of pending) unsent(line, 'line')
    return [placed, rest]
  }, [threads, pending, sent, metadata, sides, ofCommit])

  /** Comments are written on the pull request's own lines, as its newest commit has them. */
  const commenting = actions !== null && !ofCommit && metadata !== null
  /** The lines chosen by dragging or with the keys, as they were chosen. */
  const [chosen, setChosen] = useState<{ from: LinePlace; to: LinePlace } | null>(null)
  /** The comment whose form was opened here last, and how many were before it. */
  const [opened, setOpened] = useState<{ id: string; times: number } | null>(null)
  const forgetOpened = useCallback((id: string) => setOpened((now) => (now?.id === id ? null : now)), [])
  const hovered = useRef<LinePlace | null>(null)
  /** Where the mouse is, while it is over the file. */
  const pointer = useRef<PointerEvent | null>(null)
  const range = useMemo(() => (chosen && metadata && sides ? commentRange(sides, metadata, chosen.from, chosen.to) : null), [chosen, metadata, sides])
  const write = (at: LineRange): boolean => {
    if (!commenting || !sides) return false
    const known = pending.find((line) => line.open && line.head === sides.head && isRange({ side: sideOf(line), start: line.startLine ?? line.line, end: line.line }, at))
    const id = known?.id ?? addLineComment(draft, {
      path, side: at.side === 'deletions' ? 'LEFT' : 'RIGHT', line: at.end, ...(at.start < at.end ? { startLine: at.start } : {}), body: '',
      head: sides.head, anchor: anchorAt(sideLines(sides, at.side), at), open: true
    })
    setOpened((now) => ({ id, times: (now?.times ?? 0) + 1 }))
    setChosen(null)
    setAimed(false)
    return true
  }

  /** The lines a press began with, and how far the pointer went since. */
  const start = useRef<SelectedLineRange | null>(null)
  const dragged = useRef(0)
  // The diff listens at the document: it hears of a release before this does, and of a move after it.
  useEffect(() => {
    if (!pressed) return
    const release = () => setPressed(false)
    const move = ({ movementX, movementY }: PointerEvent) => { dragged.current += Math.hypot(movementX, movementY) }
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    window.addEventListener('pointermove', move, true)
    return () => {
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      window.removeEventListener('pointermove', move, true)
    }
  }, [pressed])

  // The options stay the same objects, since other ones draw the whole diff again.
  const act = useRef({ pick: (_picked: SelectedLineRange | null, _write?: boolean): void => undefined, enter: (_line: OnDiffLineEnterLeaveProps): void => undefined })
  const drawing = useMemo(() => diffDrawing({ themeType, split, wrap, background: GROUND }), [themeType, split, wrap])
  const options = useMemo(() => ({
    ...drawing,
    ...(commenting ? {
      unsafeCSS: drawing.unsafeCSS + LINE_BUTTON,
      enableGutterUtility: true,
      enableLineSelection: true,
      // The diff tells what is under the pointer by now, which can be another line when something came in above the file.
      onGutterUtilityClick: (picked: SelectedLineRange) => act.current.pick(dragged.current < DRAG_PX && start.current ? start.current : picked, true),
      onLineSelectionStart: (picked: SelectedLineRange | null) => {
        start.current = picked
        dragged.current = 0
        setPressed(true)
        act.current.pick(picked)
      },
      onLineSelectionChange: (picked: SelectedLineRange | null) => act.current.pick(picked),
      // It ends with the lines that are chosen already, or with none when the one that was is pressed again.
      onLineSelectionEnd: (picked: SelectedLineRange | null) => { if (!picked) act.current.pick(null) },
      onLineEnter: (line: OnDiffLineEnterLeaveProps) => act.current.enter(line),
      onLineLeave: () => { hovered.current = null }
    } : {}),
    onPostRender: (node: HTMLElement, diff: FileDiffInstance<{ of: Annotation }>) => {
      if (!(diff instanceof VirtualizedFileDiff)) return
      drawn.current = { node, diff }
      setReady(true)
      if (commenting) keepButton(node, pointer.current)
    }
  }), [drawing, commenting])

  const root = () => scroller?.getRoot() as HTMLElement | undefined
  useEffect(() => {
    const view = root()
    if (!view) return
    const over = (event: PointerEvent) => {
      pointer.current = event.pointerType === 'mouse' ? event : null
      setAimed(event.composedPath().some((node) => node instanceof Element && node.hasAttribute('data-utility-button')))
    }
    const left = () => {
      pointer.current = null
      setAimed(false)
    }
    view.addEventListener('pointermove', over)
    view.addEventListener('pointerleave', left)
    return () => {
      view.removeEventListener('pointermove', over)
      view.removeEventListener('pointerleave', left)
    }
  }, [scroller])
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
  const [going, setGoing] = useState(false)
  useEffect(() => {
    if (!ready || !metadata) return
    const to = goTo ?? (started.current ? null : position)
    started.current = true
    if (!to) return
    if (goTo) {
      const gap = gapAround(metadata, goTo)
      if (gap) drawn.current?.diff.expandHunk(gap.index, 'both', gap.lines)
      setMarked(goTo)
      setGoing(true)
      onWent()
    }
    // The file's height, and the lines that were hidden, are laid out in the next frame, and a comment above it is
    // measured in the one after; a scroll before that is taken back.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      scrollTo(to, goTo || !position ? ABOVE : position.offset)
      setSettled(true)
      setGoing(false)
    }))
  }, [ready, metadata, goTo])

  // A comment is found once its line is laid out, or the list after the file is there.
  const jump = useContext(JumpContext)
  const box = useMemo(() => ({ get current() { return root() ?? null } }), [scroller])
  useGoToRemark(box, sides && (ready || !metadata) && !goTo && !going ? jump : null)

  useEffect(() => {
    const hunk = focusedHunk === null ? undefined : hunks[focusedHunk]
    if (!hunk) return
    setMarked(null)
    setChosen(null)
    setOpened(null)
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
  const style = useMemo<CSSProperties>(() => ({ ...diffSurfaceStyle(themeType, GROUND), visibility: settled ? undefined : 'hidden' }), [themeType, settled])
  const form = opened === null ? undefined : pending.find((line) => line.id === opened.id && line.open && !line.lostIn && line.head === sides?.head)
  const focused = focusedHunk === null ? undefined : hunks[focusedHunk]
  const lit: LineRange | null = range ?? (form ? { side: sideOf(form), start: form.startLine ?? form.line, end: form.line }
    : focused
      ? focused.additions > 0
        ? { side: 'additions', start: focused.newStart, end: focused.newEnd }
        : { side: 'deletions', start: focused.oldStart, end: focused.oldEnd }
      : marked ? { side: marked.side, start: marked.line, end: marked.line } : null)
  // The button stands at lines that are lit, so ones that were only gone to give way to a line that is pointed at.
  const [passed, setPassed] = useState(false)
  const selected = passed && !range ? null : lit
  useEffect(() => setPassed(false), [lit?.side, lit?.start, lit?.end])
  const offer = () => {
    const place = selected ? { side: selected.side, line: selected.end } : hovered.current
    // Lines whose form is open have what the button would open.
    if (place && metadata && sides) drawn.current?.node.toggleAttribute('data-no-comment', (form !== undefined && selected !== null && !range) || !canComment(sides, metadata, place))
  }
  useEffect(offer)

  act.current = {
    pick: (picked, now = false) => {
      if (!picked || !metadata || !sides) return setChosen(null)
      const side = picked.side ?? 'additions'
      const next = { from: { side, line: picked.start }, to: { side: picked.endSide ?? side, line: picked.end } }
      const at = now ? commentRange(sides, metadata, next.from, next.to) : null
      if (at) write(at)
      else setChosen(next)
    },
    enter: ({ annotationSide, lineNumber, event }) => {
      hovered.current = { side: annotationSide, line: lineNumber }
      // The page scrolling under a pointer that rests is not pointing.
      const moved = event.movementX !== 0 || event.movementY !== 0
      if (moved && selected && !range && !(annotationSide === selected.side && lineNumber >= selected.start && lineNumber <= selected.end)) setPassed(true)
      offer()
    }
  }

  useImperativeHandle(keys, () => ({
    comment: () => {
      const target = commentTarget({ selection: range, hovered: hovered.current, hunk: selected && !form ? focused ?? null : null, hunks })
      const at = target && metadata && sides && commentRange(sides, metadata, { side: target.side, line: target.start }, { side: target.side, line: target.end })
      return at ? write(at) : false
    },
    step: (by, more) => {
      const from = chosen?.to ?? (selected && { side: selected.side, line: by > 0 && !more ? selected.start : selected.end })
      if (!commenting || !metadata || !from) return false
      // The first press takes the change's own line, the next ones go on from there.
      const to = chosen ? lineBeside(metadata, from, by) : from
      if (!to) return true
      setChosen(more ? { from: chosen?.from ?? from, to } : { from: to, to })
      const view = root()
      const line = drawn.current?.diff.getLinePosition(to.line, to.side)
      if (view && line) {
        const top = scroller!.getOffsetInScrollContainer(drawn.current!.node) + line.top
        if (top < view.scrollTop + line.height) view.scrollTop = top - ABOVE
        else if (top + 2 * line.height > view.scrollTop + view.clientHeight) view.scrollTop = top + ABOVE - view.clientHeight
      }
      return true
    },
    clear: () => {
      if (!chosen) return false
      setChosen(null)
      return true
    }
  }))

  const instead = sides?.images
    ? <PictureSides sides={sides} images={sides.images} onRetry={content.retry} />
    : diffInstead({ ...content, retry: () => { onRetry(); content.retry() } }, comparison, ignoreWhitespace)
  const remark = (annotation: Annotation, inDiff: 'line' | 'file') => (
    <div className="pr-file-remark">
      {annotation.kind === 'thread' ? <ThreadView thread={annotation.thread} now={now} inDiff={inDiff} />
        : annotation.kind === 'taken' ? <TakenLine id={annotation.id} />
          : <LineComment id={annotation.id} inDiff={inDiff} fresh={annotation.id === opened?.id ? opened.times : 0} onMoved={forgetOpened} />}
    </div>
  )
  return (
    <>
      {sides && content.error && (
        <div className="changes-card-note pr-file-stale" role="alert">
          <span title={content.error}>Couldn't load the newest changes</span>
          <button type="button" className="changes-link" onClick={content.retry}>Retry</button>
        </div>
      )}
      {instead || !metadata || !canDraw ? instead : (
        <FileDiff
          key={themeType}
          fileDiff={metadata}
          options={options}
          style={style}
          lineAnnotations={inPlace}
          renderAnnotation={({ metadata }) => remark(metadata.of, 'line')}
          selectedLines={selected}
        />
      )}
      {sides && elsewhere.length > 0 && (
        <section className="pr-file-rest" aria-label="Comments on lines that are not shown">
          <h3 className="pr-file-rest-title">Other comments</h3>
          {elsewhere.map((annotation) => <Fragment key={annotationKey(annotation)}>{remark(annotation, 'file')}</Fragment>)}
        </section>
      )}
    </>
  )
}
