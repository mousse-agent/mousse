/**
 * A phone joined this computer's Mousse Plus account and can now use this computer with no pairing (mousse-net
 * docs/account-trust-design.md §8.3). Main tells each join once per profile across every window, as a notification
 * and never a prompt, so a phone someone else added to the account is seen. A click opens Settings → Devices at
 * Phones on your Plus account.
 */
import { phonePlatformLabel } from '../shared/netEngine/accountPhones'

/** One join, as the daemon lists it: an id unique to the join and the phone's platform. */
export interface AccountJoinNotice {
  id: string
  platform: string
}

/** The event a click sends to the window: open that profile's Phones on your Plus account. */
export const ACCOUNT_JOIN_IPC = { open: 'netEngine:openAccountPhones' } as const

/** Reads the `joins` of a `ui.notify` `net-engine` event; anything else is none. */
export function joinsOf(data: unknown): AccountJoinNotice[] | undefined {
  const joins = (data as { joins?: unknown } | null)?.joins
  if (!Array.isArray(joins)) return undefined
  return joins.flatMap((item) =>
    item && typeof item.id === 'string'
      ? [{ id: item.id as string, platform: typeof item.platform === 'string' ? (item.platform as string) : '' }]
      : []
  )
}

/** "A phone (Android) joined your Mousse Plus account and can use this computer." */
export function accountJoinText(platform: string): string {
  const label = phonePlatformLabel(platform)
  return `A phone${label ? ` (${label})` : ''} joined your Mousse Plus account and can use this computer.`
}

export interface AccountJoinNotices {
  /** The joins the daemon listed for `profileId` now; each new one is told once. */
  note(profileId: string, joins: readonly AccountJoinNotice[]): void
}

/** The joins already told, by profile and join id: kept across restarts of the app, so none is told twice. */
export interface ToldJoins {
  has(key: string): boolean
  add(key: string): void
}

/** At most this many told joins are remembered; the daemon keeps fewer than this. */
const TOLD_MAX = 512

/**
 * {@link ToldJoins} kept in a JSON file (`{ told: [key…] }`), read once. A file that can't be read starts empty; one
 * that can't be written keeps the set for this run.
 */
export function fileToldJoins(io: { read: () => string; write: (value: unknown) => void }): ToldJoins {
  let keys: string[] | undefined
  const load = (): string[] => {
    if (keys) return keys
    try {
      const value = JSON.parse(io.read()) as { told?: unknown }
      keys = (Array.isArray(value?.told) ? value.told : []).filter((key): key is string => typeof key === 'string')
    } catch {
      keys = []
    }
    return keys
  }
  return {
    has: (key) => load().includes(key),
    add: (key) => {
      keys = [...load(), key].slice(-TOLD_MAX)
      try {
        io.write({ told: keys })
      } catch {
        // Kept for this run.
      }
    }
  }
}

function memoryToldJoins(): ToldJoins {
  const told = new Set<string>()
  return { has: (key) => told.has(key), add: (key) => void told.add(key) }
}

export function createAccountJoinNotices(
  notify: (profileId: string, join: AccountJoinNotice) => void,
  told: ToldJoins = memoryToldJoins()
): AccountJoinNotices {
  return {
    note(profileId, joins) {
      for (const join of joins) {
        const key = `${profileId}\n${join.id}`
        if (told.has(key)) continue
        told.add(key)
        notify(profileId, join)
      }
    }
  }
}
