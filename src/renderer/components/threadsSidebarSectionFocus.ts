import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/**
 * The Threads list and its Working section share the sidebar's height. At rest the Working section is a peek: its
 * heading and two whole rows, the next row's top faded out under them (one row when the list needs the room), however
 * much free space there is. It grows to show every thread only while the pointer rests on one of its threads or the
 * keyboard is on one; the open thread never grows it, and when the open thread is in Working the peek scrolls to it.
 * While the list is in use (the pointer on it, or with the pointer away the open thread in it), Working dims.
 *
 * Only a thread row counts, never empty space or the Working heading, and nothing switches in a band of `KEEP_OUT_PX`
 * above that heading, where a list row sits as the heading slides. The pointer must stay `HOVER_DWELL_MS` on a
 * section's rows, counted from when it reaches them (moving along them does not restart the wait), and Working does not
 * grow while the pointer is still travelling fast (on its way elsewhere) until `HOVER_MAX_MS`, nothing
 * switches while a resize still slides (`SETTLE_MS`) or while a button is held, so a boundary moving under a still
 * pointer cannot flip the sections back and forth and a press never lands on a row that moved. A row reached with the
 * keyboard (focus-visible) brings its section forward at once.
 *
 * A row's menu is drawn over the window, outside the sidebar: while it is open nothing switches, so the sections do not
 * move as the pointer or the focus goes to it. Closed, where the pointer and the focus are then decides.
 */

export type SidebarSection = 'working' | 'list'

export const HOVER_DWELL_MS = 70
/** Moving more than `TRAVEL_PX` within `TRAVEL_MS` is passing through, not pointing. */
export const TRAVEL_PX = 25
export const TRAVEL_MS = 50
/** The longest a fast pointer that stays on Working's rows holds it back. */
export const HOVER_MAX_MS = 300
/** How soon a fast pointer is looked at again. */
const RECHECK_MS = 30
/** Longer than the slide in threads-sidebar.css. */
export const SETTLE_MS = 220
export const KEEP_OUT_PX = 28

/** Whole rows the Working section shows at rest when the list leaves it the room. */
export const REST_ROWS = 2
/** How much of the next row shows under the peek's faded foot, so the fade has a row to fade. */
export const REST_SLIVER_PX = 20
/** The least the list keeps while Working is grown (threads-sidebar.css, `min-height` of the list). */
export const LIST_PEEK_PX = 72

const ROW = '.threads-sidebar-thread[data-thread-id]'
const ROW_BOX = '.threads-sidebar-thread-container'
const HEADING = '.threads-sidebar-working .threads-sidebar-heading'

/** The section of the thread row at `target`; null off a row or within the band above the Working heading. */
export function sectionAt(target: Element | null, y: number, heading: Element | null): SidebarSection | null {
  const row = target?.closest(ROW)
  if (!row) return null
  if (heading) {
    const box = heading.getBoundingClientRect()
    if (y >= box.top - KEEP_OUT_PX && y <= box.bottom) return null
  }
  if (row.closest('.threads-sidebar-working')) return 'working'
  if (row.closest('.threads-sidebar-scroll')) return 'list'
  return null
}

export interface WorkingRestInput {
  /** The heading and padding around the rows. */
  chrome: number
  /** Each row's bottom edge, from the top of the rows. */
  rowBottoms: readonly number[]
  /** The whole section: chrome and every row. */
  full: number
  /** The height the list and Working share, from the list's top to Working's foot. */
  shared: number
  /** The height of the list's own rows. */
  listNeed: number
}

/**
 * How tall the Working section is at rest: its heading and `REST_ROWS` whole rows with `REST_SLIVER_PX` of the next
 * under the fade, or one row when the list's rows need the room. Never more than the whole section, so one that shows
 * every thread is not cut.
 */
export function workingRestHeight({ chrome, rowBottoms, full, shared, listNeed }: WorkingRestInput): number {
  const upTo = (rows: number) => (rowBottoms.length <= rows ? full : Math.min(full, chrome + rowBottoms[rows - 1]! + REST_SLIVER_PX))
  const two = upTo(REST_ROWS)
  return listNeed > shared - two ? upTo(1) : two
}

export interface WorkingRoom {
  /** It hides threads at rest: only then does it grow, and its foot fades. */
  crowded: boolean
  /** Its height at rest (`workingRestHeight`). */
  rest: number | null
  /** Its whole height (heading, padding and every row): grown, it slides to exactly there. */
  full: number | null
  /** The most it takes grown, leaving the list its one-row peek; its slide aims there, so it eases out instead of
   * hitting the list mid-slide. */
  reach: number | null
}

const NO_ROOM: WorkingRoom = { crowded: false, rest: null, full: null, reach: null }

