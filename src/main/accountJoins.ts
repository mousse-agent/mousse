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

export function createAccountJoinNotices(
  notify: (profileId: string, join: AccountJoinNotice) => void
): AccountJoinNotices {
  const told = new Map<string, Set<string>>()
  return {
    note(profileId, joins) {
      const ids = told.get(profileId) ?? new Set<string>()
      told.set(profileId, ids)
      for (const join of joins) {
        if (ids.has(join.id)) continue
        ids.add(join.id)
        notify(profileId, join)
      }
    }
  }
}
