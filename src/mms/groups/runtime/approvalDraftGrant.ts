import { digest } from '../abilities/inputs'
import type { ApprovalDraftGrant } from './approvalDraftSource'
import type { livePersonal } from './livePersonal'
import { privateAnswerPin } from './personalAnswer'

// Internal projection from a freshly verified native job. The transport pins
// the question, audience and source revisions in sourceVersion.
type Context = Pick<ApprovalDraftGrant,
  'groupId' | 'botId' | 'localBotId' | 'requestId' | 'askerId' | 'question' | 'sourceVersion'>

export async function approvalDraftGrant(live: Awaited<ReturnType<typeof livePersonal>>,
  context: Context, signal: AbortSignal): Promise<ApprovalDraftGrant | undefined> {
  const { port } = live
  const { groupId, botId, localBotId, requestId, askerId, question, sourceVersion } = context
  const current = () => !signal.aborted && !port.lifetime.aborted && port.groupId === groupId
  if (!current() || !sourceVersion) return
  const record = await live.runner(botId, signal)
  if (!current() || !record || record.binding.botId !== botId || record.binding.mousseBotId !== localBotId) return
  const initial = digest(record)
  const pin = await privateAnswerPin(record.binding, askerId, live, signal)
  if (!current() || pin !== initial) return
  return {
    profileId: port.profileId, ownerId: live.owner, groupId, botId, localBotId,
    requestId, askerId, question, ability: 'private_answers', lifetime: port.lifetime,
    sourceVersion: digest({ sourceVersion, pin, ownerKey: live.ownerKey })
  }
}
