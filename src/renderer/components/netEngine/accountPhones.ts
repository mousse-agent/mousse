import { isStandIn } from '../../../shared/netEngine/deviceNames'
import { platformLabel } from '../../../shared/netEngine/asks'
import type { NetEngineAccountApproval, NetEngineAccountPhone } from '../../../shared/netEngine/local'

/** How long a phone that joined stays marked New in the list. */
export const NEW_PHONE_MS = 24 * 60 * 60 * 1000

/** "Let <name> (<system>) use this computer?", or the one named `at`; a phone with no name yet is "this Android phone". */
export function accountQuestion(approval: Pick<NetEngineAccountApproval, 'name' | 'platform'>, at = 'this computer'): string {
  const name = approval.name.trim()
  if (!name || name === 'Phone') return `Let this phone use ${at}?`
  if (isStandIn(name)) return `Let this ${name} use ${at}?`
  const system = platformLabel(approval.platform)
  return `Let ${system ? `${name} (${system})` : name} use ${at}?`
}

/** Whether a phone joined lately enough to be marked New. */
export const isNewPhone = (phone: NetEngineAccountPhone, now: number): boolean =>
  phone.joinedAt !== undefined && now - phone.joinedAt < NEW_PHONE_MS
