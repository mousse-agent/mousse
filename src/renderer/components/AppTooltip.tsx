import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/** Include native SVG tooltips and titles temporarily moved to data-app-tooltip by AppTooltip. */
export function hasTooltipTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('[title]:not([title=""]), [data-app-tooltip], svg:has(> title), svg :has(> title)')
}

/**
 * The box a tooltip is placed against. `left` side tooltips sit to the left
 * of the box, vertically centred on it; the default sits centred above.
 */
type Anchor = {
  top: number
  left: number
  width: number
  height: number
  side?: 'left'
}

const GAP = 8
const EDGE = 8

/**
 * Opt-in: a container marked `data-tooltip-placement="outside-left"` shows
 * the tooltips of elements inside it just outside its left edge, vertically
 * centred on the hovered element. The model picker's provider rail uses this
 * so the tooltip sits beside the picker instead of over it.
 */
function anchorFor(element: HTMLElement): Anchor {
  const rect = element.getBoundingClientRect()
  const container = element.closest<HTMLElement>('[data-tooltip-placement="outside-left"]')
  if (!container) return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
  const outer = container.getBoundingClientRect()
  return { top: rect.top, left: outer.left, width: outer.width, height: rect.height, side: 'left' }
}

/**
 * Places a tooltip of size `box` inside the viewport. By default it is
 * centred above the anchor. A `left` anchor puts it left of the anchor,
 * vertically centred, and flips it right only when the left has no room.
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

  let top = anchor.top - box.height - GAP
  if (top < EDGE) top = anchor.top + anchor.height + GAP
  return {
    top: clampTop(top),
    left: clampLeft(anchor.left + anchor.width / 2 - box.width / 2)
  }
}

const SHOW_DELAY_MS = 380

/**
 * Replaces the native title tooltip. The title is lifted off the element
 * while the pointer is over it, and off every titled element around it, so
 * Windows never draws its own bubble. A titled element inside another one
 * (a badge in a list row) shows its own title, and the outer one's again
 * once the pointer moves back onto it.
 * A click or a key press closes it until the pointer leaves, as the native
 * one does, so a button that changes under it (Send, Stop, Send) does not
 * bring it back.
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

  useEffect(() => {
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

    const arm = (element: HTMLElement) => {
      clearTimer()
      hostRef.current = null
      quietRef.current = false
      clearTip()
      const chain = titledChain(element)
      for (const lifted of liftedRef.current) if (!chain.includes(lifted)) restore(lifted)
      for (const titled of chain) liftTitle(titled)
      liftedRef.current = chain
      pendingRef.current = element
      timerRef.current = setTimeout(() => {
        if (pendingRef.current === element) show(element)
      }, SHOW_DELAY_MS)
    }

    const onOver = (event: PointerEvent) => {
      const current = hostRef.current ?? pendingRef.current
      const element = titledElement(event.target)
      if (element && element === current) return
      // The pointer is on another titled element (one inside the current one, or the one around it again), or
      // somewhere else, even when the way out of the element went unseen.
      if (element) arm(element)
      else if (current) hide()
    }

    const onOut = (event: PointerEvent) => {
      if (!liftedRef.current.length) return
      const next = event.relatedTarget
      // Still inside: the pointerover that follows picks the element.
      if (next instanceof Node && liftedRef.current.some((element) => element.contains(next))) return
      hide()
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

    const onScroll = () => {
      const current = hostRef.current ?? pendingRef.current
      hide()
      if (current?.matches(':hover')) arm(current)
    }

    document.addEventListener('pointerover', onOver)
    document.addEventListener('pointerout', onOut)
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', dismiss, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', hide)
    return () => {
      hide()
      observer.disconnect()
      document.removeEventListener('pointerover', onOver)
      document.removeEventListener('pointerout', onOut)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', dismiss, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', hide)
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
