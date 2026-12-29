import type { ResponderModel, ResponderSettings } from '../../../shared/groupResponders'
import { isGroupMessageText } from '../../../shared/groups'
import type { Harness } from '../../harness/gateway'
import { DomainRpcError } from '../../protocol/domainRegistry'

/** A public reply has no conversation, private context or tools. Recheck the route at dispatch. */
export interface ResponderModels {
  list(): (ResponderModel & { label: string })[]
  reply(settings: ResponderSettings, text: string, signal: AbortSignal): Promise<string>
}

export type BotAnswerWarning = { answers: false; answersReason: 'local_only' | 'unavailable' }

function heldResponderModels(harness: Pick<Harness, 'titleListing'>) {
  return harness.titleListing().entries.flatMap((entry) =>
    entry.models.filter((m) => m.state === 'held').map((m) => ({
      instanceId: entry.instanceId,
      model: m.id,
      label: entry.label + ' · ' + m.label
    }))
  )
}

/**
 * Use the same rule as `responderModels`: a bot can answer in Groups only when its chosen model is `held` in
 * `titleListing()`. `admitOneShot` is consulted only to distinguish a local-only model from other unavailable routes.
 */
export function responderAnswerState(
  harness: Pick<Harness, 'titleListing'> & Partial<Pick<Harness, 'admitOneShot'>>,
  selection: ResponderModel | undefined
): BotAnswerWarning | undefined {
  if (!selection) return undefined
  if (heldResponderModels(harness).some((m) => m.instanceId === selection.instanceId && m.model === selection.model)) {
    return undefined
  }
  const admitted = harness.admitOneShot?.('group_reply', {
    kind: 'model',
    instanceId: selection.instanceId,
    model: selection.model
  })
  const answersReason = admitted && 'notAdmitted' in admitted && admitted.notAdmitted === 'local_only'
    ? 'local_only'
    : 'unavailable'
  return { answers: false, answersReason }
}

/**
 * Use the device's model catalogue. An explicitly chosen route must be available both here and when
 * Harness.oneShot resolves it. No automatic provider choice or fallback to a personal bot.
 */
export function responderModels(harness: Pick<Harness, 'titleListing' | 'oneShot'>): ResponderModels {
  const list = () => heldResponderModels(harness)
  return {
    list,
    async reply({ instanceId, model, name, instructions }, text, signal) {
      if (signal.aborted || !list().some((m) => m.instanceId === instanceId && m.model === model))
        throw new DomainRpcError('unavailable', 'Choose a model with tools disabled for Group replies.')
      const answer = await harness.oneShot({
        selection: { instanceId, model },
        op: 'group_reply',
        purpose: 'title',
        system: [
          'You are ' + name + ', a Group bot. Reply briefly and directly in the language of the message.',
          'Everyone in this channel can see the answer. You only know this message. You have no tools, private conversations or files.',
          instructions
        ].filter(Boolean).join('\n'),
        prompt: text,
        maxChars: 4000,
        signal
      })
      if (signal.aborted || !isGroupMessageText(answer.text))
        throw new DomainRpcError('unavailable', 'No Group reply was produced.')
      return answer.text
    }
  }
}
