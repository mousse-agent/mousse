import { useCallback, useEffect, useState } from 'react'
import { profilePreferenceKey } from '../../../lib/profilePreferences'

/** Devices kept though they were gone for long, until they are seen again: when Keep was pressed, by device. */
type Kept = Record<string, number>

const NAME = 'devices.seen'

function read(profile: string): Kept {
  try {
    const value = JSON.parse(localStorage.getItem(profilePreferenceKey(profile, NAME)) ?? 'null') as { kept?: Kept } | null
    return value?.kept && typeof value.kept === 'object' ? value.kept : {}
  } catch {
    return {}
  }
}

/** A device as the reminders name it: the same one across pairings, where its id is known. */
export const seenId = (device: { node: string; deviceId?: string }): string => device.deviceId ?? device.node

/** Which long-gone devices this person keeps: a reminder on this computer, per profile. Losing it only asks once more. */
export function useKeptDevices(profile: string) {
  const [kept, setKept] = useState<Kept>(() => read(profile))
  useEffect(() => setKept(read(profile)), [profile])
  const keep = useCallback(
    (id: string) => {
      const next = { ...kept, [id]: Date.now() }
      setKept(next)
      try {
        localStorage.setItem(profilePreferenceKey(profile, NAME), JSON.stringify({ kept: next }))
      } catch {
        // No storage: the answers last while the page is open.
      }
    },
    [profile, kept]
  )
  return { isKept: (id: string, lastSeenAt: number | undefined) => (kept[id] ?? 0) > (lastSeenAt ?? 0), keep }
}
