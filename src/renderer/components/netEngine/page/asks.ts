import type { AskedLevel, PeopleChange, Whose } from '../../../../shared/people'
import { isStandIn } from '../../../../shared/netEngine/deviceNames'
import { groupedId, isInviteApproval, type NetEngineStatus } from '../../../../shared/netEngine/local'
import type { HeldDevice } from '../../../lib/netDevices'
import { accountPhonesShown, platformLabel } from '../accountPhones'
import { askNode } from '../inviteAsks'
import type { PageCall } from './pageApi'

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
  /** A phone of the Mousse ID: what a no blocks, and Undo lets ask again. */
  identity?: string
  /** `access`: the level it asks for. */
  wants?: AskedLevel
  /** `held`: this computer joined the other one. Only one that let the other in can remove it. */
  joined?: true
  /** It has its yes and is being let in; `away`: it went away before that, and is let in once it is back. */
  letting?: 'now' | 'away'
}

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

/** Everything that waits for a yes here, in the order it came. */
export function deviceAsks(status: NetEngineStatus | undefined, held: readonly HeldDevice[] = []): DeviceAsk[] {
  const asks: DeviceAsk[] = held.map(({ device, side }) => ({
    kind: 'held',
    node: device.node,
    request: `held-${device.node}`,
    name: device.name,
    phone: device.kind === 'phone',
    ...(side === 'joiner' ? { joined: true as const } : {})
  }))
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
    asks.push({ kind: 'access', node: ask.node, request: ask.request, name: ask.name, phone: false, wants: ask.level as AskedLevel })
  return asks
}

/** The answer to `ask`: a no, or whose it is; `change`: what the person it belongs to may do from now on. */
export type AskAnswer = false | { whose: Whose; change?: PeopleChange }

/** The requests that answer `ask`, in order. A no to a phone of the Mousse ID blocks it, which can be taken back. */
export function answerCalls(ask: DeviceAsk, answer: AskAnswer, computers: readonly string[] = []): PageCall[] {
  const yes = !!answer
  const whose = answer ? { whose: answer.whose } : {}
  switch (ask.kind) {
    case 'invite':
      return [{ method: 'netEngine.approve', params: { request: ask.request, yes, ...whose } }]
    case 'account':
      return [
        {
          method: 'netEngine.account.answer',
          params: { request: ask.request, choice: yes ? 'allow' : 'block', ...whose, ...(yes && computers.length ? { computers } : {}) }
        }
      ]
    case 'held':
      return yes ? [{ method: 'bridge.allow', params: { node: ask.node, ...whose } }] : []
    case 'access':
      return [
        ...(answer && answer.change ? [{ method: 'people.change', params: { ...answer.change } } as unknown as PageCall] : []),
        { method: 'netEngine.access.answer', params: { node: ask.node, request: ask.request, yes, ...whose } }
      ]
  }
}
