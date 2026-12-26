import type { CoherePromptStyle } from '../../shared/dictation'
import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import type { ModelFileRequest, ModelFileResponse } from '../speechModels/workerSupport'
import type { NativeHearRequest, NativeHearResponse, NativeStopRequest } from './nativeListening'
import type { SpeechGateOutcome } from './speechGate'

/**
 * Messages from the page to a local speech-to-text worker. `init` comes first and names the model
 * the worker serves; a worker never switches models. `warm` loads the model ahead of the first
 * `transcribe` and is answered with an empty `result`. `vocabulary` is the user's list of terms,
 * which models that can use it apply to the transcript. `language` and `cohereStyle` are
 * optional; models that cannot use them ignore them.
 */
export type LocalSttWorkerRequest =
  /** `native`: the page answers the worker's requests for the native speech engine. */
  | { type: 'init'; modelId: string; native?: boolean }
  | { type: 'warm'; id: number }
  | {
      type: 'transcribe'
      id: number
      samples: Float32Array
      vocabulary: readonly DictationVocabularyTerm[]
      /** Spoken language (ISO code); missing or `null` lets a model that can detect it do so. */
      language?: string | null
      /** Cohere Transcribe only: keep fillers and repetitions (`verbatim`) or drop them (`clean`). */
      cohereStyle?: CoherePromptStyle
    }
  /** Nobody wants the text of transcription `id` any more. It is still answered, with an error unless it was done. */
  | { type: 'cancel'; id: number }
  | ModelFileResponse
  | NativeHearResponse

/** Messages from a local speech-to-text worker to the page. A transcription's `result` says what the speech gate decided. */
export type LocalSttWorkerEvent =
  | ModelFileRequest
  | NativeHearRequest
  | NativeStopRequest
  | { type: 'result'; id: number; text: string; gate?: SpeechGateOutcome }
  | { type: 'error'; id: number; message: string }
