import { useCallback, useEffect, useRef, useState } from 'react'

/** How long the pointer rests on the rail or the window's right edge before it peeks, so passing over to click doesn't. */
export const PEEK_INTENT_MS = 200
/** Grace period so moving between the edge and the panel doesn't flicker. */
export const PEEK_CLOSE_GRACE_MS = 150
/** The slide-out runs before unmounting, so close animates like open does. */
const PEEK_SLIDE_OUT_MS = 200

type Timer = 'intent' | 'close' | 'unmount'

/**
 * Hover-to-reveal for a closed panel at the window's edge: the threads sidebar and the thread's info card. `show` opens
 * it at once (the sidebar's edge strip, the panel itself), `rest` after a short rest (the rail, the right edge). It
 * closes once the pointer has left all of them. `enabled` is false while the panel is open, or has no place on screen.
 */
export function useHoverPeek(enabled: boolean) {
  const [shown, setShown] = useState(false)
  const [closing, setClosing] = useState(false)
  const shownRef = useRef(false)
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const timers = useRef<Record<Timer, number | null>>({ intent: null, close: null, unmount: null })

  const clear = useCallback((...names: Timer[]) => {
    for (const name of names) {
      const id = timers.current[name]
      if (id !== null) window.clearTimeout(id)
      timers.current[name] = null
    }
  }, [])

  const show = useCallback(() => {
    clear('intent', 'close', 'unmount')
    if (!enabledRef.current) return
    shownRef.current = true
    setClosing(false)
    setShown(true)
  }, [clear])

  const scheduleClose = useCallback(() => {
    clear('intent', 'close', 'unmount')
    if (!shownRef.current) return
    timers.current.close = window.setTimeout(() => {
      timers.current.close = null
      setClosing(true)
      timers.current.unmount = window.setTimeout(() => {
        timers.current.unmount = null
        shownRef.current = false
        setShown(false)
        setClosing(false)
      }, PEEK_SLIDE_OUT_MS)
    }, PEEK_CLOSE_GRACE_MS)
  }, [clear])

  /** The pointer came to a place that opens after a rest: keep an open peek open, otherwise open after the intent delay. */
  const rest = useCallback(() => {
    if (!enabledRef.current) return
    if (shownRef.current) return show()
    clear('intent')
    timers.current.intent = window.setTimeout(() => {
      timers.current.intent = null
      show()
    }, PEEK_INTENT_MS)
  }, [clear, show])

  /** A press there is a click, not a request to peek. */
  const cancelIntent = useCallback(() => clear('intent'), [clear])

  useEffect(() => {
    if (enabled) return
    clear('intent', 'close', 'unmount')
    shownRef.current = false
    setShown(false)
    setClosing(false)
  }, [enabled, clear])

  useEffect(() => () => clear('intent', 'close', 'unmount'), [clear])

  return { open: shown && !closing, show, scheduleClose, rest, cancelIntent }
}
