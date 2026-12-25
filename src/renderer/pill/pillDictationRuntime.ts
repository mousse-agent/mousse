import { useDictationStore } from '../dictation/dictationStore'
import { listenLive, prepareToListen } from '../dictation/listen'
import { finishMicrophone, openMicrophone, type Microphone } from '../dictation/microphone'
import type { LiveWords } from '../dictation/liveWords'
import { postProcessDictation, postProcessWords } from '../dictation/transcribe'
import type { AudioLevels } from '../speech/audioLevels'
import { claimMicrophone } from '../speech/microphoneClaim'
import { speechRoute, type DictationRoute } from '../speech/speechRoute'
import { currentSpeechPreferences, useSpeechPreferences } from '../speech/speechPreferences'
import { useAppStore } from '../stores/appStore'
import { normalizeTranscriptionError, normalizeVoiceError } from '../utils/voiceErrors'

/**
 * What dictation in the pill loads when it starts, and only then (rule 11): the dictation engine, its model, the custom
 * words and the microphone. It records the way the composer's dictation does. The local model
 * is freed the way it is for the composer, once it has been idle a while (`localEngine`).
 */

export { readBoundProfile } from './pillSpeechProfile'

/**
 * Where dictation runs: the model chosen in Mousse or the computer chosen to run it, or null when there is neither. The picker is in the main window, so the pill says
 * a model is needed instead of opening it. The main window changes the choice, the noise reduction and the custom words,
 * so each start reads them again.
 */
export function dictationModel(): DictationRoute | null {
  const { profileId } = useAppStore.getState()
  useDictationStore.setState({ selectionProfileId: null })
  useDictationStore.getState().syncProfile(profileId)
  useSpeechPreferences.setState({ profileId: null })
  // Also loads the custom words into the local engine.
  return speechRoute('dictation', currentSpeechPreferences(), useDictationStore.getState().selection)
}

/** Claims the microphone for dictation. Throws `MicrophoneInUseError` naming the use that holds it (rule 7). */
export function claimDictationMicrophone(): Promise<() => void> {
  return claimMicrophone('dictation')
}

/** A recording in progress. Either end releases the microphone and its claim. */
export interface DictationCapture {
  /** Loudness of the recording, for the wave. */
  levels: AudioLevels
  /** Stops recording and returns its text. The microphone is released once the audio up to the stop is in. */
  finish(): Promise<string>
  /** Stops recording and drops it. */
  cancel(): void
}

/**
 * Opens the microphone and starts recording with `selection`. It owns `release` (the microphone claim) from here: every
 * way out lets it go, a failure to open included. `onWords` gets all the words so far while the user speaks.
 */
export async function openDictationCapture(
  selection: DictationRoute,
  release: () => void,
  onWords: (words: LiveWords | null) => void
): Promise<DictationCapture> {
  let device: Microphone | undefined
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try {
      device?.stop()
    } finally {
      release()
    }
  }
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('Unavailable', 'NotSupportedError')
    // Load the model while the user speaks rather than after they stop.
    prepareToListen(selection)
    const { dictationIsolateVoice } = currentSpeechPreferences()
    device = await openMicrophone({ reduceNoise: false, isolateVoice: dictationIsolateVoice })
    const { levels, stream } = device
    const live = await listenLive(selection, stream, (words) => onWords(postProcessWords(words, selection)))
    const microphone = device
    let cancelled = false
    return {
      levels,
      // The tail after the stop and the audio still inside the microphone's processing come in first, then
      // the recording ends. A cancel meanwhile cuts the tail short.
      finish: () => {
        live.ending()
        return finishMicrophone(microphone, () => cancelled).then(() => {
          if (cancelled) return ''
          const { captured, text } = live.finish()
          void captured.then(stop, stop)
          return text.then((raw) => postProcessDictation(raw, selection))
        })
      },
      cancel: () => {
        cancelled = true
        live.cancel()
        stop()
      }
    }
  } catch (error) {
    stop()
    throw error
  }
}

/** Why the microphone could not record, in the app's words: denied, missing, or held by another use. */
export function microphoneErrorText(error: unknown): string {
  return normalizeVoiceError(error).message
}

/** Why a recording could not be turned into text. */
export function transcriptionErrorText(error: unknown): string {
  return normalizeTranscriptionError(error).message
}
