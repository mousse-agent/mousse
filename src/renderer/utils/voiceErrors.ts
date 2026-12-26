import { createErrorProvider, knownAppError } from '../../shared/errors'
import { errorMessage } from '../lib/errorText'
import { MicrophoneInUseError } from '../speech/microphoneClaim'
const voiceErrors = createErrorProvider({
  voice_permission_denied: { category: 'denied', retryable: false, message: 'Microphone access was denied. Allow microphone access in system or browser settings, then retry.' },
  voice_device_missing: { category: 'unavailable', retryable: false, message: 'No microphone was found. Connect a microphone, then retry.' },
  voice_capture_failed: { category: 'unavailable', retryable: false, message: 'Microphone recording failed. Check that your microphone is available, then retry.' },
  voice_unsupported: { category: 'unsupported', retryable: false, message: 'Microphone recording is unavailable in this environment.' }
})
/** The chosen speech model is no longer on this computer. */
export class SpeechModelGoneError extends Error {
  constructor(label: string) {
    super(`${label} is not downloaded. Download it under Settings, Speech.`)
    this.name = 'SpeechModelGoneError'
  }
}

export function normalizeVoiceError(error: unknown) {
  if (error instanceof SpeechModelGoneError) {
    return knownAppError({ code: 'voice_model_gone', message: error.message }, { category: 'unavailable', retryable: true })
  }
  if (error instanceof MicrophoneInUseError) {
    return knownAppError({ code: 'voice_microphone_in_use', message: error.message }, { category: 'unavailable', retryable: true })
  }
  const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined
  if (name === 'NotAllowedError' || name === 'SecurityError') return voiceErrors.create('voice_permission_denied', error)
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return voiceErrors.create('voice_device_missing', error)
  if (name === 'NotSupportedError') return voiceErrors.create('voice_unsupported', error)
  return voiceErrors.create('voice_capture_failed', error)
}

/** Electron prefixes errors thrown in the main process with the channel name. */
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?/

/** The message of an error, without the prefix Electron adds to errors from the main process. */
export function ipcErrorMessage(error: unknown): string {
  const raw = errorMessage(error) ?? (typeof error === 'string' ? error : '')
  return raw.replace(IPC_ERROR_PREFIX, '').trim()
}

/** A recording that could not be turned into text: names the cause so the user knows what to change. */
export function normalizeTranscriptionError(error: unknown) {
  const cause = ipcErrorMessage(error)
  return knownAppError(
    { code: 'voice_transcription_failed', message: cause ? `Dictation failed: ${cause}` : 'Dictation failed. Check the dictation model under Settings, Speech, then try again.' },
    { category: 'unavailable', retryable: true }
  )
}
