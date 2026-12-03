import { useEffect, useState } from 'react'

/**
 * Renders again just after each local midnight while `enabled`, so times said relative to today ("tomorrow 9:00")
 * move on with the date. Returns the current day.
 */
export function useNewDay(enabled: boolean): string {
  const [day, setDay] = useState(() => new Date().toDateString())
  useEffect(() => {
    if (!enabled) return
    const now = new Date()
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    const timer = window.setTimeout(() => setDay(new Date().toDateString()), midnight.getTime() - now.getTime() + 1000)
    return () => window.clearTimeout(timer)
  }, [enabled, day])
  return day
}
