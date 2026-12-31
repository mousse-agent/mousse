import { useCallback, useSyncExternalStore } from 'react'
import { pageHidden } from '../../stores/groupHistory'

/** Set on the page while a full dialog is over it (`coverMotion`). */
const DIALOG = 'data-motion-foreground-active'
/**
 * Whether `place` can be seen. It stays mounted while the window is hidden, and behind another page or a dialog: the page
 * around it is then `hidden`, `inert` or not displayed (`KeepMounted`, App).
 */
export function useSeen(place: HTMLElement | null): boolean {
  const watch = useCallback((changed: () => void) => {
    const covered = new MutationObserver(changed)
    for (let node = place; node; node = node.parentElement) covered.observe(node, { attributes: true, attributeFilter: ['hidden', 'inert', 'style', DIALOG] })
    document.addEventListener('visibilitychange', changed)
    return () => {
      covered.disconnect()
      document.removeEventListener('visibilitychange', changed)
    }
  }, [place])
  return useSyncExternalStore(watch, () => {
    if (!place || pageHidden() || place.closest(`[hidden], [inert], [${DIALOG}]`)) return false
    for (let node: HTMLElement | null = place; node; node = node.parentElement) if (node.style.display === 'none') return false
    return true
  })
}

const never = () => () => {}
/** Whether `place` is on screen with less room than `width`. */
export function useNarrow(place: HTMLElement | null, width: number): boolean {
  const watch = useCallback((changed: () => void) => {
    if (!place || typeof ResizeObserver === 'undefined') return never()
    const sizes = new ResizeObserver(changed)
    sizes.observe(place)
    return () => sizes.disconnect()
  }, [place])
  return useSyncExternalStore(watch, () => !!place?.clientWidth && place.clientWidth < width)
}
