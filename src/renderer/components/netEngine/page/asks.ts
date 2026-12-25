import { askNode } from '../inviteAsks'
import type { PersonId } from '../../../../shared/accessByPerson'
import type { AskedLevel, Level } from '../../../../shared/people'
import { isStandIn } from '../../../../shared/netEngine/deviceNames'
import { groupedId, isInviteApproval, type NetEngineStatus } from '../../../../shared/netEngine/local'
import { accountPhonesShown, platformLabel } from '../accountPhones'
import { asSomebody } from './accessWords'
import type { PageCall } from './pageApi'

/** What an asking device gets when this owner says yes; `keep`: it stays whose it was here (`DeviceAsk.person`). */
export type AskAnswer = AskedLevel | 'keep'

/**
 * A device that wants to use this computer and waits for a yes here: it used a code or link of this computer
 * (`invite`), it signed in with the owner's Mousse ID (`account`), or it is paired and asks for a level (`access`).
 */
export interface DeviceAsk {
  kind: 'invite' | 'account' | 'access'
  /** Its pill while it isn't in the list yet; the device's own for `access`. */
  node: string
  request: string
  name: string
  phone: boolean
  platform?: string
  /** The short id it shows too, to compare. */
  shortId?: string
  invitation?: string
  /** A phone of the Mousse ID: what a no blocks, and Undo lets ask again. */
  identity?: string
  /** `access`: the level it asks for, what it may do here now, and whether somebody said whose it is. */
  wants?: AskedLevel
  has?: Level
  placed?: boolean
  /** Whose it was here when it was last paired. */
  person?: PersonId
  /** It has its yes and is being let in; `away`: it went away before that, and is let in once it is back. */
  letting?: 'now' | 'away'
}

/** The system a waiting phone runs, unless its name says it already ("Android phone"). */
function systemOf({ name, platform }: { name: string; platform: string }): { platform?: string } {
  const system = isStandIn(name) ? '' : platformLabel(platform)
  return system ? { platform: system } : {}
}

/** Everything that waits for a yes here, in the order it came. */
export function deviceAsks(status: NetEngineStatus | undefined): DeviceAsk[] {
  if (!status?.on) return []
  const asks: DeviceAsk[] = status.approvals.flatMap((approval): DeviceAsk[] => {
    if (isInviteApproval(approval))
      return [
        {
          kind: 'invite',
          node: askNode(approval.request),
          request: approval.request,
          name: approval.name || 'A device',
          phone: false,
          ...(approval.device ? { shortId: groupedId(approval.device) } : {}),
          invitation: approval.invitation,
          ...(approval.person ? { person: approval.person } : {}),
          ...(approval.decision === 'allowed' ? { letting: approval.state === 'away' ? 'away' : 'now' } : {})
        }
      ]
    return [
      {
        kind: 'account',
        node: askNode(approval.request),
        request: approval.request,
        name: approval.name || 'A phone',
        phone: true,
        ...systemOf(approval),
        shortId: groupedId(approval.device),
        identity: approval.identity
      }
    ]
  })
  // A phone answered with Not now still waits, and can be let in later.
  for (const phone of accountPhonesShown(status)?.phones ?? [])
    if (phone.waiting && !phone.blocked && !asks.some((ask) => ask.request === phone.waiting))
      asks.push({
        kind: 'account',
        node: `ask-${phone.waiting}`,
        request: phone.waiting,
        name: phone.name || 'A phone',
        phone: true,
        identity: phone.id,
        ...systemOf(phone)
      })
  for (const ask of status.accessAsks ?? []) {
    const here = status.devices.find((device) => device.node === ask.node)?.access.here
    asks.push({
      kind: 'access',
      node: ask.node,
      request: ask.request,
      name: ask.name,
      phone: false,
      wants: ask.level,
      has: here?.level ?? 'off',
      placed: !!here?.person
    })
  }
  return asks
}

export const DEFAULT_ANSWER: AskedLevel = 'read'

/** What Allow gives unless this owner picks something else: what it asks for, or to stay whose it was when it was here before. */
export const firstAnswer = (ask: DeviceAsk): AskAnswer => ask.wants ?? (ask.person ? 'keep' : DEFAULT_ANSWER)

/** The request that answers `ask`. A no to a phone of the Mousse ID leaves it waiting; Block is a separate answer. */
export function answerCall(
  ask: DeviceAsk,
  answer: AskAnswer | false,
  status: Pick<NetEngineStatus, 'account'> | undefined
): PageCall {
  const yes = answer !== false
  // A device that is somebody's stays theirs: a request for a level raises them.
  const whose = !answer || answer === 'keep' || ask.placed ? {} : { whose: asSomebody(ask.name, answer) }
  if (ask.kind === 'access') return { method: 'netEngine.access.answer', params: { node: ask.node, request: ask.request, yes, ...whose } }
  if (ask.kind === 'invite') return { method: 'netEngine.approve', params: { request: ask.request, yes, ...whose } }
  const computers = (status?.account?.computers ?? []).map((computer) => computer.endpoint)
  return {
    method: 'netEngine.account.answer',
    params: { request: ask.request, choice: yes ? 'allow' : 'block', ...whose, ...(yes && computers.length ? { computers } : {}) }
  }
}
