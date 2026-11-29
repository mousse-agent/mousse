import { RECOMMENDED_STT_MODEL_ID, findLocalSttModel, sttModelsFromProviders, type DictationSelection } from '../../shared/dictation'
import { localSelection, providerSelection } from './selection'

/**
 * The model the first recording uses when none is chosen yet: the first speech-to-text model a provider that is set up
 * lists, else the recommended local model, downloaded first when it is not on this computer (`onDownloading` names it
 * then). Null when neither can be had: no provider model, and the download failed, was cancelled or could not start.
 * The model dialog opens then.
 */
export async function firstDictationModel(onDownloading: (label: string) => void): Promise<DictationSelection | null> {
  const listed = await window.mousse.settings.getOptions().then((options) => sttModelsFromProviders(options.llmProviders), () => [])
  if (listed[0]) return providerSelection(listed[0])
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
