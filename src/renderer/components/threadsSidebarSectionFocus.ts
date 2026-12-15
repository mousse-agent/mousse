import { useEffect, useRef, useState, type RefObject } from 'react'

/**
 * The Threads list and its Working section share the sidebar's height, and the one in use takes most of it: the
 * section of the thread the pointer rests on, or, with the pointer away, the section of the open thread. The other
 * shrinks to a faded peek (threads-sidebar.css, `data-section-focus`), so the part not in use takes little room.
 *
 * Only a thread row counts, never empty space or the Working heading, and nothing switches near that heading (a band
 * of `KEEP_OUT_PX` above and below it), so the heading holds still while the pointer goes to it. The pointer must rest
 * `HOVER_REST_MS`, nothing switches while a resize still slides (`SETTLE_MS`) or while a button is held, so a boundary
 * moving under a still pointer cannot flip the sections back and forth and a press never lands on a row that moved.
 * A row reached with the keyboard (focus-visible) brings its section forward at once.
 */

export type SidebarSection = 'working' | 'list'

/** The open Working section's height at rest, as a share of the window (`max-height: 35vh`, threads-sidebar.css). */
export const WORKING_REST_SHARE = 0.35

export const HOVER_REST_MS = 140
export const SETTLE_MS = 320
export const KEEP_OUT_PX = 28

const ROW = '.threads-sidebar-thread[data-thread-id]'
const HEADING = '.threads-sidebar-working .threads-sidebar-heading'

/** The section of the thread row at `target`; null off a row or within the band around the Working heading. */
export function sectionAt(target: Element | null, y: number, heading: Element | null): SidebarSection | null {
  const row = target?.closest(ROW)
  if (!row) return null
  if (heading) {
    const box = heading.getBoundingClientRect()
    if (y >= box.top - KEEP_OUT_PX && y <= box.bottom + KEEP_OUT_PX) return null
  }
  if (row.closest('.threads-sidebar-working')) return 'working'
  if (row.closest('.threads-sidebar-scroll')) return 'list'
  return null
}

/**
 * The open Working section's full height in `aside` (heading, padding and every row), and whether it holds more
 * threads than it shows at rest. Only then is there anything to resize for: a Working section that already shows every
 * thread neither grows (nothing more to show) nor shrinks (it would cut a row in half to save a few pixels the list does
 * not need). Grown, it slides to exactly that full height (`--working-full`), so the slide ends where its rows end
 * instead of stopping short on the way to a cap above them. Null full height while Working is closed.
 */
