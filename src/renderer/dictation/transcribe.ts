import type { DictationSelection } from '../../shared/dictation'
import { currentSpeechPreferences, dictationPostProcessOptions } from '../speech/speechPreferences'
import { transcribeOnRemoteComputer } from '../speech/remoteSpeechClient'
import { listen } from './listen'
import type { LiveWords } from './liveWords'
import { postProcessTranscript } from './postProcess'

/**
 * The finished transcript after this computer's clean-up: credits, fillers (when on) and
 * vocabulary. A computer that transcribes for another one cleans up too, by its own settings.
 */
export function postProcessDictation(text: string, selection: DictationSelection | null): string {
  return postProcessTranscript(text, dictationPostProcessOptions(currentSpeechPreferences(), selection))
}

/** The words so far with the same clean-up, so they do not change once more when the recording ends. */
export function postProcessWords(words: LiveWords | null, selection: DictationSelection): LiveWords | null {
  if (!words) return null
  const text = postProcessDictation(words.settled + words.open, selection)
  const settled = postProcessDictation(words.settled, selection)
  // A term half settled is still open: its clean-up needs both halves.
  return text.startsWith(settled) ? { settled, open: text.slice(settled.length) } : { settled: '', open: text }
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
  const text = await listen(selection, recording, onPartial, signal)
  return postProcess ? postProcessDictation(text, selection) : text
}

/**
 * Turns a recording into text on the computer `node`, then cleans it up by the settings here too: that computer knows
 * only its own names, and does not know whether this one leaves fillers out.
 */
export async function transcribeThere(node: string, recording: Blob, options?: { signal?: AbortSignal }): Promise<string> {
  const text = await transcribeOnRemoteComputer(node, recording, options)
  const asked = currentSpeechPreferences().remoteModels[node]?.dictation?.model
  return postProcessTranscript(text, dictationPostProcessOptions(currentSpeechPreferences(), asked))
}
