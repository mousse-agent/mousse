import { askNode } from '../inviteAsks'
import type { AccessPresetFields, AccessPresetId } from '../../../../shared/net/accessPresets'
import { accessPreset } from '../../../../shared/net/accessPresets'
import type { AccessLevelNow } from '../../../../shared/netEngine/deviceAccess'
import { isStandIn } from '../../../../shared/netEngine/deviceNames'
import { groupedId, isInviteApproval, type NetEngineStatus } from '../../../../shared/netEngine/local'
import { accountPhonesShown, platformLabel } from '../accountPhones'
import type { PageCall } from './pageApi'

/**
 * What an asking device gets when this owner says yes; `keep`: what it had here before (`DeviceAsk.access`). Its bots are
 * never asked here: they are picked on its card.
 */
export type AskAnswer = AccessPresetId | 'keep'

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
  /** `access`: the level it asks for, and what it may do here now. */
  wants?: AccessPresetId
  has?: AccessLevelNow
  /** What it could do here when it was last paired. */
  access?: AccessPresetFields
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
          ...(approval.access ? { access: approval.access } : {}),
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
  for (const ask of status.accessAsks ?? [])
    asks.push({
      kind: 'access',
      node: ask.node,
      request: ask.request,
      name: ask.name,
      phone: false,
      wants: ask.level,
      has: status.devices.find((device) => device.node === ask.node)?.access.here.level ?? 'none'
    })
  return asks
}

export const DEFAULT_ANSWER: AccessPresetId = 'work'

/** What Allow gives unless this owner picks something else: what it asks for, or what it had when it was here before. */
export const firstAnswer = (ask: DeviceAsk): AskAnswer => ask.wants ?? (ask.access ? 'keep' : DEFAULT_ANSWER)

export const answerFields = (answer: AccessPresetId): AccessPresetFields => ({ ...accessPreset(answer).fields })

/** The request that answers `ask`. A no to a phone of the Mousse ID leaves it waiting; Block is a separate answer. */
export function answerCall(
  ask: DeviceAsk,
  answer: AskAnswer | false,
  status: Pick<NetEngineStatus, 'account'> | undefined
): PageCall {
  const yes = answer !== false
  // An invitation's Allow that names no access keeps what is saved here; the others name it.
  const fields = answer === 'keep' ? (ask.kind === 'invite' ? undefined : ask.access) : answer && answerFields(answer)
  const access = fields ? { access: fields } : {}
  if (ask.kind === 'access') return { method: 'netEngine.access.answer', params: { node: ask.node, request: ask.request, yes, ...access } }
  if (ask.kind === 'invite') return { method: 'netEngine.approve', params: { request: ask.request, yes, ...access } }
  const computers = (status?.account?.computers ?? []).map((computer) => computer.endpoint)
  return {
    method: 'netEngine.account.answer',
    params: { request: ask.request, choice: yes ? 'allow' : 'block', ...access, ...(yes && computers.length ? { computers } : {}) }
  }
}
