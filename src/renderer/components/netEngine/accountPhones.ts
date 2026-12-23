import { isStandIn } from '../../../shared/netEngine/deviceNames'
import { plusLinked, type NetEngineAccount, type NetEngineAccountApproval, type NetEngineAccountPhone, type NetEngineStatus } from '../../../shared/netEngine/local'

/** How long a phone that joined stays marked New in the list. */
export const NEW_PHONE_MS = 24 * 60 * 60 * 1000

/** States in which the account's phones have access here (the helper's `account.status`). */
const SHOWN_STATES = new Set(['active', 'key_changed', 'error'])

/** The account's phones when the group shows: networking on, Plus linked, and account access on in the helper. */
export function accountPhonesShown(status: NetEngineStatus | undefined): NetEngineAccount | undefined {
  if (!status?.on || !plusLinked(status.plus)) return undefined
  const account = status.account
  return account && SHOWN_STATES.has(account.state) ? account : undefined
}

/** `Android`, `iOS`, or the system as the app said it, without its processor. */
export function platformLabel(platform: string): string {
  const system = platform.trim().split(/\s+/)[0] ?? ''
  if (system.toLowerCase() === 'android') return 'Android'
  if (system.toLowerCase() === 'ios') return 'iOS'
  return system
}

/** "Let <name> (<system>) use this computer?"; a phone with no name yet is "this Android phone". */
export function accountQuestion(approval: Pick<NetEngineAccountApproval, 'name' | 'platform'>): string {
  const name = approval.name.trim()
  if (!name || name === 'Phone') return 'Let this phone use this computer?'
  if (isStandIn(name)) return `Let this ${name} use this computer?`
  const system = platformLabel(approval.platform)
  return `Let ${system ? `${name} (${system})` : name} use this computer?`
}

/** Whether a phone joined lately enough to be marked New. */
export const isNewPhone = (phone: NetEngineAccountPhone, now: number): boolean =>
  phone.joinedAt !== undefined && now - phone.joinedAt < NEW_PHONE_MS
