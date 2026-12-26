import type { DictationSelection } from '../../shared/dictation'
import { currentSpeechPreferences, dictationPostProcessOptions } from '../speech/speechPreferences'
import type { DictationRoute } from '../speech/speechRoute'
import { listen } from './listen'
import type { LiveWords } from './liveWords'
import { postProcessTranscript } from './postProcess'

/**
 * The finished transcript after this computer's clean-up: credits, fillers (when on) and
 * vocabulary. A computer that transcribes for another one cleans up too, but knows only its own names, and not whether
 * this one leaves fillers out. `names` false: somebody else's words, written without this person's vocabulary.
 */
export function postProcessDictation(text: string, route: DictationRoute | null, names = true): string {
  const preferences = currentSpeechPreferences()
  const model = route?.source === 'remote' ? preferences.remoteModels[route.node]?.dictation?.model : route
  return postProcessTranscript(text, { ...dictationPostProcessOptions(preferences, model), ...(names ? {} : { vocabulary: [] }) })
}

/** The words so far with the same clean-up, so they do not change once more when the recording ends. */
export function postProcessWords(words: LiveWords | null, route: DictationRoute, names = true): LiveWords | null {
  if (!words) return null
  const text = postProcessDictation(words.settled + words.open, route, names)
  const settled = postProcessDictation(words.settled, route, names)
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
