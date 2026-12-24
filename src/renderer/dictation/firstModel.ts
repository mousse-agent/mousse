import { RECOMMENDED_STT_MODEL_ID, findLocalSttModel, type DictationSelection } from '../../shared/dictation'
import { listsItsVoiceModels } from '../../shared/voiceModels'
import { currentSpeechPreferences } from '../speech/speechPreferences'
import { onlineVoiceModels } from '../speechModels/onlineVoiceModels'
import { useAppStore } from '../stores/appStore'
import { dictationWasChosen, localSelection, providerSelection } from './selection'

/**
 * The model the very first recording uses, when none was ever chosen: OpenAI's or Groq's first speech-to-text model when one of
 * them is set up (any other provider's is used only once picked), else the recommended local model, downloaded first
 * when it is not on this computer (`onDownloading` names it then). Null when neither can be had: no provider model, and
 * the download failed, was cancelled or could not start. Also null when the chosen model was deleted or its computer is
 * no longer paired: another one, which may send the voice to a provider, is then the person's to pick. The model dialog
 * opens then.
 */
export async function firstDictationModel(onDownloading: (label: string) => void): Promise<DictationSelection | null> {
  if (dictationWasChosen(useAppStore.getState().profileId) || currentSpeechPreferences().gone.dictation) return null
  const listed = await onlineVoiceModels('listen').catch(() => [])
  const first = listed.find((model) => !listsItsVoiceModels(model.providerId))
  if (first) return providerSelection(first)
  const local = findLocalSttModel(RECOMMENDED_STT_MODEL_ID)
  if (!local) return null
  try {
    const statuses = await window.mousse.dictation.localModels()
    if (statuses.find((status) => status.modelId === local.id)?.state.status === 'downloaded') return localSelection(local)
    onDownloading(local.label)
    // Resolves once the download ends, with how it ended.
    const done = await window.mousse.dictation.downloadLocalModel(local.id)
    return done.state.status === 'downloaded' ? localSelection(local) : null
  } catch {
    return null
  }
}

/** Stops the download `firstDictationModel` started; it then resolves with null. */
export function cancelFirstDictationModel(): void {
  void window.mousse.dictation.cancelLocalModelDownload(RECOMMENDED_STT_MODEL_ID).catch(() => undefined)
}
