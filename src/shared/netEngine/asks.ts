/** The devices that wait for a yes on a computer, for its own Devices page and for the same page from another computer. */
import type { AskedLevel } from '../access'
import { isStandIn } from './deviceNames'
import { groupedId, isInviteApproval, plusLinked, type NetEngineAccount, type NetEngineStatus } from './local'

/**
 * A device that waits for a yes on this computer: it used a code or link of it (`invite`), signed in with the owner's
 * Mousse ID (`account`), came in over the older network (`held`), or is paired and asks for more (`access`).
 */
export interface DeviceAsk {
  kind: 'invite' | 'account' | 'access' | 'held'
  /** The device's own for `access` and `held`; the others have none yet. */
  node: string
  request: string
  name: string
  /** The profile there that is being paired. */
  profile?: string
  phone: boolean
  platform?: string
  /** The short id it shows too, to compare. */
  shortId?: string
  invitation?: string
  /** The device's network key. A no blocks a phone of the Mousse ID by it, and Undo lets it ask again. */
  identity?: string
  /** `access`: the level it asks for. */
  wants?: AskedLevel
  /** `held`: this computer joined the other one. Only one that let the other in can remove it. */
  joined?: true
  /** It has its yes and is being let in; `away`: it went away before that, and is let in once it is back. */
  letting?: 'now' | 'away'
}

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

/** How the Devices page names a device that asks to be let in and has no pairing yet. */
export const askNode = (request: string): string => `ask-${request}`

/** The system a waiting phone runs, unless its name says it already ("Android phone"). */
function systemOf({ name, platform }: { name: string; platform: string }): { platform?: string } {
  const system = isStandIn(name) ? '' : platformLabel(platform)
  return system ? { platform: system } : {}
}

/** "studio (Work)": what a computer is called, and the profile on it that asks. */
export function nameAndProfile(text: string): { name: string; profile?: string } {
  const found = /^(.+) \(([^()]+)\)$/.exec(text.trim())
  return found ? { name: found[1]!, profile: found[2]! } : { name: text.trim() }
}

/** Every request the engine has open, in the order it came. */
export function engineAsks(status: NetEngineStatus | undefined): DeviceAsk[] {
  const asks: DeviceAsk[] = []
  if (!status?.on) return asks
  for (const approval of status.approvals)
    asks.push(
      isInviteApproval(approval)
        ? {
            kind: 'invite',
            node: askNode(approval.request),
            request: approval.request,
            ...nameAndProfile(approval.name || 'A device'),
            phone: false,
            ...(approval.device ? { shortId: groupedId(approval.device) } : {}),
            invitation: approval.invitation,
            ...(approval.identity ? { identity: approval.identity } : {}),
            ...(approval.decision === 'allowed' ? { letting: approval.state === 'away' ? 'away' : 'now' } : {})
          }
        : {
            kind: 'account',
            node: askNode(approval.request),
            request: approval.request,
            name: approval.name || 'A phone',
            phone: true,
            ...systemOf(approval),
            shortId: groupedId(approval.device),
            identity: approval.identity
          }
    )
  // A phone that was set aside still waits, and can be let in later.
  for (const phone of accountPhonesShown(status)?.phones ?? [])
    if (phone.waiting && !phone.blocked && !asks.some((ask) => ask.request === phone.waiting))
      asks.push({
        kind: 'account',
        node: askNode(phone.waiting),
        request: phone.waiting,
        name: phone.name || 'A phone',
        phone: true,
        identity: phone.id,
        ...systemOf(phone)
      })
  for (const ask of status.accessAsks ?? [])
    asks.push({ kind: 'access', node: ask.node, request: ask.request, name: ask.name, phone: false, wants: ask.level })
  return asks
}
