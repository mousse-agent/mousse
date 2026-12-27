import type { ResponderModel, ResponderSettings } from '../../../shared/groupResponders'

/** A public reply has no conversation, private context or tools. Recheck the route at dispatch. */
export interface ResponderModels {
  list(): (ResponderModel & { label: string })[]
  reply(settings: ResponderSettings, text: string, signal: AbortSignal): Promise<string>
}
