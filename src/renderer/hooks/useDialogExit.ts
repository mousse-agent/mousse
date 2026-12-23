import { useEffect, useState, type AnimationEvent as ReactAnimationEvent } from 'react'
import { motionScale, scaleMotionMs } from '../lib/motion'

/** The modal surface's close, before the speed scale (modal-surface.css). */
const EXIT_MS = 120
/** The overlay's fade-out there; the closing dialog unmounts when it ends. */
const EXIT_ANIMATION = 'ui-modal-dim-out'
/** How long past the fade the closing dialog waits for its end before it unmounts anyway. */
const EXIT_FALLBACK_MS = 150

export interface DialogExit {
  /** Whether to render the dialog: while open, and until its fade ends after closing. */
  mounted: boolean
  /** Fading out: add `is-closing` to the overlay. The dialog takes no input. */
  closing: boolean
  /** The dialog's React key: each opening is a fresh dialog, even one that starts during the fade of the last. */
  session: number
  /** For the overlay's `onAnimationEnd`. */
  onAnimationEnd: (event: ReactAnimationEvent) => void
}

/**
 * Keeps a dialog on the modal surface mounted after it closes, so its fade-out is drawn. The timer is a fallback for a
 * fade that never ends, as in a hidden window. With motion off (Animation speed Off or the OS reducing motion, both a
 * scale of 0) there is no fade and no timer: it unmounts at once. Set while rendering, so it never unmounts for a frame
 * in between.
 */
export function useDialogExit(open: boolean): DialogExit {
  const [session, setSession] = useState(0)
  const [leaving, setLeaving] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (open) setSession((count) => count + 1)
    setLeaving(!open && motionScale() > 0)
  }
  useEffect(() => {
    if (!leaving) return
    const timer = setTimeout(() => setLeaving(false), scaleMotionMs(EXIT_MS) + EXIT_FALLBACK_MS)
    return () => clearTimeout(timer)
  }, [leaving])
  return {
    mounted: open || leaving,
    closing: !open,
    session,
    onAnimationEnd: (event) => { if (!open && event.animationName === EXIT_ANIMATION) setLeaving(false) }
  }
}