/**
 * Measures the open Working section in `aside`, from its rows and the list beside it. The values do not change as the
 * two trade height (the rows, the span from the list's top to Working's foot and the list's rows hold still), so
 * growing it never ends its own reason to grow. Nothing while Working is closed.
 */
export function useWorkingRoom(asideRef: RefObject<HTMLElement | null>, open: boolean): WorkingRoom {
  const [room, setRoom] = useState<WorkingRoom>(NO_ROOM)
  // Before the frame is drawn, so the section never shows a first frame at another height.
  useLayoutEffect(() => {
    const aside = asideRef.current
    const section = aside?.querySelector<HTMLElement>('.threads-sidebar-working')
    const scroll = section?.querySelector<HTMLElement>('.threads-sidebar-working-scroll')
    const list = aside?.querySelector<HTMLElement>('.threads-sidebar-scroll')
    const keep = (next: WorkingRoom) =>
      setRoom((last) => (last.crowded === next.crowded && last.rest === next.rest && last.full === next.full && last.reach === next.reach ? last : next))
    if (!open || !aside || !section || !scroll) { keep(NO_ROOM); return }
    const measure = () => {
      const box = section.getBoundingClientRect()
      const scrollTop = scroll.getBoundingClientRect().top
      // The heading above the rows, from the boxes: the rounded offsetHeight and clientHeight differ by 1px from frame
      // to frame while the section slides, and a `full` that flips with them restarts the slide every frame.
      const chrome = scrollTop - box.top
      const full = Math.ceil(chrome + scroll.scrollHeight)
      const top = scrollTop - scroll.scrollTop
      const rowBottoms = Array.from(scroll.querySelectorAll<HTMLElement>(ROW_BOX), (row) => row.getBoundingClientRect().bottom - top)
      const shared = list ? box.bottom - list.getBoundingClientRect().top : Number.POSITIVE_INFINITY
      // A list stretched past its rows (while Working is grown) reports its box, which is still no more than it can
      // spare, so the answer is the same as at rest.
      const listNeed = list ? list.scrollHeight : 0
      const rest = Math.ceil(workingRestHeight({ chrome, rowBottoms, full, shared, listNeed }))
      keep({ crowded: full > rest + 1, rest, full, reach: list ? Math.floor(shared - LIST_PEEK_PX) : null })
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(aside)
    for (const child of Array.from(scroll.children)) observer?.observe(child)
    for (const child of Array.from(list?.children ?? [])) observer?.observe(child)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [asideRef, open])
  return room
}

/**
 * Keeps the open thread's row in view inside the resting Working peek, above its faded foot, instead of growing the
 * section for it. `openId` is null while there is nothing to keep in view (the thread is elsewhere, or Working is grown).
 * `rest` re-places it when the peek changes height.
 */
export function useOpenRowInPeek(asideRef: RefObject<HTMLElement | null>, openId: string | null, rest: number | null): void {
  useEffect(() => {
    const scroll = asideRef.current?.querySelector<HTMLElement>('.threads-sidebar-working-scroll')
    const section = scroll?.closest<HTMLElement>('.threads-sidebar-working')
    if (!openId || !scroll || !section) return
    const place = () => {
      const button = Array.from(scroll.querySelectorAll<HTMLElement>(ROW)).find((row) => row.dataset.threadId === openId)
      const row = button?.closest<HTMLElement>(ROW_BOX) ?? button
      if (!row) return
      const box = row.getBoundingClientRect()
      const top = box.top - scroll.getBoundingClientRect().top + scroll.scrollTop
      const bottom = top + box.height
      const view = scroll.clientHeight - REST_SLIVER_PX
      if (top < scroll.scrollTop) scroll.scrollTop = top
      else if (bottom > scroll.scrollTop + view) scroll.scrollTop = bottom - view
    }
    place()
    // While the section still slides down to its rest, its scroller is taller and clamps the scroll: place the row
    // again once it lands.
    const onEnd = (event: TransitionEvent) => {
      if (event.target === section && event.propertyName === 'max-height') place()
    }
    section.addEventListener('transitionend', onEnd)
    return () => section.removeEventListener('transitionend', onEnd)
  }, [asideRef, openId, rest])
}

/**
 * The section to bring forward in `aside`, or null while there is nothing to choose between (`enabled` false: no
 * crowded Working section beside the list). Only the pointer or the keyboard grows Working; with the pointer away, an
 * open thread in the list keeps the list forward (`opened`), and one in Working leaves it at rest. `held`: a row's menu
 * is open, and the section stays as it is.
 */
export function useSectionFocus(asideRef: RefObject<HTMLElement | null>, enabled: boolean, opened: SidebarSection | null, held = false): SidebarSection | null {
  // The section the pointer or the keyboard chose; undefined while neither is in the sidebar.
  const [pointed, setPointed] = useState<SidebarSection | undefined>(undefined)
  const focus = enabled ? (pointed ?? (opened === 'list' ? 'list' : null)) : null
  const current = useRef(focus)
  const settleUntil = useRef(0)
  useEffect(() => {
    if (current.current !== focus) settleUntil.current = performance.now() + SETTLE_MS
    current.current = focus
  }, [focus])

  const holding = useRef(false)
  const letGo = useRef<(() => void) | null>(null)
  // Before the menu takes the focus, which it does in an effect.
  useLayoutEffect(() => {
    if (!held) return
    holding.current = true
    return () => {
      holding.current = false
      // Once the menu is gone and what it did has moved the focus (Rename).
      window.setTimeout(() => { if (!holding.current) letGo.current?.() })
    }
  }, [held])

  // Disabled (Working closed, empty or showing every thread), what the pointer chose is forgotten: enabled again, it
  // starts from rest until the pointer chooses again.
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
    let reached: SidebarSection | null = null
    let reachedAt = 0
    // Where the pointer has been: the last place before `TRAVEL_MS` ago, and every one since.
    const trail: { at: number; x: number; y: number }[] = []
    const travelled = () => {
      const since = performance.now() - TRAVEL_MS
      while (trail.length > 1 && trail[1]!.at <= since) trail.shift()
      return trail[0] ? Math.hypot(x - trail[0].x, y - trail[0].y) : 0
    }
    const under = (): Element | null => (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null) ?? lastTarget
    const schedule = (dwell = HOVER_DWELL_MS) => {
      window.clearTimeout(timer)
      const wait = Math.max(dwell, settleUntil.current - performance.now() + 40)
      timer = window.setTimeout(() => {
        timer = 0
        if (holding.current) return
        if (pressed || performance.now() < settleUntil.current) { schedule(); return }
        const section = sectionAt(under(), y, aside.querySelector(HEADING))
        if (!section || section === current.current) return
        if (section === 'working' && travelled() > TRAVEL_PX && performance.now() - reachedAt < HOVER_MAX_MS) { schedule(RECHECK_MS); return }
        setPointed(section)
      }, wait)
    }
    const onMove = (event: PointerEvent) => {
      inside = true
      x = event.clientX
      y = event.clientY
      lastTarget = event.target instanceof Element ? event.target : null
      trail.push({ at: performance.now(), x, y })
      travelled()
      // Off the section it had reached, coming back to its rows is reaching them anew.
      if (reached && !lastTarget?.closest(reached === 'working' ? '.threads-sidebar-working' : '.threads-sidebar-scroll')) reached = null
      // The wait restarts only on reaching the other section's rows, never for moving on along the same ones.
      const section = sectionAt(lastTarget, y, aside.querySelector(HEADING))
      const crossed = section !== null && section !== reached
      if (crossed) { reached = section; reachedAt = performance.now() }
      if (crossed || !timer) schedule()
    }
    const onLeave = () => {
      inside = false
      reached = null
      trail.length = 0
      window.clearTimeout(timer)
      timer = 0
      if (!holding.current) rest()
    }
    // The keyboard's choice outlasts the pointer while a row of the sidebar keeps the focus.
    const rest = () => {
      if (!aside.contains(document.activeElement) || !document.activeElement?.matches(':focus-visible')) setPointed(undefined)
    }
    // The menu may lie over the sidebar, so the pointer is followed on it too.
    const onMoveOutside = (event: PointerEvent) => {
      if (!holding.current) return
      x = event.clientX
      y = event.clientY
    }
    letGo.current = () => {
      const target = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null
      if (target) { inside = aside.contains(target); lastTarget = target }
      if (inside) schedule()
      else rest()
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
      timer = 0
      setPointed(section)
    }
    // The keyboard leaving the sidebar puts Working back to rest, unless the pointer is still in it.
    const onBlur = (event: FocusEvent) => {
      if (inside || holding.current || (event.relatedTarget instanceof Node && aside.contains(event.relatedTarget))) return
      setPointed(undefined)
    }
    aside.addEventListener('pointermove', onMove)
    aside.addEventListener('pointerleave', onLeave)
    aside.addEventListener('pointerdown', onDown)
    aside.addEventListener('focusin', onFocus)
    aside.addEventListener('focusout', onBlur)
    window.addEventListener('pointermove', onMoveOutside)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.clearTimeout(timer)
      letGo.current = null
      window.removeEventListener('pointermove', onMoveOutside)
      aside.removeEventListener('pointermove', onMove)
      aside.removeEventListener('pointerleave', onLeave)
      aside.removeEventListener('pointerdown', onDown)
      aside.removeEventListener('focusin', onFocus)
      aside.removeEventListener('focusout', onBlur)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [asideRef, enabled])

  return focus
}
