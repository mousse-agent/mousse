import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { requestOpenAiSpeech } from '../src/mms/providers/providerSpeech'
import { providerTtsFormat, providerTtsMaxChars } from '../src/shared/readAloud'

const AUDIO = new Uint8Array([1, 2, 3, 4])

function recordingFetch(response: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return response()
  }) as typeof fetch
  return { calls, fetchImpl }
}

describe('requestOpenAiSpeech', () => {
  it('throws with the status and a short body snippet, never the key', async () => {
    const { fetchImpl } = recordingFetch(() => new Response(`{"error":{"message":"${'bad '.repeat(200)}"}}`, { status: 401 }))
    const error = await requestOpenAiSpeech({
      baseUrl: 'https://a.test',
      apiKey: 'sk-secret-key',
      model: 'm',
      voice: 'v',
      text: 't',
      providerLabel: 'Example',
      fetchImpl
    }).catch((cause: Error) => cause)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('HTTP 401')
    expect(message).toContain('Example')
    expect(message).not.toContain('sk-secret-key')
    expect(message.length).toBeLessThan(320)
  })
})

describe('ProviderAuthService.synthesizeSpeech', () => {
  async function withService(run: (service: ProviderAuthService) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-read-aloud-provider-'))
    const service = new ProviderAuthService(join(dir, 'auth.json'))
    try {
      await run(service)
    } finally {
      service.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('uses the provider base URL, API key, and voice', async () => {
    await withService(async (service) => {
      const baseUrl = service.models.getModels('openai')[0]!.baseUrl
      await service.setApiKey('openai', 'sk-openai-test')
      const { calls, fetchImpl } = recordingFetch(() => new Response(AUDIO, { headers: { 'content-type': 'audio/mpeg' } }))
      const result = await service.synthesizeSpeech({ providerId: 'openai', modelId: 'gpt-4o-mini-tts', text: 'Hi' }, fetchImpl)
      expect(calls[0]!.url).toBe(`${baseUrl.replace(/\/+$/, '')}/audio/speech`)
      expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer sk-openai-test')
      expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ model: 'gpt-4o-mini-tts', voice: 'alloy', input: 'Hi' })
      expect(result.audio.byteLength).toBe(AUDIO.byteLength)
    })
  })

  it('requests wav through ProviderAuthService for Groq Orpheus and caps its chunks at 200 characters', async () => {
    expect(providerTtsFormat('groq', 'canopylabs/orpheus-v1-english')).toBe('wav')
    expect(providerTtsMaxChars('groq', 'canopylabs/orpheus-v1-english')).toBe(200)
    expect(providerTtsFormat('openai', 'gpt-4o-mini-tts')).toBe('mp3')
    expect(providerTtsMaxChars('openai', 'gpt-4o-mini-tts')).toBe(4096)

    await withService(async (service) => {
      await service.setApiKey('groq', 'gsk-groq-test')
      const { calls, fetchImpl } = recordingFetch(() => new Response(AUDIO))
      const result = await service.synthesizeSpeech(
        { providerId: 'groq', modelId: 'canopylabs/orpheus-v1-english', text: '[cheerful] Hello!' },
        fetchImpl
      )
      expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
        model: 'canopylabs/orpheus-v1-english',
        voice: 'troy',
        response_format: 'wav',
        input: '[cheerful] Hello!'
      })
      expect(result.mimeType).toBe('audio/wav')
    })
  })

  it('requires a stored credential', async () => {
    await withService(async (service) => {
      const saved = process.env.OPENAI_API_KEY
      delete process.env.OPENAI_API_KEY
      try {
        const { fetchImpl } = recordingFetch(() => new Response(AUDIO))
        await expect(service.synthesizeSpeech({ providerId: 'openai', modelId: 'tts-1', text: 'Hi' }, fetchImpl)).rejects.toThrow(/not signed in/)
      } finally {
        if (saved !== undefined) process.env.OPENAI_API_KEY = saved
      }
    })
  })
})
