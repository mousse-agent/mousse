import type { NetEngineAccount, NetEngineAccountApproval, NetEngineAccountPhone, NetEngineStatus } from '../../../shared/netEngine/local'

/** How long a phone that joined stays marked New in the list. */
export const NEW_PHONE_MS = 24 * 60 * 60 * 1000

/** States in which the account's phones have access here (the helper's `account.status`). */
const SHOWN_STATES = new Set(['active', 'key_changed', 'error'])

/** The account's phones when the group shows: networking on, Plus linked, and account access on in the helper. */
export function accountPhonesShown(status: NetEngineStatus | undefined): NetEngineAccount | undefined {
  if (!status?.on || !status.plus?.linked) return undefined
  const account = status.account
  return account && SHOWN_STATES.has(account.state) ? account : undefined
}

/** `Android`, `iOS`, or the platform as the app said it. */
export function platformLabel(platform: string): string {
  const p = platform.trim().toLowerCase()
  if (p === 'android') return 'Android'
  if (p === 'ios') return 'iOS'
  return platform.trim()
}

/** "Let <name> (<platform>) use this computer?", without repeating a name that is the platform. */
export function accountQuestion(approval: Pick<NetEngineAccountApproval, 'name' | 'platform'>): string {
  const name = approval.name.trim() || 'This phone'
  const platform = platformLabel(approval.platform)
  const shown = platform && platform.toLowerCase() !== name.toLowerCase() ? `${name} (${platform})` : name
  return `Let ${shown} use this computer?`
}

/** A level's name, as the picker shows it. */
export const LEVEL_NAMES: Record<NonNullable<NetEngineAccountPhone['level']>, string> = {
  view: 'View and chat',
  work: 'Work on threads',
  full: 'Full control'
}

/** Whether a phone joined lately enough to be marked New. */
export const isNewPhone = (phone: NetEngineAccountPhone, now: number): boolean =>
  phone.joinedAt !== undefined && now - phone.joinedAt < NEW_PHONE_MS
