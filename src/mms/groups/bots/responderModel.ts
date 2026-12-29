import type { ResponderModel, ResponderSettings } from '../../../shared/groupResponders'
import { isGroupMessageText } from '../../../shared/groups'
import { legacyProviderForInstance, type ProviderDriverKind } from '../../../shared/providerInstances'
import type { LlmProviderOption } from '../../../shared/settings'
import type { Harness } from '../../harness/gateway'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { SEVERAL_MESSAGES } from './replyMessages'

/** A public reply has no conversation, private context or tools. Recheck the route at dispatch. */
export interface ResponderModels {
  list(): (ResponderModel & { label: string })[]
  /** The same models, each entry's together, for the model picker. */
  providers?(): LlmProviderOption[]
  reply(settings: ResponderSettings, text: string, signal: AbortSignal): Promise<string>
}

/**
 * Use the device's model catalogue. An explicitly chosen route must be available both here and when
 * Harness.oneShot resolves it. No automatic provider choice or fallback to a personal bot.
 */
export function responderModels(harness: Pick<Harness, 'titleListing' | 'oneShot'>): ResponderModels {
  const list = () => harness.titleListing().entries.flatMap((entry) =>
    entry.models.filter((m) => m.state === 'held').map((m) => ({
      instanceId: entry.instanceId,
      model: m.id,
      label: entry.label + ' · ' + m.label
    }))
  )
  return {
    list,
    providers: () => harness.titleListing().entries.flatMap(({ instanceId, driver, label, models }) => {
      const held = models.filter((m) => m.state === 'held').map((m) => ({ id: m.id, label: m.label }))
      const id = legacyProviderForInstance(instanceId, { driver: driver as ProviderDriverKind }) ?? instanceId
      return held.length ? [{ id, instanceId, label, models: held }] : []
    }),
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
          SEVERAL_MESSAGES,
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
