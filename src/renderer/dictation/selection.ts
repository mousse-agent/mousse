import { findLocalSttModel, type DictationSelection, type LocalSttModel } from '../../shared/dictation'
import { onlineVoiceAbility } from '../../shared/voiceModels'
import { profilePreferenceKey } from '../lib/profilePreferences'
import type { SpeechProviderModel } from '../speechModels/SpeechModelPicker'
import { recallVoiceAbility, saveVoiceAbility } from '../speechModels/savedAbility'

const PREFERENCE_NAME = 'dictationModel'

export function providerSelection(model: SpeechProviderModel): DictationSelection {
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

export function saveDictationSelection(profileId: string, selection: DictationSelection | null): void {
  try {
    const key = profilePreferenceKey(profileId, PREFERENCE_NAME)
    if (selection) localStorage.setItem(key, JSON.stringify(selection))
    else localStorage.removeItem(key)
    saveVoiceAbility(profileId, PREFERENCE_NAME, selection?.source === 'provider' ? selection : null)
  } catch {
    /* ignore quota / private mode */
  }
}

export function sameDictationSelection(a: DictationSelection | null, b: DictationSelection | null): boolean {
  if (!a || !b) return a === b
  if (a.source === 'local') return b.source === 'local' && a.modelId === b.modelId
  return b.source === 'provider' && a.providerId === b.providerId && a.modelId === b.modelId
}
