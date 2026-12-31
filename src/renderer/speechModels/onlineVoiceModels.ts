import { tellVoiceAbility, type VoiceAbility, type VoiceModel } from '../../shared/voiceModels'

/** What a saved choice of an online model keeps of it. */
export type NamedOnlineModel = Pick<VoiceModel, 'providerId' | 'providerLabel' | 'modelId' | 'label'>

/** The online models of the providers set up here that can do `what`; last the ones whose server does not say. */
export async function onlineVoiceModels(what: keyof VoiceAbility): Promise<VoiceModel[]> {
  return modelsForVoiceAbility(await readVoiceModels(), what)
}

export async function readVoiceModels(view?: 'speech'): Promise<VoiceModel[]> {
  const { voiceModels } = await window.mousse.settings.getOptions(view)
  const models = voiceModels ?? []
  for (const { providerId, modelId, can } of models) tellVoiceAbility(providerId, modelId, can)
  return models
}

export function modelsForVoiceAbility(models: readonly VoiceModel[], what: keyof VoiceAbility): VoiceModel[] {
  const offered = models.filter((model) => model.can[what])
  return [...offered.filter((model) => !model.unsaid), ...offered.filter((model) => model.unsaid)]
}
