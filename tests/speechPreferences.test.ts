import { describe, expect, it } from 'vitest'
import { KOKORO_82M, providerTtsVoice, providerTtsVoices, resolveProviderTtsVoice } from '../src/shared/readAloud'
import {
  DEFAULT_SPEECH_PREFERENCES,
  dictationPostProcessOptions,
  parseSpeechPreferences,
  readAloudVoiceKey,
  voiceFor
} from '../src/renderer/speech/speechPreferences'

const local = { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' } as const
const openai = { source: 'provider', providerId: 'openai', modelId: 'gpt-4o-mini-tts', label: 'GPT-4o mini TTS' } as const

describe('dictationPostProcessOptions', () => {
  const vocabulary = [{ term: 'Mousse', soundsLike: ['moose'] }]
  it('removes fillers only when clean-up is on and the language is English or detected', () => {
    const options = (dictationLanguage: string, dictationCleanUp: boolean) =>
      dictationPostProcessOptions({ vocabulary, dictationLanguage, dictationCleanUp })
    expect(options('auto', true)).toEqual({ vocabulary, stripFillers: true })
    expect(options('en', true)).toEqual({ vocabulary, stripFillers: true })
    // "er" may be a real word in a language the user picked.
    expect(options('de', true)).toEqual({ vocabulary, stripFillers: false })
    expect(options('ja', true).stripFillers).toBe(false)
    expect(options('en', false).stripFillers).toBe(false)
  })
})

describe('parseSpeechPreferences', () => {
  it('fills in defaults for missing or malformed values', () => {
    expect(parseSpeechPreferences(null)).toEqual(DEFAULT_SPEECH_PREFERENCES)
    expect(parseSpeechPreferences({ speed: 9, voices: { a: 3, b: 'x' }, reduceNoise: 'no', isolateVoice: 'off', serveRemoteSpeech: 'yes', readAloudNode: '   ', dictationNode: 12, dictationLanguage: 'xx', dictationCleanUp: 'no' })).toEqual({
      speed: 1,
      voices: { b: 'x' },
      reduceNoise: true,
      isolateVoice: true,
      dictationReduceNoise: false,
      dictationIsolateVoice: false,
      vocabulary: [],
      dictationLanguage: 'auto',
      dictationCleanUp: true,
      serveRemoteSpeech: true,
      readAloudNode: null,
      dictationNode: null
    })
  })

  it('keeps supported values', () => {
    expect(
      parseSpeechPreferences({
        speed: 1.5,
        voices: { 'local:kokoro-82m': 'bm_george' },
        reduceNoise: false,
        isolateVoice: false,
        dictationReduceNoise: true,
        dictationIsolateVoice: true,
        dictationLanguage: 'de',
        dictationCleanUp: false,
        serveRemoteSpeech: false,
        readAloudNode: 'node_tts_1',
        dictationNode: 'node_stt_2'
      })
    ).toEqual({
      speed: 1.5,
      voices: { 'local:kokoro-82m': 'bm_george' },
      reduceNoise: false,
      isolateVoice: false,
      dictationReduceNoise: true,
      dictationIsolateVoice: true,
      vocabulary: [],
      dictationLanguage: 'de',
      dictationCleanUp: false,
      serveRemoteSpeech: false,
      readAloudNode: 'node_tts_1',
      dictationNode: 'node_stt_2'
    })
  })

  it('keeps the vocabulary, cleaned up', () => {
    const parsed = parseSpeechPreferences({ vocabulary: ['OpenCode', { term: ' Mousse ', soundsLike: ['moose', 'Moose', 'Mousse'] }, { term: 'opencode', soundsLike: ['open code'] }, 7, { term: '' }] })
    expect(parsed.vocabulary).toEqual([
      { term: 'OpenCode', soundsLike: ['open code'] },
      { term: 'Mousse', soundsLike: ['moose'] }
    ])
  })
})

describe('voiceFor', () => {
  it('uses the saved voice of each model and falls back to the default', () => {
    const preferences = parseSpeechPreferences({
      voices: { [readAloudVoiceKey(local)]: 'bm_george', [readAloudVoiceKey(openai)]: 'nope' }
    })
    expect(voiceFor(preferences, local)).toBe('bm_george')
    expect(voiceFor(preferences, openai)).toBe('alloy')
    expect(voiceFor(DEFAULT_SPEECH_PREFERENCES, local)).toBe(KOKORO_82M.defaultVoice)
  })
})

describe('voices', () => {
  it('ships a verified file for every Kokoro voice', () => {
    const paths = new Set(KOKORO_82M.files.map((file) => file.path))
    for (const voice of KOKORO_82M.voices) expect(paths).toContain(`voices/${voice.id}.bin`)
    // Only the default voice is needed for the model to count as downloaded.
    const required = KOKORO_82M.files.filter((file) => file.path.startsWith('voices/') && !file.optional)
    expect(required.map((file) => file.path)).toEqual([`voices/${KOKORO_82M.defaultVoice}.bin`])
  })

  it('lists provider voices per model and keeps the old defaults', () => {
    expect(providerTtsVoices('openai', 'gpt-4o-mini-tts')).toContain('marin')
    expect(providerTtsVoices('openai', 'tts-1')).not.toContain('marin')
    expect(providerTtsVoice('groq', 'playai-tts')).toBe('Fritz-PlayAI')
    expect(providerTtsVoice('groq', 'playai-tts-arabic')).toBe('Ahmad-PlayAI')
    expect(providerTtsVoice('groq', 'canopylabs/orpheus-v1-english')).toBe('troy')
    expect(providerTtsVoices('anthropic', 'tts-1')).toEqual([])
    expect(resolveProviderTtsVoice('groq', 'canopylabs/orpheus-v1-english', 'diana')).toBe('diana')
  })
})
