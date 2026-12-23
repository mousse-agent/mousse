import type { VoiceAbility, VoiceModel } from '../../shared/voiceModels'

/** The online models of the providers set up here that can do `what`. */
export async function onlineVoiceModels(what: keyof VoiceAbility): Promise<VoiceModel[]> {
  const { voiceModels } = await window.mousse.settings.getOptions()
  return (voiceModels ?? []).filter((model) => model.can[what])
}
