import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/**
 * Whether the pointer is on something that shows its own tooltip or pop-up, so a hover card around it stays closed.
 * Includes native SVG tooltips, titles temporarily moved to data-app-tooltip by AppTooltip, and elements marked
 * `data-hover-card-owner` that open a pop-up of their own.
 */
export function hasTooltipTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('[title]:not([title=""]), [data-app-tooltip], [data-hover-card-owner], svg:has(> title), svg :has(> title)')
}

/**
 * The box a tooltip is placed against. `left` side tooltips sit to the left
 * of the box, vertically centred on it; `beside` ones sit to its right, or its
 * left when the right has no room; the default sits centred above.
 */
type Anchor = {
  top: number
  left: number
  width: number
  height: number
  side?: 'left' | 'beside'
}

const GAP = 8
const EDGE = 8

/**
 * Opt-in: a container marked `data-tooltip-placement` shows the tooltips of
 * elements inside it just outside its edge, vertically centred on the hovered
 * element, so they never cover the container. `outside-left` prefers the left
 * edge (the model picker's provider rail, sidebar rows); `outside` prefers the
 * right edge (small popovers such as a bot's checklist).
 */
function anchorFor(element: HTMLElement): Anchor {
  const rect = element.getBoundingClientRect()
  const container = element.closest<HTMLElement>('[data-tooltip-placement="outside-left"], [data-tooltip-placement="outside"]')
  if (!container) return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
  const outer = container.getBoundingClientRect()
  const side = container.dataset.tooltipPlacement === 'outside' ? 'beside' : 'left'
  return { top: rect.top, left: outer.left, width: outer.width, height: rect.height, side }
}

/**
 * Places a tooltip of size `box` inside the viewport. By default it is
 * centred above the anchor. A `left` anchor puts it left of the anchor,
 * vertically centred, and flips it right only when the left has no room.
 * A `beside` anchor puts it right of the anchor and flips it left when the
 * right has no room; with no room on either side it takes the roomier one.
 */
export function placeTooltip(
  anchor: Anchor,
  box: { width: number; height: number },
  viewport: { width: number; height: number }
): { top: number; left: number } {
  const clampTop = (top: number) =>
    Math.min(Math.max(EDGE, top), Math.max(EDGE, viewport.height - box.height - EDGE))
  const clampLeft = (left: number) =>
    Math.min(Math.max(EDGE, left), Math.max(EDGE, viewport.width - box.width - EDGE))

  if (anchor.side === 'left') {
    const left = anchor.left - GAP - box.width
    const right = anchor.left + anchor.width + GAP
    const fitsLeft = left >= EDGE
    const fitsRight = right + box.width <= viewport.width - EDGE
    return {
      top: clampTop(anchor.top + anchor.height / 2 - box.height / 2),
      left: clampLeft(!fitsLeft && fitsRight ? right : left)
    }
  }

  if (anchor.side === 'beside') {
    const right = anchor.left + anchor.width + GAP
    const left = anchor.left - GAP - box.width
    const roomRight = viewport.width - EDGE - right
    const roomLeft = anchor.left - GAP - EDGE
    const useRight = roomRight >= box.width || (roomLeft < box.width && roomRight >= roomLeft)
    return {
      top: clampTop(anchor.top + anchor.height / 2 - box.height / 2),
      left: clampLeft(useRight ? right : left)
    }
  }

  let top = anchor.top - box.height - GAP
  if (top < EDGE) top = anchor.top + anchor.height + GAP
  return {
    top: clampTop(top),
    left: clampLeft(anchor.left + anchor.width / 2 - box.width / 2)
  }
}

const SHOW_DELAY_MS = 380
const LEAVE_DELAY_MS = 450
const ON_FOCUS = '[data-tooltip-on-focus]:focus-visible'

