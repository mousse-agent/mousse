import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from '../../lib/icons'
import './picture-carousel.css'

/**
 * Several pictures side by side: snap scrolling, arrows on hover, Left and Right once focused. A bot's reply and a sent
 * message show theirs in it, and a message's files their cards (`noun`).
 */
export function PictureCarousel({ count, label, noun = 'picture', showCount = false, fades = false, menuOpen = false, children }: {
  count: number
  label: string
  /** What each one is, for its arrows. */
  noun?: string
  /** "2/4" under the strip while they don't all fit. */
  showCount?: boolean
  /** An edge with more pictures past it fades out; otherwise the picture there is cut. */
  fades?: boolean
  /** A picture's menu is open, and the arrows step aside for it. */
  menuOpen?: boolean
  children: ReactNode
}) {
  const track = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [overflows, setOverflows] = useState(false)
  // Which edges have more pictures past them.
  const [more, setMore] = useState({ before: false, after: false })
  const edges = useCallback(() => {
    const element = track.current
    if (!element) return
    const before = element.scrollLeft > 2
    const after = element.scrollLeft + element.clientWidth < element.scrollWidth - 2
    setMore((was) => (was.before === before && was.after === after ? was : { before, after }))
  }, [])
  const measure = useCallback(() => {
    const element = track.current
    if (element) setOverflows(element.scrollWidth > element.clientWidth + 1)
    edges()
  }, [edges])
  useLayoutEffect(() => {
    measure()
    const element = track.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [measure, count])
  const slides = () => [...(track.current?.children ?? [])] as HTMLElement[]
  const go = (next: number) => {
    const all = slides()
    const element = track.current
    let target = Math.max(0, Math.min(count - 1, next))
    // The last pictures can't reach the start, so back from the end goes to the nearest one that moves the strip.
    if (element && target < index) {
      const end = element.scrollWidth - element.clientWidth
      while (target > 0 && all[target] && all[target].offsetLeft >= end) target--
    }
    const slide = all[target]
    if (slide && element) {
      if (typeof element.scrollTo === 'function') element.scrollTo({ left: slide.offsetLeft, behavior: 'smooth' })
      else element.scrollLeft = slide.offsetLeft
    }
    setIndex(target)
  }
  // Which picture is at the start, as the owner scrolls.
  const scrolled = () => {
    const element = track.current
    if (!element) return
    const all = slides()
    let nearest = 0
    all.forEach((slide, at) => { if (Math.abs(slide.offsetLeft - element.scrollLeft) < Math.abs(all[nearest]!.offsetLeft - element.scrollLeft)) nearest = at })
    // The last pictures can't reach the start: scrolled to the end, the count is at the last.
    if (all.length && element.scrollLeft + element.clientWidth >= element.scrollWidth - 2) nearest = all.length - 1
    setIndex(nearest)
    edges()
  }
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    go(index + (event.key === 'ArrowRight' ? 1 : -1))
  }
  const faded = fades && overflows ? `${more.before ? ' fades-before' : ''}${more.after ? ' fades-after' : ''}` : ''
  return <div className={`picture-carousel${overflows ? ' is-overflowing' : ''}${menuOpen ? ' is-menu-open' : ''}`} role="group" aria-roledescription="carousel" aria-label={label} tabIndex={0} onKeyDown={keys}>
    <div className={`picture-carousel-strip${faded}`}>
      <div className="picture-carousel-track" ref={track} onScroll={scrolled}>{children}</div>
      {/* An arrow only where there is more to see. */}
      {overflows && (index > 0 || more.before) && <button type="button" className="picture-carousel-arrow is-previous" aria-label={`Previous ${noun}`} tabIndex={-1} onClick={() => go(index - 1)}><ChevronLeft size={16} aria-hidden /></button>}
      {overflows && more.after && index < count - 1 && <button type="button" className="picture-carousel-arrow is-next" aria-label={`Next ${noun}`} tabIndex={-1} onClick={() => go(index + 1)}><ChevronRight size={16} aria-hidden /></button>}
    </div>
    {/* Under the strip, never on a picture. */}
    {showCount && overflows && <span className="picture-carousel-count" aria-live="polite">{index + 1}/{count}</span>}
  </div>
}
