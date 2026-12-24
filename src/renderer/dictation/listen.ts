import type { DictationSelection } from '../../shared/dictation'
import { voiceAbility } from '../speechModels/voiceAbility'
import { startLiveTranscription, type LiveTranscription } from './liveTranscription'
import type { LiveWords } from './liveWords'
import { transcribeWithLocalModel, warmLocalEngine } from './localEngine'
import { transcribeWithProvider } from './providerEngine'

/** Sound in, words out, with whichever model is chosen: callers never ask where it runs. */

/** Gets the model ready while the person starts speaking, so the first words do not wait for it. */
export function prepareToListen(model: DictationSelection): void {
  if (model.source === 'local') warmLocalEngine(model.modelId)
}

/** Listens while the person speaks, and gives `onWords` all the words so far as they come; null when the model takes whole recordings only, or cannot start (`listen` then). */
export async function listenLive(
  model: DictationSelection,
  stream: MediaStream,
  onWords: (words: LiveWords | null) => void
): Promise<LiveTranscription | null> {
  if (model.source !== 'local' || !voiceAbility(model).listen?.live) return null
  return startLiveTranscription(model.modelId, stream, { onWords }).catch((error: unknown) => {
    console.warn('[dictation] Live transcription is unavailable; transcribing after the stop.', error)
    return null
  })
}

/**
 * The model's text for a whole recording. A model on this computer reports the text so far through `onPartial` and
 * stops at `signal`; an online one answers once, and a request already sent runs to its end.
 */
export function listen(model: DictationSelection, recording: Blob, onPartial?: (text: string) => void, signal?: AbortSignal): Promise<string> {
  return model.source === 'local'
    ? transcribeWithLocalModel(model.modelId, recording, onPartial, signal)
    : transcribeWithProvider(model.providerId, model.modelId, recording)
}