export function useWorkingCrowded(asideRef: RefObject<HTMLElement | null>, open: boolean): { crowded: boolean; full: number | null } {
  const [room, setRoom] = useState<{ crowded: boolean; full: number | null }>({ crowded: false, full: null })
  useEffect(() => {
    const aside = asideRef.current
    const section = aside?.querySelector<HTMLElement>('.threads-sidebar-working')
    const scroll = section?.querySelector<HTMLElement>('.threads-sidebar-working-scroll')
    const keep = (crowded: boolean, full: number | null) =>
      setRoom((last) => (last.crowded === crowded && last.full === full ? last : { crowded, full }))
    if (!open || !section || !scroll) { keep(false, null); return }
    // What sits around the rows (heading, padding) plus the rows' full height, which does not change with the
    // section's cap, so growing it never ends its own reason to grow.
    const measure = () => {
      const full = Math.ceil(section.offsetHeight - scroll.clientHeight + scroll.scrollHeight)
      keep(full > window.innerHeight * WORKING_REST_SHARE, full)
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    for (const child of Array.from(scroll.children)) observer?.observe(child)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [asideRef, open])
  return room
}

/** The least a shrunk Working section keeps: its heading and about one row (threads-sidebar.css, `--working-peek`). */
export const WORKING_PEEK_PX = 116
/** The least the list keeps while Working is grown (threads-sidebar.css, `min-height` of the list). */
export const LIST_PEEK_PX = 72

/**
 * How far the two sections may slide in `aside`, from the span from the list's top to Working's foot, which does not
 * change as they trade height (nor do the list's rows), so the values hold still while they slide:
 * - `peek`: how tall Working stays while the list is in use, only as short as the list needs. A list that shows all
 *   its threads leaves it at its resting height, and one that needs part of it takes only that part, so the shrink
 *   never opens an empty gap between the list's last thread and Working.
 * - `reach`: the most Working can take while grown, leaving the list its one-row peek. Its slide aims there, not past
 *   it, so it runs its whole length and eases out instead of hitting the list mid-slide.
 * Null while there is nothing to measure (`enabled` false).
 */
export function useWorkingPeek(asideRef: RefObject<HTMLElement | null>, enabled: boolean): { peek: number | null; reach: number | null } {
  const [room, setRoom] = useState<{ peek: number | null; reach: number | null }>({ peek: null, reach: null })
  useEffect(() => {
    const aside = asideRef.current
    const section = aside?.querySelector<HTMLElement>('.threads-sidebar-working')
    const list = aside?.querySelector<HTMLElement>('.threads-sidebar-scroll')
    const keep = (peek: number | null, reach: number | null) =>
      setRoom((last) => (last.peek === peek && last.reach === reach ? last : { peek, reach }))
    if (!enabled || !aside || !section || !list) { keep(null, null); return }
    const measure = () => {
      const shared = section.getBoundingClientRect().bottom - list.getBoundingClientRect().top
      const rest = window.innerHeight * WORKING_REST_SHARE
      keep(Math.round(Math.min(rest, Math.max(WORKING_PEEK_PX, shared - list.scrollHeight))), Math.floor(shared - LIST_PEEK_PX))
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(aside)
    for (const child of Array.from(list.children)) observer?.observe(child)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [asideRef, enabled])
  return room
}

/**
 * The section to bring forward in `aside`, or null while there is nothing to choose between (`enabled` false: no open
 * Working section beside the list). `opened` is the section of the open thread, kept while the pointer is away.
 */
export function useSectionFocus(asideRef: RefObject<HTMLElement | null>, enabled: boolean, opened: SidebarSection | null): SidebarSection | null {
  // The section the pointer chose; undefined while it is outside the sidebar.
  const [pointed, setPointed] = useState<SidebarSection | undefined>(undefined)
  const focus = enabled ? (pointed ?? opened) : null
  const current = useRef(focus)
  const settleUntil = useRef(0)
  useEffect(() => {
    if (current.current !== focus) settleUntil.current = performance.now() + SETTLE_MS
    current.current = focus
  }, [focus])

  // Disabled (Working closed or empty), what the pointer chose is forgotten: enabled again, the open thread's section
  // leads until the pointer chooses again.
  useEffect(() => {
    if (!enabled) setPointed(undefined)
  }, [enabled])

  useEffect(() => {
    const aside = asideRef.current
    if (!aside || !enabled) return
    let timer = 0
    let pressed = false
    let inside = false
    let x = 0
    let y = 0
    let lastTarget: Element | null = null
    const under = (): Element | null => (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null) ?? lastTarget
    const schedule = () => {
      window.clearTimeout(timer)
      const wait = Math.max(HOVER_REST_MS, settleUntil.current - performance.now() + 40)
      timer = window.setTimeout(() => {
        if (pressed || performance.now() < settleUntil.current) { schedule(); return }
        const section = sectionAt(under(), y, aside.querySelector(HEADING))
        if (section && section !== current.current) setPointed(section)
      }, wait)
    }
    const onMove = (event: PointerEvent) => {
      inside = true
      x = event.clientX
      y = event.clientY
      lastTarget = event.target instanceof Element ? event.target : null
      schedule()
    }
    const onLeave = () => {
      inside = false
      window.clearTimeout(timer)
      setPointed(undefined)
    }
    const onDown = () => { pressed = true }
    const onUp = () => {
      if (!pressed) return
      pressed = false
      // Released outside the sidebar: its last place inside must not choose a section after it left.
      if (inside) schedule()
    }
    const onFocus = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target?.matches(':focus-visible')) return
      const section = sectionAt(target, Number.NaN, null)
      if (!section) return
      // The keyboard's choice stands: a hover still waiting from before must not undo it.
      window.clearTimeout(timer)
      setPointed(section)
    }
    aside.addEventListener('pointermove', onMove)
    aside.addEventListener('pointerleave', onLeave)
    aside.addEventListener('pointerdown', onDown)
    aside.addEventListener('focusin', onFocus)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.clearTimeout(timer)
      aside.removeEventListener('pointermove', onMove)
      aside.removeEventListener('pointerleave', onLeave)
      aside.removeEventListener('pointerdown', onDown)
      aside.removeEventListener('focusin', onFocus)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [asideRef, enabled])

  return focus
}
