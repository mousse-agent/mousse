import { findLocalSttModel, type DictationSelection } from '../../shared/dictation'
import { findLocalTtsModel, type ReadAloudSelection } from '../../shared/readAloud'
import { onlineVoiceAbility, type VoiceAbility } from '../../shared/voiceModels'

/** What a chosen model can do, on this computer or online; empty for a model Mousse no longer offers. */
export function voiceAbility(model: DictationSelection | ReadAloudSelection): VoiceAbility {
  if (model.source === 'provider') return onlineVoiceAbility(model.providerId, model.modelId)
  if (findLocalSttModel(model.modelId)) return { listen: { live: true } }
  const speaks = findLocalTtsModel(model.modelId)
  return speaks ? { speak: { voices: speaks.voices, defaultVoice: speaks.defaultVoice } } : {}
}
