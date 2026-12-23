import { listsItsVoiceModels, onlineVoiceAbility, tellVoiceAbility, type VoiceAbility } from '../../shared/voiceModels'
import { profilePreferenceKey } from '../lib/profilePreferences'

/**
 * What the chosen model can do, saved beside the choice (`<name>Ability`): its voices and limits then hold when the
 * window opens, with no network and while its provider is signed out. Kept apart from the choice, which an older
 * version reads too and which goes to other devices.
 */

interface OnlineChoice {
  providerId: string
  modelId: string
}

const keyFor = (profileId: string, name: string): string => profilePreferenceKey(profileId, `${name}Ability`)

export function saveVoiceAbility(profileId: string, name: string, choice: OnlineChoice | null): void {
  try {
    if (choice && listsItsVoiceModels(choice.providerId))
      localStorage.setItem(keyFor(profileId, name), JSON.stringify({ providerId: choice.providerId, modelId: choice.modelId, can: onlineVoiceAbility(choice.providerId, choice.modelId) }))
    else localStorage.removeItem(keyFor(profileId, name))
  } catch {
    /* ignore quota / private mode */
  }
}

/** Tells this window what was saved about the chosen model, unless it was saved for another one. */
export function recallVoiceAbility(profileId: string, name: string, choice: OnlineChoice): void {
  try {
    const saved = JSON.parse(localStorage.getItem(keyFor(profileId, name)) ?? 'null') as (OnlineChoice & { can?: VoiceAbility }) | null
    if (saved?.providerId !== choice.providerId || saved.modelId !== choice.modelId || !saved.can) return
    if (saved.can.speak && !Array.isArray(saved.can.speak.voices)) return
    tellVoiceAbility(choice.providerId, choice.modelId, saved.can)
  } catch {
    /* nothing saved, or not readable: the model may do either */
  }
}
