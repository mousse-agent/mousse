/**
 * PR 5a-1: speech and usage go through the profile's `providerAccess`. A provider removed from the
 * profile is refused there before any request, whatever key is still found for it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { createProviderAccess, type ProviderAccess } from '../src/mms/providers/providerAccess'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'

const REMOVED_TEXT = 'OpenAI was removed from this profile. Add it again in Settings → Providers.'

let dir: string
let auth: ProviderAuthService
const fetchSpy = vi.fn(async (_url: unknown, _init?: unknown) => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mousse-removed-speech-'))
  // Every request a shared call would make lands here: nothing reaches a provider.
  vi.stubGlobal('fetch', fetchSpy)
  auth = new ProviderAuthService(join(dir, 'auth.json'))
  await auth.setApiKey('openai', 'fixture-openai-key')
  await auth.setApiKey('opencode-go', 'fixture-go-key')
  fetchSpy.mockClear()
})

afterEach(() => {
  auth.stop()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** A profile's access over its credentials, with `removed` tombstoned in its instance map. */
function profileAccess(removed: string[]): { access: ProviderAccess; instances: ProviderInstanceService } {
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: {}, removed }), write: () => {} }, providerAuth: auth })
  return { access: createProviderAccess(auth, instances), instances }
}

const audio = { providerId: 'openai', modelId: 'whisper-1', audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm' }

describe('speech and usage on a provider removed from the profile', () => {
  it('refuses speech, transcription and usage text with the removed text, with no request and no shared call', async () => {
    const shared = {
      speech: vi.spyOn(auth, 'synthesizeSpeech'),
      transcription: vi.spyOn(auth, 'transcribeAudio'),
      usage: vi.spyOn(auth, 'getSubscriptionUsage')
    }
    const { access } = profileAccess(['pi:openai', 'pi:opencode-go'])
    await expect(access.synthesizeSpeech({ providerId: 'openai', modelId: 'gpt-4o-mini-tts', text: 'Hi' })).rejects.toMatchObject({ code: 'provider_removed', message: REMOVED_TEXT })
    await expect(access.transcribeAudio(audio)).rejects.toMatchObject({ code: 'provider_removed', message: REMOVED_TEXT })
    await expect(access.subscriptionUsage('opencode-go')).rejects.toMatchObject({ code: 'provider_removed', message: 'OpenCode Go was removed from this profile. Add it again in Settings → Providers.' })
    expect(shared.speech).not.toHaveBeenCalled()
    expect(shared.transcription).not.toHaveBeenCalled()
    expect(shared.usage).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('leaves removed providers out of the usage list without reading their usage', async () => {
    const { access } = profileAccess(['pi:openai', 'pi:opencode-go'])
    const usage = await access.usage()
    expect(usage.providers.map((provider) => provider.id)).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('a profile without the tombstone uses its key', async () => {
    const { access } = profileAccess([])
    const speech = await access.synthesizeSpeech({ providerId: 'openai', modelId: 'gpt-4o-mini-tts', text: 'Hi' })
    expect(speech.audio.byteLength).toBe(3)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const usage = await access.usage()
    expect(usage.providers.map((provider) => provider.id).sort()).toEqual(['openai', 'opencode-go'])
    // OpenCode Go's usage reader asked its endpoint (here the recorder).
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(1)
  })

  it('the protocol methods go through the profile access: a stored speech choice naming a removed provider fails with the same text', async () => {
    const { access } = profileAccess(['pi:openai'])
    const context = {
      mms: {
        providerAccess: access,
        providerAuth: auth,
        claudeSubscription: { status: async () => undefined, configured: () => false },
        worktrees: { getRepoRoot: () => dir }
      },
      globalSequence: () => 0
    } as unknown as HandlerContext
    const speech = vi.spyOn(auth, 'synthesizeSpeech')
    await expect(dispatchMethod(context, 'providers.synthesizeSpeech', { providerId: 'openai', modelId: 'gpt-4o-mini-tts', text: 'Hi' })).rejects.toMatchObject({ message: REMOVED_TEXT })
    await expect(dispatchMethod(context, 'providers.transcribeAudio', { providerId: 'openai', modelId: 'whisper-1', mimeType: 'audio/webm', audioBase64: Buffer.from([1, 2, 3]).toString('base64') })).rejects.toMatchObject({ message: REMOVED_TEXT })
    await expect(dispatchMethod(context, 'providers.getSubscriptionUsage', { providerId: 'openai' })).rejects.toMatchObject({ message: REMOVED_TEXT })
    const usage = await dispatchMethod(context, 'providers.getUsage', {}) as { providers: Array<{ id: string }> }
    expect(usage.providers.map((provider) => provider.id)).toEqual(['opencode-go'])
    expect(speech).not.toHaveBeenCalled()
    expect(fetchSpy.mock.calls.every(([url]) => !String(url).includes('openai'))).toBe(true)
  })
})

it('keeps speech keys local to the profile and never replaces, removes or falls back to the chat key', async () => {
  const { access } = profileAccess(['pi:openai'])
  const providerId = 'speech-openai'
  const request = { ...audio, providerId, modelId: 'gpt-transcribe' }
  const setKey = (apiKey: string | null, clientType = 'gui', id = providerId, replace = false) =>
    dispatchMethod({ mms: { providerAuth: auth }, connection: { clientType } } as unknown as HandlerContext,
      'providers.setSpeechKey', { providerId: id, apiKey, replace })
  const before = auth.credentials.get('openai')
  await expect(setKey(null, 'gui', 'openai')).rejects.toThrow()
  await expect(setKey('fixture', 'bridge')).rejects.toThrow()
  await setKey('fixture-one')
  await setKey('fixture-two', 'gui', providerId, true)
  // A stale Connect form in another window must leave the replacement intact.
  await expect(setKey('stale-create')).rejects.toMatchObject({ code: 'speech_key_conflict' })
  const send = async (_url: unknown, init?: unknown) => {
    expect(new Headers((init as RequestInit).headers).get('authorization')).toBe('Bearer fixture-two')
    return Response.json({ text: 'Hello' })
  }
  fetchSpy.mockImplementationOnce(send)
  expect(await access.transcribeAudio(request)).toEqual({ text: 'Hello' })
  const reopened = new ProviderAuthService(join(dir, 'auth.json'))
  const other = new ProviderAuthService(join(dir, 'other', 'auth.json'))
  try {
    expect(reopened.voiceModels([]).map((m) => m.providerId)).toEqual([providerId])
    expect(other.voiceModels([])).toEqual([])
    expect(reopened.credentials.listProviderIds()).not.toContain(providerId)
  } finally {
    reopened.stop()
    other.stop()
  }
  await setKey(null)
  expect(auth.voiceModels([])).toEqual([])
  await expect(access.transcribeAudio(request)).rejects.toThrow(/reconnect/i)
  expect(auth.credentials.get('openai')).toEqual(before)
})

/** ElevenLabs as its documentation describes the two reads: the allowance, and credits per product and day. */
const elevenLabs = (allowance: object, rows: unknown[][]) => async (url: unknown, init?: unknown) => {
  const { headers, redirect } = init as RequestInit
  if (new Headers(headers).get('xi-api-key') !== 'fixture-speech' || redirect !== 'error') return new Response(null, { status: 401 })
  return String(url).endsWith('/v1/user/subscription')
    ? Response.json(allowance)
    : Response.json({ columns: ['timestamp', 'product_type', 'usage'], column_types: ['DateTime', 'String', 'Float'], column_units: [null, null, 'credits'], rows })
}

it('reads a speech key’s allowance and days, keeps what its permissions allow, and never repeats the reply', async () => {
  const id = 'speech-elevenlabs'
  await auth.setSpeechKey(id, 'fixture-speech')
  const { access } = profileAccess([])
  expect(access.usageSlots().map((slot) => slot.id)).toContain(id)
  expect(auth.getConfiguredProviders().map((provider) => provider.id)).not.toContain(id)
  const today = new Date().toISOString().slice(0, 10)
  fetchSpy.mockImplementation(elevenLabs(
    { character_count: 110, character_limit: 100, next_character_count_reset_unix: 1800000000, private: 'fixture-speech' },
    [[`${today} 00:00:00`, 'text_to_speech', 45], [`${today} 00:00:00`, 'speech_to_text', 5]]
  ))
  const usage = (await access.usageFor(id))?.apiUsage
  expect(usage?.readings).toMatchObject([{ used: 110, limit: 100, left: -10, resetsAt: '2027-01-15T08:00:00.000Z' }])
  expect(usage?.history).toHaveLength(30)
  expect(usage?.history?.at(-1)).toEqual({ at: Date.parse(`${today}T00:00:00Z`), used: 50 })
  expect(usage?.history?.at(-2)?.used).toBe(0)
  expect(JSON.stringify(usage)).not.toContain('fixture-speech')
  // A reply whose columns are not what is documented draws nothing rather than something wrong.
  fetchSpy.mockImplementation(elevenLabs({ character_count: 1, character_limit: 100 }, [['someday', 'text_to_speech', 45]]))
  expect((await access.usageFor(id))?.apiUsage?.history).toBeUndefined()

  fetchSpy.mockImplementation(async () => Response.json({ detail: { status: 'missing_permissions' } }, { status: 401 }))
  const restricted = await access.usageFor(id)
  expect(restricted?.status).toBe('available')
  expect(restricted?.apiUsage?.counter).toBeUndefined()
  expect(restricted?.apiUsage?.readings[0]!.note).toMatch(/permission/)
  fetchSpy.mockImplementation(async () => Response.json({ detail: { status: 'invalid_api_key' } }, { status: 401 }))
  expect(await access.usageFor(id)).toMatchObject({ status: 'error', problem: 'key_rejected' })
  await auth.setSpeechKey(id, null)
  expect(await access.usageFor(id)).toBeUndefined()
})

it('tracks a team’s spend across restarts: a top-up is no spending, and another key starts over', async () => {
  const id = 'speech-vercel'
  await auth.setSpeechKey(id, 'fixture-first')
  fetchSpy.mockImplementationOnce(async () => Response.json({ balance: '9', total_used: '1' }))
  const first = (await profileAccess([]).access.usageFor(id))?.apiUsage?.tracking
  expect(first?.used).toBe(0)
  auth.stop()
  auth = new ProviderAuthService(join(dir, 'auth.json'))
  const { access } = profileAccess([])
  fetchSpy.mockImplementation(async () => Response.json({ balance: '28', total_used: '2' }))
  const { apiUsage } = (await access.usageFor(id))!
  expect(apiUsage).toMatchObject({ counter: { scope: 'Team', used: 2 }, tracking: { start: first!.start, used: 1 }, readings: [{ left: 28 }] })
  await auth.setSpeechKey(id, 'fixture-other', true)
  expect((await access.usageFor(id))?.apiUsage?.tracking?.used).toBe(0)
})

it.each([
  ['speech-elevenlabs', 'the credits in the reply’s header', () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg', 'character-cost': '12' } }), { since: 12 }],
  ['speech-vercel', 'the charge in the gateway’s metadata', () => Response.json({ audio: 'AQ==', providerMetadata: { gateway: { cost: '0.002', gatewayCost: '0.003' } } }), { since: 0.003 }],
  ['speech-openrouter', 'nothing, and says so, when the reply is only sound', () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } }), { since: 0, unpriced: true }]
] as const)('%s: a spoken reply counts %s as Mousse’s own use', async (id, _what, reply, mousse) => {
  const shared = id === 'speech-vercel'
  auth.chatTokens = () => []
  if (shared) await auth.setApiKey('vercel-ai-gateway', 'fixture-speech')
  const card = shared ? 'vercel-ai-gateway' : id
  await auth.setSpeechKey(id, 'fixture-speech')
  const { access } = profileAccess([])
  const usageReply = async (url: unknown) => (/credits$/.test(String(url))
    ? Response.json(id === 'speech-vercel' ? { balance: '9', total_used: '1' } : { data: { total_credits: 10, total_usage: 1 } })
    : /key$/.test(String(url)) ? Response.json({ data: { usage: 1, limit: null } }) : Response.json({ character_count: 5, character_limit: 100 }))
  fetchSpy.mockImplementation(usageReply)
  expect((await access.usageFor(card))?.apiUsage?.mousse?.since).toBe(0)
  fetchSpy.mockImplementation(async () => reply())
  const model = auth.voiceModels([]).find((entry) => entry.providerId === id && entry.can.speak)!
  expect((await access.synthesizeSpeech({ providerId: id, modelId: model.modelId, text: 'Hi' })).audio.byteLength).toBe(1)
  fetchSpy.mockImplementation(usageReply)
  await vi.waitFor(async () => expect((await access.usageFor(card))?.apiUsage?.mousse).toMatchObject(mousse))
  if (shared) {
    await auth.setApiKey(card, 'fixture-replacement')
    expect((await access.usageFor(id))?.apiUsage?.mousse).toMatchObject({ ...mousse, days: [{ used: 0.003 }] })
    expect((await access.usageFor(card))?.apiUsage?.mousse?.days).toEqual([])
  }
})

it('a speech key that is also the provider’s chat key is one entry, and its calls count there', async () => {
  auth.chatTokens = () => []
  await auth.setApiKey('openrouter', 'fixture-same')
  await auth.setSpeechKey('speech-openrouter', 'fixture-same')
  const { access } = profileAccess([])
  const ids = () => access.usageSlots().map((slot) => slot.id).filter((id) => id.includes('openrouter'))
  expect(ids()).toEqual(['openrouter'])
  const model = auth.voiceModels([]).find((entry) => entry.providerId === 'speech-openrouter' && entry.can.speak)!
  const usageReply = async (url: unknown) => Response.json({ data: String(url).endsWith('credits') ? { total_credits: 10, total_usage: 1 } : { usage: 1, limit: null } })
  fetchSpy.mockImplementation(async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } }))
  await access.synthesizeSpeech({ providerId: 'speech-openrouter', modelId: model.modelId, text: 'Hi' })
  fetchSpy.mockImplementation(usageReply)
  await vi.waitFor(async () => expect((await access.usageFor('openrouter'))?.apiUsage?.mousse?.unpriced).toBe(true))
  await auth.setApiKey('openrouter', 'fixture-replacement')
  expect((await access.usageFor('speech-openrouter'))?.apiUsage?.mousse?.unpriced).toBe(true)
  expect((await access.usageFor('openrouter'))?.apiUsage?.mousse?.unpriced).toBeUndefined()
  // Another key is another count, so it is listed on its own.
  await auth.setSpeechKey('speech-openrouter', 'fixture-other', true)
  expect(ids()).toEqual(['openrouter', 'speech-openrouter'])
})
