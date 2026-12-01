import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { FIND_REVEAL_EVENT } from './find/reveal'

/**
 * True when an element's rendered height warrants folding: once it reaches `threshold` (by default twice `foldHeight`,
 * so folding hides enough to matter), and stays true until it fits within `foldHeight` (so small layout nudges near the
 * boundary never flicker).
 *
 * Measured in the resize observer's callback (and when a child image finishes loading), never while React commits:
 * reading a size during a commit lays out the transcript half-way through a move of the turn window (the previous
 * window's spacers still in place), and the browser clamps the scroll position to that layout, undoing a jump such as
 * Find's to the last turn. The observer reports every element once it is observed, before the frame is painted, and the
 * fold is applied in that same frame.
 */
export function useTallEnoughToFold(
  ref: RefObject<HTMLElement | null>,
  key: string,
  foldHeight: number,
  threshold = foldHeight * 2,
  disabled = false
): boolean {
  const [tall, setTall] = useState(false)
  const tallRef = useRef(false)

  useLayoutEffect(() => {
    if (disabled) {
      if (tallRef.current) {
        tallRef.current = false
        setTall(false)
      }
      return
    }
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const height = element.scrollHeight
      const next = tallRef.current ? height > foldHeight : height >= threshold
      if (next === tallRef.current) return
      tallRef.current = next
      flushSync(() => setTall(next))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    // Images inside the message can finish loading after first layout without resizing a clamped outer box.
    const onLoad = (event: Event) => {
      if (event.target instanceof HTMLImageElement) measure()
    }
    element.addEventListener('load', onLoad, true)
    return () => {
      observer.disconnect()
      element.removeEventListener('load', onLoad, true)
    }
  }, [ref, key, foldHeight, threshold, disabled])

  return disabled ? false : tall
}

/** Opens a folded message when Find lands on a match inside it. */
export function useRevealFoldOnFind(ref: RefObject<HTMLElement | null>, folded: boolean, onReveal: () => void): void {
  useEffect(() => {
    const element = ref.current
    if (!element || !folded) return
    element.addEventListener(FIND_REVEAL_EVENT, onReveal)
    return () => element.removeEventListener(FIND_REVEAL_EVENT, onReveal)
  }, [ref, folded, onReveal])
}
