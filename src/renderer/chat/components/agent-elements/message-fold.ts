import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { FIND_REVEAL_EVENT } from './find/reveal'

/**
 * The transcript's end follower (message-list.tsx), told when a message in it folds. A message that folds itself
 * does so in a resize observer's callback, after the follower has already measured it unfolded for that frame: told
 * nothing, the follower would take the fold for something near the end that left while a reply runs, and hold its
 * space under the content, the view standing on that empty space. Outside a transcript (a bot chat) nothing listens.
 */
export type FoldLayout = {
  /** A message is about to fold: its space is not held. Call before the fold is committed. */
  closing: () => void
  /** A message changed size outside a render: the follower lands on the new end before paint. */
  resized: () => void
}

const NO_FOLD_LAYOUT: FoldLayout = { closing: () => {}, resized: () => {} }

const FoldLayoutContext = createContext<FoldLayout>(NO_FOLD_LAYOUT)

export const FoldLayoutProvider = FoldLayoutContext.Provider

export function useFoldLayout(): FoldLayout {
  return useContext(FoldLayoutContext)
}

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
  const layout = useFoldLayout()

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
      if (next) layout.closing()
      flushSync(() => setTall(next))
      layout.resized()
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
  }, [ref, key, foldHeight, threshold, disabled, layout])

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
