import type { DictationSelection } from '../../shared/dictation'
import { warmRemoteDictation } from '../speech/remoteSpeechClient'
import type { DictationRoute } from '../speech/speechRoute'
import { voiceAbility } from '../speechModels/voiceAbility'
import { listenThere } from './listenThere'
import { startLiveTranscription, type LiveTranscription } from './liveTranscription'
import { SpeechModelGoneError } from '../utils/voiceErrors'
import type { LiveWords } from './liveWords'
import { onlyForBegunRecordings, transcribeWithLocalModel, warmLocalEngine } from './localEngine'
import { transcribeWithProvider } from './providerEngine'

/** Sound in, words out, with whichever model is chosen: callers never ask where it runs. */

/**
 * Every recording begins here: gets the model ready while the person starts speaking, so the first words do not wait
 * for it. Throws when the model was deleted, before anything is recorded.
 */
export function prepareToListen(route: DictationRoute): void {
  if (route.source === 'local' && onlyForBegunRecordings(route.modelId)) throw new SpeechModelGoneError(route.label)
  if (route.source === 'local') warmLocalEngine(route.modelId)
  if (route.source === 'remote') warmRemoteDictation(route.node)
}

/** Listens while the person speaks, and gives `onWords` all the words so far as they come; null when the model takes whole recordings only, or cannot start (`listen` then). */
export async function listenLive(
  route: DictationRoute,
  stream: MediaStream,
  onWords: (words: LiveWords | null) => void
): Promise<LiveTranscription | null> {
  if (route.source === 'remote') return listenThere(route.node, stream, { onWords })
  if (route.source !== 'local' || !voiceAbility(route).listen?.live) return null
  return startLiveTranscription(route, stream, { onWords }).catch((error: unknown) => {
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
