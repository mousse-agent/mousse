import { LISTENS, PROVIDER_TTS_MAX_CHARS, speaks, voiceAbilityByName, type VoiceAbility, type VoiceName } from '../../../shared/voiceModels'

/** The most voices kept of one model, and the longest voice name. */
const MAX_VOICES = 1000
const MAX_VOICE_CHARS = 128

type Row = Record<string, unknown>

const record = (value: unknown): Row => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const usableName = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_VOICE_CHARS

/** Voice names as servers list them: plain names, or objects with an id, a readable name, or both. */
export function voiceNames(value: unknown): VoiceName[] {
  const voices = new Map<string, VoiceName>()
  for (const entry of list(value)) {
    const { id, voice_id, name } = record(entry)
    const asked = typeof entry === 'string' ? entry : (id ?? voice_id ?? name)
    if (!usableName(asked) || voices.has(asked)) continue
    voices.set(asked, usableName(name) && name !== asked ? { id: asked, name } : asked)
  }
  return [...voices.values()].slice(0, MAX_VOICES)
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
  const modalities = (side: 'input_modalities' | 'output_modalities'): string[] | undefined => [row[side], record(row.architecture)[side]].map(kinds).find((names) => names.length > 0)
  const outputs = modalities('output_modalities')
  if (outputs) {
    const inputs = modalities('input_modalities') ?? []
    // Sound in and text out, or the other way round, also describes a chat model, so there a well-known name decides.
    const named = typeof row.id === 'string' ? voiceAbilityByName(row.id) : undefined
    const listens = outputs.includes('transcription') || (named?.listen && inputs.includes('audio') && outputs.includes('text'))
    const talks = outputs.includes('speech') || (named?.speak && inputs.includes('text') && outputs.includes('audio'))
    return { ...(listens ? LISTENS : {}), ...(talks ? speaking(row) : {}) }
  }
  for (const said of [row.task, row.type]) {
    if (typeof said !== 'string') continue
    const task = said.toLowerCase().replaceAll('_', '-')
    if (/^(automatic-speech-recognition|speech-to-text|transcriptions?|transcribe|stt|asr)$/.test(task)) return LISTENS
    if (/^(text-to-speech|speech|tts)$/.test(task)) return speaking(row)
    if (/^(chat|llm|vlm|completion|language|text-generation|image|image-generation|embeddings?|feature-extraction|rerank(er)?|moderation|video)$/.test(task)) return {}
  }
  return undefined
}