/**
 * Replaces the native title tooltip. The title is lifted off the element
 * while the pointer is over it, and off every titled element around it, so
 * Windows never draws its own bubble. A titled element inside another one
 * (a badge in a list row) shows its own title, and the outer one's again
 * once the pointer moves back onto it.
 * Once shown, it stays open long enough to move onto it and select its text.
 * An outside click, Escape, or a key press over the trigger closes it until
 * the pointer leaves, even if the trigger's title changes in the meantime.
 * An element marked `data-tooltip-on-focus` shows it to the keyboard too.
 */
export function AppTooltip() {
  const tipRef = useRef<HTMLDivElement>(null)
  const pendingRef = useRef<HTMLElement | null>(null)
  const hostRef = useRef<HTMLElement | null>(null)
  /** The element the tooltip is for and every titled element around it, whose titles are lifted. */
  const liftedRef = useRef<HTMLElement[]>([])
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Closed by a click or a key; the title stays lifted until the pointer leaves. */
  const quietRef = useRef(false)
  const [text, setText] = useState<string | null>(null)
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null)
  // Opt-in: an element marked `data-tooltip-one-line` keeps its tooltip on one wider line.
  const [oneLine, setOneLine] = useState(false)

  useLayoutEffect(() => {
    const tip = tipRef.current
    if (!tip || !anchor || !text) return
    const box = tip.getBoundingClientRect()
    setPlace(placeTooltip(anchor, box, { width: window.innerWidth, height: window.innerHeight }))
  }, [anchor, text])

  // The next one begins at its first line, however far the one before was read.
  useLayoutEffect(() => {
    if (tipRef.current) tipRef.current.scrollTop = 0
  }, [anchor])

  useEffect(() => {
    let overTip = false
    let selectingPointer: number | null = null

    const clearTimer = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const restore = (element: HTMLElement | null) => {
      if (!element) return
      const stored = element.dataset.appTooltip
      if (stored !== undefined && !element.getAttribute('title')) {
        element.setAttribute('title', stored)
      }
      delete element.dataset.appTooltip
    }

    const clearTip = () => {
      overTip = false
      selectingPointer = null
      setText(null)
      setAnchor(null)
      setPlace(null)
    }

    const hide = () => {
      clearTimer()
      for (const element of liftedRef.current) restore(element)
      liftedRef.current = []
      pendingRef.current = null
      hostRef.current = null
      quietRef.current = false
      clearTip()
    }

    const readTitle = (element: HTMLElement) => {
      const live = element.getAttribute('title')
      if (live?.trim()) return live
      const stored = element.dataset.appTooltip
      return stored?.trim() ? stored : ''
    }

    const liftTitle = (element: HTMLElement) => {
      const live = element.getAttribute('title')
      if (live !== null) {
        element.dataset.appTooltip = live
        element.removeAttribute('title')
      }
    }

    const show = (element: HTMLElement) => {
      const value = readTitle(element)
      if (!value) return
      liftTitle(element)
      hostRef.current = element
      pendingRef.current = null
      setText(value)
      setOneLine(element.hasAttribute('data-tooltip-one-line'))
      setAnchor(anchorFor(element))
      setPlace(null)
    }

    const dismiss = () => {
      const current = hostRef.current ?? pendingRef.current
      if (!current) return
      clearTimer()
      hostRef.current = current
      pendingRef.current = null
      quietRef.current = true
      clearTip()
    }

    const titledElement = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return null
      const element = target.closest<HTMLElement>('[title], [data-app-tooltip]')
      if (!element || !readTitle(element)) return null
      return element
    }

    /** The element and the titled elements around it: the native bubble would show the nearest title left on any of them. */
    const titledChain = (element: HTMLElement) => {
      const chain: HTMLElement[] = []
      for (let at: HTMLElement | null = element; at; at = at.parentElement?.closest<HTMLElement>('[title], [data-app-tooltip]') ?? null) chain.push(at)
      return chain
    }

    const arm = (element: HTMLElement, alreadyWaited = false) => {
      clearTimer()
      hostRef.current = null
      quietRef.current = false
      clearTip()
      const chain = titledChain(element)
      for (const lifted of liftedRef.current) if (!chain.includes(lifted)) restore(lifted)
      for (const titled of chain) liftTitle(titled)
      liftedRef.current = chain
      if (alreadyWaited) {
        show(element)
        return
      }
      pendingRef.current = element
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (pendingRef.current === element) show(element)
      }, SHOW_DELAY_MS)
    }

    const onOver = (event: PointerEvent) => {
      overTip = event.target instanceof Node && !!tipRef.current?.contains(event.target)
      // The pointer might have been released outside the window.
      if (selectingPointer === event.pointerId && !(event.buttons & 1)) selectingPointer = null
      if (overTip || selectingPointer !== null) {
        clearTimer()
        return
      }
      const current = hostRef.current ?? pendingRef.current
      const element = titledElement(event.target)
      if (element && element === current) {
        if (hostRef.current) clearTimer()
        return
      }
      if (hostRef.current && !quietRef.current) {
        // Keep the current tooltip while the pointer crosses the gap, even over another titled control.
        clearTimer()
        timerRef.current = setTimeout(() => {
          const next = element?.isConnected ? titledElement(element) : null
          if (next) arm(next, true)
          else hide()
        }, element ? SHOW_DELAY_MS : LEAVE_DELAY_MS)
      } else if (element) arm(element)
      else if (current) hide()
    }

    const onOut = (event: PointerEvent) => {
      // Within the window the next pointerover decides whether to keep the tooltip.
      if (event.relatedTarget || !liftedRef.current.length) return
      overTip = false
      if (selectingPointer === null) hide()
    }

    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && tipRef.current?.contains(event.target)) {
        if (event.button === 0) {
          selectingPointer = event.pointerId
          clearTimer()
        }
      } else dismiss()
    }

    const onPointerUp = (event: PointerEvent) => {
      if (selectingPointer !== event.pointerId) return
      selectingPointer = null
      onOver(event)
    }

    const onPointerCancel = (event: PointerEvent) => {
      if (selectingPointer === event.pointerId) hide()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (!overTip || event.key === 'Escape') dismiss()
    }

    const onFocusIn = ({ target }: FocusEvent) => {
      if (target instanceof HTMLElement && target.matches(ON_FOCUS)) arm(target, true)
    }

    const onFocusOut = ({ target }: FocusEvent) => {
      if (target === hostRef.current && !hostRef.current?.matches(':hover')) hide()
    }

    const onBlur = () => {
      selectingPointer = null
      // A screenshot tool or the system context menu can temporarily take focus.
      if (!overTip) hide()
    }

    const observer = new MutationObserver(() => {
      const element = hostRef.current ?? pendingRef.current
      if (!element) return
      // A removed element never reports the pointer leaving it.
      if (!element.isConnected) {
        hide()
        return
      }
      for (const titled of liftedRef.current) liftTitle(titled)
      if (hostRef.current === element && !quietRef.current) {
        const value = element.dataset.appTooltip?.trim()
        if (value) setText(value)
      }
    })
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['title']
    })

    const onScroll = (event: Event) => {
      // A long one scrolls itself.
      if (event.target === tipRef.current) return
      const current = hostRef.current ?? pendingRef.current
      hide()
      if (current?.matches(':hover')) arm(current)
      // The keyboard went to something out of sight, which scrolled to it.
      else if (current?.matches(ON_FOCUS)) arm(current, true)
    }

    document.addEventListener('pointerover', onOver)
    document.addEventListener('pointerout', onOut)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointercancel', onPointerCancel, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', onBlur)
    return () => {
      hide()
      observer.disconnect()
      document.removeEventListener('pointerover', onOver)
      document.removeEventListener('pointerout', onOut)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointercancel', onPointerCancel, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  if (!text || !anchor) return null

  return (
    <div
      ref={tipRef}
      className={oneLine ? 'app-tooltip app-tooltip--one-line' : 'app-tooltip'}
      role="tooltip"
      style={{
        top: place?.top ?? -9999,
        left: place?.left ?? 0,
        visibility: place ? 'visible' : 'hidden'
      }}
    >
      {text}
    </div>
  )
}
