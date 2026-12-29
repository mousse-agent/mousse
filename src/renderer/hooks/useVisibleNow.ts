import { useEffect, useState } from 'react'

/** How often the ages in the GitHub tab move on, and running checks are looked at. */
const TICK_MS = 20_000

/** The time, moving on while the window is visible and at once when it shows again. */
export function useVisibleNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') setNow(Date.now()) }
    const timer = setInterval(tick, TICK_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [])
  return now
}
