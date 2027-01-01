import { useEffect, useState } from 'react'

/**
 * Whether an element is in view or close to it, in the list that scrolls it: a picture is read only then, so a long
 * chat opened at its end reads the pictures near its end first and the rest as they are scrolled toward. Once near, it
 * stays so (a picture read keeps its place), unless asked to follow it leaving (`leaves`). Without
 * `IntersectionObserver` (tests) everything is near.
 */

/** How far outside the scrolled view a picture already counts as near: about two screens of chat. */
export const NEAR_VIEWPORT_MARGIN_PX = 1200
/** In a row that scrolls sideways in that list, what is this close past its edge counts as near too. */
const ROW_MARGIN = '0px 400px'

/** The nearest ancestor that scrolls `element` (the chat's list); null for the window. */
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent)
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return parent
  }
  return null
}

export function useNearViewport(element: HTMLElement | null, margin = NEAR_VIEWPORT_MARGIN_PX, leaves = false): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!leaves || !element || typeof IntersectionObserver === 'undefined') return
    // With `leaves`, near turns false once scrolled away and true again when scrolled back.
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)!.isIntersecting), { root: scrollerOf(element), rootMargin: `${margin}px 0px`, scrollMargin: ROW_MARGIN } as IntersectionObserverInit)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, margin, leaves])
  useEffect(() => {
    if (leaves || near || !element) return
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setNear(true)
        observer.disconnect()
      }
    }, { root: scrollerOf(element), rootMargin: `${margin}px 0px`, scrollMargin: ROW_MARGIN } as IntersectionObserverInit)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, near, margin, leaves])
  return near
}
