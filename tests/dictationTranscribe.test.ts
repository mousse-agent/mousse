import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  transcribeWithLocalModel: vi.fn(),
  transcribeWithProvider: vi.fn(),
  preferences: { vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }], dictationLanguage: 'auto', dictationCleanUp: true }
}))
vi.mock('../src/renderer/dictation/localEngine', () => ({ transcribeWithLocalModel: mocks.transcribeWithLocalModel }))
vi.mock('../src/renderer/dictation/providerEngine', () => ({ transcribeWithProvider: mocks.transcribeWithProvider }))
vi.mock('../src/renderer/speech/speechPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/speech/speechPreferences')>()),
  currentSpeechPreferences: () => mocks.preferences
}))

const { transcribeRecording } = await import('../src/renderer/dictation/transcribe')
const LOCAL = { source: 'local', modelId: 'cohere-transcribe-2-nano', label: 'Cohere' } as const
const ENGLISH_ONLY = { source: 'local', modelId: 'parakeet-unified-en-0.6b', label: 'Parakeet Unified EN' } as const
const PROVIDER = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' } as const

beforeEach(() => {
  mocks.preferences.dictationLanguage = 'auto'
  mocks.preferences.dictationCleanUp = true
})

describe('a recording turned into text on this computer', () => {
  it('is cleaned up with this computer\'s preferences, for a local model and a provider alike', async () => {
    mocks.preferences.dictationLanguage = 'en'
    mocks.transcribeWithLocalModel.mockResolvedValue('Um, I love moose.')
    mocks.transcribeWithProvider.mockResolvedValue('Uh, moose works.')
    await expect(transcribeRecording(new Blob(['a']), LOCAL)).resolves.toBe('I love Mousse.')
    await expect(transcribeRecording(new Blob(['a']), PROVIDER)).resolves.toBe('Uh, Mousse works.')
    mocks.preferences.dictationLanguage = 'de'
    await expect(transcribeRecording(new Blob(['a']), ENGLISH_ONLY)).resolves.toBe('I love Mousse.')
  })

  it('leaves the text as the model wrote it when asked, for voice chat', async () => {
    mocks.transcribeWithProvider.mockResolvedValue('Please subscribe.')
    await expect(transcribeRecording(new Blob(['a']), PROVIDER, undefined, undefined, { postProcess: false })).resolves.toBe('Please subscribe.')
    await expect(transcribeRecording(new Blob(['a']), PROVIDER)).resolves.toBe('')
  })

  it('keeps English fillers when another language is chosen, or clean-up is off', async () => {
    mocks.transcribeWithLocalModel.mockResolvedValue('er sagt, moose')
    mocks.preferences.dictationLanguage = 'de'
    await expect(transcribeRecording(new Blob(['a']), LOCAL)).resolves.toBe('er sagt, Mousse')
    mocks.transcribeWithLocalModel.mockResolvedValue('um, okay')
    mocks.preferences.dictationLanguage = 'en'
    mocks.preferences.dictationCleanUp = false
    await expect(transcribeRecording(new Blob(['a']), LOCAL)).resolves.toBe('um, okay')
  })
})
