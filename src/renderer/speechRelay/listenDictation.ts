import { findLocalSttModel } from '../../shared/dictation'
import { startLiveTranscription } from '../dictation/liveTranscription'
import { postProcessDictation } from '../dictation/transcribe'
import { createOpusStreamDecoder } from './opusStream'
import type { ListeningDictation, LocalDictationSelection } from './phoneSpeechJobs'

/**
 * A phone's recording transcribed while it arrives, the way this computer's own dictation transcribes while the user
 * speaks (`liveTranscription.ts`): its WebM/Opus bytes are decoded as they come, cut into pieces at pauses, and each
 * piece goes to the local model as soon as it ends. When the last bytes are in, only the audio since the last pause
 * is left to transcribe.
 */
export async function listenDictation(
  selection: LocalDictationSelection,
  onPartial: (text: string) => void
): Promise<ListeningDictation> {
  const model = findLocalSttModel(selection.modelId)
  if (!model) throw new Error(`Unknown local dictation model: ${selection.modelId}`)
  let feed: ((samples: Float32Array) => void) | null = null
  const live = await startLiveTranscription(model.id, new MediaStream(), {
    // The decoded recording stands in for the microphone.
    capture: async (_stream, _sampleRate, onSamples) => {
      feed = onSamples
      return { flush: async () => undefined, close: () => undefined }
    },
    // The phone is told the words only once it asks for the text: passes over the open piece would be for nobody.
    listenAgain: false,
    onWords: (words) => { if (words) onPartial(words.settled) }
  })
  const decoder = createOpusStreamDecoder(model.sampleRate, (samples) => feed?.(samples))
  return {
    push: (bytes) => decoder.push(bytes),
    finish: async () => {
      await decoder.flush()
      decoder.close()
      return postProcessDictation(await live.finish().text, selection)
    },
    cancel: () => {
      decoder.close()
      live.cancel()
    }
  }
}
