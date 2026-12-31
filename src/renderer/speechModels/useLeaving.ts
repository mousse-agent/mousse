import { useCallback, useEffect, useRef, useState } from 'react'
import { motionAllowed } from '../components/ui/Collapse'

/** How long a dialog takes to fade out (`.is-closing`, modal-surface.css). */
const LEAVE_MS = 120

/**
 * Closes a dialog: `leave(then)` fades it out first and then runs `then`, which closes it or shows the next one. A
 * second call meanwhile does nothing. With reduced motion `then` runs at once.
 */
export function useLeaving(): { leaving: boolean; leave(then: () => void): void } {
  const [leaving, setLeaving] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const leave = useCallback((then: () => void): void => {
    if (timer.current) return
    if (!motionAllowed()) return then()
    setLeaving(true)
    timer.current = setTimeout(() => {
      timer.current = undefined
      setLeaving(false)
      then()
    }, LEAVE_MS)
  }, [])
  return { leaving, leave }
}
