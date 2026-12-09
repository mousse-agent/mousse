import type { DictationSelection } from '../../shared/dictation'
import { currentSpeechPreferences, dictationPostProcessOptions } from '../speech/speechPreferences'
import { transcribeWithLocalModel } from './localEngine'
import { postProcessTranscript } from './postProcess'
import { transcribeWithProvider } from './providerEngine'

/**
 * The finished transcript after this computer's clean-up: credits, fillers (when on) and
 * vocabulary. Runs once per dictation, on the computer that transcribed it: here for a recording
 * or a live capture, and on the serving computer for dictation sent to another computer.
 */
export function postProcessDictation(text: string, selection: DictationSelection | null): string {
  return postProcessTranscript(text, dictationPostProcessOptions(currentSpeechPreferences(), selection))
}

/**
 * Turns a recording into cleaned-up text with the model the user picked for dictation. Local models
 * report the raw text so far through `onPartial` as they go; provider models answer once. Aborting
 * `signal` stops a local transcription between segments; a provider request already sent runs to its end.
 * `postProcess: false` returns the model's text as is, for voice chat, whose turns are not dictation.
 */
export async function transcribeRecording(
  recording: Blob,
  selection: DictationSelection,
  onPartial?: (text: string) => void,
  signal?: AbortSignal,
  { postProcess = true }: { postProcess?: boolean } = {}
): Promise<string> {
  signal?.throwIfAborted()
  const text =
    selection.source === 'local'
      ? await transcribeWithLocalModel(selection.modelId, recording, onPartial, signal)
      : await transcribeWithProvider(selection.providerId, selection.modelId, recording)
  return postProcess ? postProcessDictation(text, selection) : text
}
