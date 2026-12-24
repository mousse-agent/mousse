import { findLocalSttModel, type DictationSelection, type LocalSttModel } from '../../shared/dictation'
import { onlineVoiceAbility } from '../../shared/voiceModels'
import { profilePreferenceKey } from '../lib/profilePreferences'
import type { NamedOnlineModel } from '../speechModels/onlineVoiceModels'
import { recallVoiceAbility, saveVoiceAbility } from '../speechModels/savedAbility'

const PREFERENCE_NAME = 'dictationModel'

export function providerSelection(model: NamedOnlineModel): DictationSelection {
  return {
    source: 'provider',
    providerId: model.providerId,
    modelId: model.modelId,
    label: `${model.providerLabel} · ${model.label}`
  }
}

export function localSelection(model: LocalSttModel): DictationSelection {
  return { source: 'local', modelId: model.id, label: model.label }
}

/** Returns a clean selection, or null for unknown local models and malformed values. */
export function parseDictationSelection(value: unknown): DictationSelection | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.source === 'local') {
    if (typeof record.modelId !== 'string') return null
    const model = findLocalSttModel(record.modelId)
    return model ? { source: 'local', modelId: model.id, label: model.label } : null
  }
  if (record.source === 'provider') {
    const { providerId, modelId, label } = record
    if (typeof providerId !== 'string' || typeof modelId !== 'string' || !providerId || !modelId) return null
    if (!onlineVoiceAbility(providerId, modelId).listen) return null
    return { source: 'provider', providerId, modelId, label: typeof label === 'string' && label ? label : modelId }
  }
  return null
}

export function loadDictationSelection(profileId: string): DictationSelection | null {
  try {
    const raw = localStorage.getItem(profilePreferenceKey(profileId, PREFERENCE_NAME))
    const selection = raw ? parseDictationSelection(JSON.parse(raw)) : null
    if (selection?.source === 'provider') recallVoiceAbility(profileId, PREFERENCE_NAME, selection)
    return selection
  } catch {
    return null
  }
}

/** Whether a model of this computer or a provider was ever chosen here, also one that was deleted since. */
export function dictationWasChosen(profileId: string): boolean {
  try {
    return localStorage.getItem(profilePreferenceKey(profileId, PREFERENCE_NAME)) !== null
  } catch {
    return false
  }
}

export function saveDictationSelection(profileId: string, selection: DictationSelection | null): void {
  try {
    const key = profilePreferenceKey(profileId, PREFERENCE_NAME)
    // With no model any more, that there was one is kept (`dictationWasChosen`).
    localStorage.setItem(key, JSON.stringify(selection))
    saveVoiceAbility(profileId, PREFERENCE_NAME, selection?.source === 'provider' ? selection : null)
  } catch {
    /* ignore quota / private mode */
  }
}
