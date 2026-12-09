import { useDictationStore } from '../dictation/dictationStore'
import { startLiveTranscription } from '../dictation/liveTranscription'
import { warmLocalEngine } from '../dictation/localEngine'
import { finishMicrophone, openMicrophone, type Microphone } from '../dictation/microphone'
import { postProcessDictation, transcribeRecording } from '../dictation/transcribe'
import type { AudioLevels } from '../speech/audioLevels'
import { claimMicrophone } from '../speech/microphoneClaim'
import { transcribeOnRemoteComputer } from '../speech/remoteSpeechClient'
import { speechRoute, type DictationRoute } from '../speech/speechRoute'
import { currentSpeechPreferences, useSpeechPreferences } from '../speech/speechPreferences'
import { useAppStore } from '../stores/appStore'
import { normalizeTranscriptionError, normalizeVoiceError } from '../utils/voiceErrors'

/**
 * What dictation in the pill loads when it starts, and only then (rule 11): the dictation engine, its model, the custom
 * words and the microphone. It records the way the composer's dictation does: a local model transcribes while the user
 * speaks, a provider's model or the computer chosen to run dictation gets the recording when it stops. The local model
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
  const { dictationNode } = currentSpeechPreferences()
  return speechRoute(dictationNode, useDictationStore.getState().selection)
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
 * way out lets it go, a failure to open included. `onError` hears of a recorder that fails while it records.
 */
export async function openDictationCapture(
  selection: DictationRoute,
  release: () => void,
  onError: (error: unknown) => void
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
    if (selection.source === 'local') warmLocalEngine(selection.modelId)
    const { dictationReduceNoise, dictationIsolateVoice } = currentSpeechPreferences()
    device = await openMicrophone({ reduceNoise: dictationReduceNoise, isolateVoice: dictationIsolateVoice })
    const { levels, stream } = device
    if (selection.source === 'local') {
      const live = await startLiveTranscription(selection.modelId, stream).catch((error: unknown) => {
        console.warn('[dictation] Live transcription is unavailable; transcribing after the stop.', error)
        return null
      })
      if (live) {
        const microphone = device
        let cancelled = false
        return {
          levels,
          // The tail after the stop and the audio still inside the microphone's processing come in first, then
          // the recording ends. A cancel meanwhile cuts the tail short.
          finish: () =>
            finishMicrophone(microphone, () => cancelled).then(() => {
              if (cancelled) return ''
              const { captured, text } = live.finish()
              void captured.then(stop, stop)
              return text.then((raw) => postProcessDictation(raw, selection))
            }),
          cancel: () => {
            cancelled = true
            live.cancel()
            stop()
          }
        }
      }
    }
    if (typeof MediaRecorder === 'undefined') throw new DOMException('Unavailable', 'NotSupportedError')
    const recorder = new MediaRecorder(stream)
    const chunks: Blob[] = []
    let cancelled = false
    /** Settles a finish in progress, which a cancel after the recorder's stop would otherwise leave waiting forever. */
    let settleFinish: ((blob: Blob) => void) | null = null
    const detach = () => {
      recorder.ondataavailable = null
      recorder.onstop = null
      recorder.onerror = null
    }
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onerror = (event) => {
      detach()
      stop()
      onError(event)
    }
    recorder.start()
    return {
      levels,
      finish: () => new Promise<Blob>((resolve, reject) => {
        settleFinish = resolve
        recorder.onstop = () => {
          detach()
          stop()
          resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }))
        }
        recorder.onerror = (event) => {
          detach()
          stop()
          reject(event)
        }
        // The tail and the audio still inside the microphone's processing come in first. Cancel meanwhile ends the
        // tail at once and leaves nothing to send.
        void (device ? finishMicrophone(device, () => stopped) : Promise.resolve()).then(() => {
          if (recorder.state === 'recording') recorder.stop()
          else if (recorder.onstop) recorder.onstop(new Event('stop'))
          else resolve(new Blob())
        })
      }).then((blob) => {
        // Cancelled during the tail: nothing goes to a provider or another computer.
        if (cancelled || blob.size === 0) return ''
        return selection.source === 'remote' ? transcribeOnRemoteComputer(selection.node, blob) : transcribeRecording(blob, selection)
      }),
      cancel: () => {
        cancelled = true
        settleFinish?.(new Blob())
        detach()
        if (recorder.state === 'recording') recorder.stop()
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
