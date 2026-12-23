import { createAssistantMessageEventStream, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_MODEL: Model<'anthropic-messages'> = {
  id: 'claude-sonnet-4-6',
  name: 'Claude Sonnet 4.6',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 1_000_000,
  maxTokens: 128_000
}

const TEST_CONTEXT = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] })

const replyMessage = (text: string): AssistantMessage => ({
  role: 'assistant',
  api: 'anthropic-messages',
  provider: 'anthropic',
  model: TEST_MODEL.id,
  content: [{ type: 'text', text }],
  stopReason: 'stop',
  timestamp: 0,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
})

function makeStream(text: string) {
  const s = createAssistantMessageEventStream()
  queueMicrotask(() => {
    const message = replyMessage(text)
    s.push({ type: 'done', reason: 'stop', message })
    s.end(message)
  })
  return s
}

class FakeApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

describe('deferred @anthropic-ai/sdk and pi-ai anthropic-messages imports', () => {
  let sdkLoads = 0
  let apiLoads = 0
  let constructedWith: Array<Record<string, unknown>> = []
  let modelsListImpl: () => AsyncIterable<{ id: string; display_name?: string }> | Promise<unknown>
  let streamSpy: ReturnType<typeof vi.fn>
  let streamSimpleSpy: ReturnType<typeof vi.fn>
  const savedEnvKey = process.env.ANTHROPIC_API_KEY

  beforeEach(() => {
    vi.resetModules()
    delete process.env.ANTHROPIC_API_KEY
    sdkLoads = 0
    apiLoads = 0
    constructedWith = []
    modelsListImpl = async function* () {
      yield { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }
    }
    streamSpy = vi.fn(() => makeStream('stream ok'))
    streamSimpleSpy = vi.fn(() => makeStream('simple ok'))

    vi.doMock('@anthropic-ai/sdk', () => {
      sdkLoads++
      class FakeAnthropic {
        static APIError = FakeApiError
        readonly options: Record<string, unknown>
        readonly models = {
          list: () => modelsListImpl()
        }
        constructor(options: Record<string, unknown>) {
          this.options = options
          constructedWith.push(options)
        }
      }
      return { default: FakeAnthropic }
    })

    vi.doMock('@earendil-works/pi-ai/api/anthropic-messages', () => {
      apiLoads++
      return {
        stream: streamSpy,
        streamSimple: streamSimpleSpy
      }
    })
  })

  afterEach(() => {
    vi.doUnmock('@anthropic-ai/sdk')
    vi.doUnmock('@earendil-works/pi-ai/api/anthropic-messages')
    vi.resetModules()
    if (savedEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = savedEnvKey
  })

  it('keeps both SDK and transport cold on import, offline registration, and non-API-key model fetches', async () => {
    const providerMod = await import('../src/mms/providers/claudeSdkProvider')
    await import('../src/mms/harness/claude/apiKey')
    expect(sdkLoads).toBe(0)
    expect(apiLoads).toBe(0)

    let registered: unknown
    const fakeModels = {
      getProvider: () => ({ getModels: () => [TEST_MODEL], auth: { type: 'api_key' } }),
      setProvider: (p: unknown) => {
        registered = p
      }
    }
    const fakeCreds = { read: vi.fn(async () => undefined) }

    await providerMod.registerClaudeSdkProvider(fakeModels as never, fakeCreds as never, { allowNetwork: false })
    expect(registered).toBeDefined()
    expect(await providerMod.fetchClaudeSdkModels(undefined)).toEqual([])
    expect(await providerMod.fetchClaudeSdkModels({ type: 'api_key', key: 'sk-ant-oat-sub' })).toEqual([])
    expect(sdkLoads).toBe(0)
    expect(apiLoads).toBe(0)
  })

  it('rejects subscription tokens and Bearer headers synchronously without loading SDK or transport', async () => {
    const { createClaudeSdkClient, createClaudeSdkProvider } = await import('../src/mms/providers/claudeSdkProvider')
    expect(() => createClaudeSdkClient({ apiKey: 'sk-ant-oat-secret' })).toThrow(/subscription credentials/)

    const provider = createClaudeSdkProvider([TEST_MODEL], { type: 'api_key' } as never)
    expect(() =>
      provider.stream(TEST_MODEL, TEST_CONTEXT, { headers: { Authorization: 'Bearer tok' } })
    ).toThrow(/Bearer credentials/)
    expect(() =>
      provider.streamSimple(TEST_MODEL, TEST_CONTEXT, { apiKey: 'sk-ant-ort-secret' })
    ).toThrow(/subscription credentials/)

    expect(sdkLoads).toBe(0)
    expect(apiLoads).toBe(0)
  })

  it('bypasses SDK load when client is injected and loads only the transport', async () => {
    const { createClaudeSdkProvider } = await import('../src/mms/providers/claudeSdkProvider')
    const provider = createClaudeSdkProvider([TEST_MODEL], { type: 'api_key' } as never)
    const injected = { custom: true }

    const s = provider.stream(TEST_MODEL, TEST_CONTEXT, {
      client: injected,
      headers: { Authorization: 'Bearer ignored-when-client-injected' }
    } as never)
    const message = await s.result()

    expect(message.content).toEqual([{ type: 'text', text: 'stream ok' }])
    expect(apiLoads).toBe(1)
    expect(sdkLoads).toBe(0)
    expect(streamSpy).toHaveBeenCalledWith(
      TEST_MODEL,
      TEST_CONTEXT,
      expect.objectContaining({ client: injected })
    )
  })

  it('loads SDK and transport lazily on API key stream and env-key streamSimple', async () => {
    const { createClaudeSdkProvider } = await import('../src/mms/providers/claudeSdkProvider')
    const provider = createClaudeSdkProvider([TEST_MODEL], { type: 'api_key' } as never)

    const toolChoice = { type: 'tool', name: 'read' } as const
    const s1 = provider.stream(TEST_MODEL, TEST_CONTEXT, { apiKey: 'sk-ant-api-1', toolChoice })
    expect((await s1.result()).content).toEqual([{ type: 'text', text: 'stream ok' }])
    expect(sdkLoads).toBe(1)
    expect(apiLoads).toBe(1)
    expect(streamSpy).toHaveBeenCalledWith(TEST_MODEL, TEST_CONTEXT, expect.objectContaining({ toolChoice }))
    expect(constructedWith[0]).toEqual({ apiKey: 'sk-ant-api-1', baseURL: 'https://api.anthropic.com' })

    process.env.ANTHROPIC_API_KEY = 'sk-ant-api-env'
    const s2 = provider.streamSimple(TEST_MODEL, TEST_CONTEXT, { toolChoice: 'none' })
    expect((await s2.result()).content).toEqual([{ type: 'text', text: 'simple ok' }])
    expect(constructedWith[1]).toEqual({ apiKey: 'sk-ant-api-env', baseURL: 'https://api.anthropic.com' })
    expect(streamSimpleSpy).toHaveBeenCalledWith(TEST_MODEL, TEST_CONTEXT, expect.objectContaining({ toolChoice: 'none' }))
  })

  it('returns an aborted stream on pre-aborted signal without loading SDK or transport', async () => {
    const { createClaudeSdkProvider } = await import('../src/mms/providers/claudeSdkProvider')
    const provider = createClaudeSdkProvider([TEST_MODEL], { type: 'api_key' } as never)
    const controller = new AbortController()
    controller.abort(new Error('stop'))

    const s = provider.stream(TEST_MODEL, TEST_CONTEXT, { apiKey: 'sk-ant-api-1', signal: controller.signal })
    const result = await s.result()

    expect(result.stopReason).toBe('aborted')
    expect(sdkLoads).toBe(0)
    expect(apiLoads).toBe(0)
  })

  it('does not start the transport when cancelled during loading', async () => {
    const { createClaudeSdkProvider } = await import('../src/mms/providers/claudeSdkProvider')
    const provider = createClaudeSdkProvider([TEST_MODEL], { type: 'api_key' } as never)
    const controller = new AbortController()
    const stream = provider.streamSimple(TEST_MODEL, TEST_CONTEXT, { apiKey: 'sk-ant-api-1', signal: controller.signal })
    controller.abort()
    expect((await stream.result()).stopReason).toBe('aborted')
    expect(streamSimpleSpy).not.toHaveBeenCalled()
    expect(constructedWith).toHaveLength(0)
  })

  it.each(['list models', 'check key'])('does not send a request when cancelled during SDK loading (%s)', async (operation) => {
    const { fetchClaudeSdkModels } = await import('../src/mms/providers/claudeSdkProvider')
    const { checkClaudeApiKey } = await import('../src/mms/harness/claude/apiKey')
    const controller = new AbortController()
    const list = vi.fn()
    modelsListImpl = list
    const request = operation === 'list models'
      ? fetchClaudeSdkModels({ type: 'api_key', key: 'sk-ant-api-1' }, undefined, controller.signal)
      : checkClaudeApiKey({ apiKey: 'sk-ant-api-1', baseUrl: 'https://proxy.example', signal: controller.signal })
    controller.abort(new Error('cancelled'))
    await expect(request).rejects.toThrow('cancelled')
    expect(sdkLoads).toBe(1)
    expect(list).not.toHaveBeenCalled()
  })

  it('defers SDK load in checkClaudeApiKey, preserves client options, abort, and 401/403 APIError mapping', async () => {
    const { checkClaudeApiKey } = await import('../src/mms/harness/claude/apiKey')

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(
      checkClaudeApiKey({ apiKey: 'sk-ant-api-1', baseUrl: 'https://api.anthropic.com', signal: aborted.signal })
    ).rejects.toThrow('cancelled')
    expect(sdkLoads).toBe(0)

    expect(await checkClaudeApiKey({ apiKey: 'sk-ant-api-1', baseUrl: 'https://proxy.example' })).toBe('accepted')
    expect(sdkLoads).toBe(1)
    expect(constructedWith[0]).toEqual({
      apiKey: 'sk-ant-api-1',
      authToken: null,
      baseURL: 'https://proxy.example',
      maxRetries: 0,
      timeout: 15_000,
      defaultHeaders: { authorization: null, 'x-api-key': 'sk-ant-api-1' }
    })

    modelsListImpl = () => Promise.reject(new FakeApiError(401, 'unauthorized'))
    expect(await checkClaudeApiKey({ apiKey: 'sk-ant-api-bad', baseUrl: 'https://api.anthropic.com' })).toBe('refused')

    modelsListImpl = () => Promise.reject(new FakeApiError(500, 'server error'))
    await expect(
      checkClaudeApiKey({ apiKey: 'sk-ant-api-1', baseUrl: 'https://api.anthropic.com' })
    ).rejects.toThrow('server error')
  })
})
