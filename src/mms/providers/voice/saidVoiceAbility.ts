import { LISTENS, PROVIDER_TTS_MAX_CHARS, speaks, type VoiceAbility } from '../../../shared/voiceModels'

/** The most voices kept of one model, and the longest voice name. */
const MAX_VOICES = 1000
const MAX_VOICE_CHARS = 128

type Row = Record<string, unknown>

const record = (value: unknown): Row => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** Voice names as servers list them: plain names, or objects with an id or a name. */
export function voiceNames(value: unknown): string[] {
  const names = list(value).map((entry) => (typeof entry === 'string' ? entry : (record(entry).id ?? record(entry).voice_id ?? record(entry).name)))
  return [...new Set(names.filter((name): name is string => typeof name === 'string' && name.trim() !== '' && name.length <= MAX_VOICE_CHARS))].slice(0, MAX_VOICES)
}

/** Kinds in `output_modalities`, each a name or an object with a `type`. */
const kinds = (value: unknown): string[] => list(value).flatMap((entry) => (typeof entry === 'string' ? [entry] : typeof record(entry).type === 'string' ? [record(entry).type as string] : []))

function speaking(row: Row): VoiceAbility {
  const speech = list(row.output_modalities).map(record).find((entry) => entry.type === 'speech')
  const parameters = record(speech?.supported_parameters)
  const formats = list(record(parameters.response_format).values)
  // The window plays files; a model that gives only raw sound does not say how fast to play it.
  if (formats.length > 0 && !formats.includes('mp3') && !formats.includes('wav')) return {}
  const limit = list(row.input_modalities).map(record).find((entry) => entry.type === 'text')?.max_characters
  const voices = [record(parameters.voice).values, row.supported_voices, row.voices].map(voiceNames).find((names) => names.length > 0) ?? []
  return speaks(voices, {
    maxChars: typeof limit === 'number' && limit >= 1 ? Math.min(Math.floor(limit), PROVIDER_TTS_MAX_CHARS) : PROVIDER_TTS_MAX_CHARS,
    format: formats.length > 0 && !formats.includes('mp3') ? 'wav' : 'mp3'
  })
}

/**
 * What a row of a server's model list says the model does with voice: OpenRouter's `output_modalities` (also under
 * `architecture`), or the task or type other servers give. Empty for a row that says the model does something else;
 * undefined for a row that says nothing Mousse knows.
 */
export function saidVoiceAbility(value: unknown): VoiceAbility | undefined {
  const row = record(value)
  const outputs = [row.output_modalities, record(row.architecture).output_modalities].map(kinds).find((names) => names.length > 0)
  if (outputs) return { ...(outputs.includes('transcription') ? LISTENS : {}), ...(outputs.includes('speech') ? speaking(row) : {}) }
  for (const said of [row.task, row.type]) {
    if (typeof said !== 'string') continue
    const task = said.toLowerCase().replaceAll('_', '-')
    if (/^(automatic-speech-recognition|speech-to-text|transcriptions?|transcribe|stt|asr)$/.test(task)) return LISTENS
    if (/^(text-to-speech|speech|tts)$/.test(task)) return speaking(row)
    if (/^(chat|llm|vlm|completion|language|text-generation|image|image-generation|embeddings?|feature-extraction|rerank(er)?|moderation|video)$/.test(task)) return {}
  }
  return undefined
}
