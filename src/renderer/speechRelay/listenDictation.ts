import { findLocalSttModel, type DictationSelection } from '../../shared/dictation'
import { PHONE_SPEECH_PCM, PHONE_SPEECH_PCM_RATE } from '../../shared/speechRelay'
import { decodeRecording } from '../dictation/audio'
import { prepareToListen } from '../dictation/listen'
import { COHERE_VOICE_CHUNKS } from '../dictation/liveChunker'
import { startLiveTranscription } from '../dictation/liveTranscription'
import type { LiveWords } from '../dictation/liveWords'
import { postProcessDictation, postProcessWords } from '../dictation/transcribe'
import { samplesOfPcm } from './audioEncoding'
import { createOpusStreamDecoder } from './opusStream'
import type { ListeningDictation } from './phoneSpeechJobs'

/**
 * Another device's recording transcribed while it arrives, the way this computer's own dictation transcribes while the
 * user speaks (`liveTranscription.ts`). A computer sends plain sound and a phone WebM/Opus; both are read as they come.
 * What cannot be read that way (another format, a damaged file) is decoded once all of it is here. `names`: whether it is
 * this computer's owner speaking, whose own vocabulary is used; nobody else's words use or show it. `voice`: the recording
 * said it is a turn of voice chat; one that did not is heard as dictation.
 */
export async function listenDictation(
  selection: DictationSelection,
  mimeType: string,
  onWords: (words: LiveWords | null) => void,
  names: boolean,
  voice = false
): Promise<ListeningDictation> {
  const cohere = selection.source === 'local' && findLocalSttModel(selection.modelId)?.runtime === 'cohere-asr'
  const sampleRate = selection.source === 'local' ? (findLocalSttModel(selection.modelId)?.sampleRate ?? PHONE_SPEECH_PCM_RATE) : PHONE_SPEECH_PCM_RATE
  let feed: (samples: Float32Array) => void = () => undefined
  let fed = 0
  prepareToListen(selection)
  const live = await startLiveTranscription(selection, new MediaStream(), {
    ...(voice && cohere ? { chunks: COHERE_VOICE_CHUNKS } : {}),
    // The decoded recording stands in for the microphone.
    capture: async (_stream, _sampleRate, onSamples) => {
      feed = (samples) => {
        fed += samples.length
        onSamples(samples)
      }
      return { flush: async () => undefined, close: () => undefined }
    },
    names,
    onWords: (words) => onWords(postProcessWords(words, selection, names))
  })
  const finish = async (): Promise<string> => postProcessDictation(await live.finish().text, selection, names)
  if (mimeType === PHONE_SPEECH_PCM) {
    return { add: (bytes) => feed(samplesOfPcm(bytes)), finish, cancel: () => live.cancel() }
  }
  const recording: Uint8Array<ArrayBuffer>[] = []
  let decoder = /^audio\/webm/i.test(mimeType) ? createOpusStreamDecoder(sampleRate, (samples) => feed(samples)) : null
  const unreadable = (error: unknown): void => {
    console.warn('[dictation] A recording could not be read as it came; it is decoded once it is complete.', error)
    decoder?.close()
    decoder = null
  }
  return {
    add: (bytes) => {
      recording.push(bytes.slice())
      try {
        decoder?.push(bytes)
      } catch (error) {
        unreadable(error)
      }
    },
    finish: async () => {
      await decoder?.flush().catch(unreadable)
      decoder?.close()
      if (!decoder && recording.length) feed((await decodeRecording(new Blob(recording, { type: mimeType }), sampleRate)).subarray(fed))
      return finish()
    },
    cancel: () => {
      decoder?.close()
      live.cancel()
    }
  }
}
