import { useCallback, useEffect, useState } from 'react'
import { profilePreferenceKey } from '../../../lib/profilePreferences'

/**
 * Which devices this person has said are theirs, and which long-gone ones they keep: small reminders of the page, kept
 * on this computer per profile. Losing them only asks once more.
 */
interface Seen {
  /** Devices already known here. Undefined until the page was first open: nothing is new then. */
  known?: string[]
  /** Devices kept though they were gone for long, until they are seen again: when Keep was pressed, by device. */
  kept: Record<string, number>
}

const NAME = 'devices.seen'
/** More than a person has: a list that somehow grows past it forgets its oldest. */
const KNOWN_MAX = 500

function read(profile: string): Seen {
  try {
    const value = JSON.parse(localStorage.getItem(profilePreferenceKey(profile, NAME)) ?? 'null') as Partial<Seen> | null
    const kept = value?.kept && typeof value.kept === 'object' ? value.kept : {}
    return Array.isArray(value?.known)
      ? { known: value.known.filter((id): id is string => typeof id === 'string'), kept }
      : { kept }
  } catch {
    return { kept: {} }
  }
}

function write(profile: string, seen: Seen): void {
  try {
    localStorage.setItem(profilePreferenceKey(profile, NAME), JSON.stringify(seen))
  } catch {
    // No storage: the answers last while the page is open.
  }
}

/** A device as the reminders name it: the same one across pairings, where its id is known. */
export const seenId = (device: { node: string; deviceId?: string }): string => device.deviceId ?? device.node

export function useSeenDevices(profile: string, ids: readonly string[], ready: boolean) {
  const [seen, setSeen] = useState<Seen>(() => read(profile))
  useEffect(() => setSeen(read(profile)), [profile])
  const save = useCallback(
    (next: Seen) => {
      setSeen(next)
      write(profile, next)
    },
    [profile]
  )
  const all = ids.join(' ')
  // The first time, every device already here is known: only what links by itself after that is new.
  useEffect(() => {
    if (ready && !seen.known) save({ ...seen, known: all ? all.split(' ') : [] })
  }, [ready, seen, all, save])
  return {
    isKnown: (id: string) => !seen.known || seen.known.includes(id),
    know: (id: string) => save({ ...seen, known: [...(seen.known ?? []).filter((item) => item !== id), id].slice(-KNOWN_MAX) }),
    isKept: (id: string, lastSeenAt: number | undefined) => (seen.kept[id] ?? 0) > (lastSeenAt ?? 0),
    keep: (id: string) => save({ ...seen, kept: { ...seen.kept, [id]: Date.now() } })
  }
}
