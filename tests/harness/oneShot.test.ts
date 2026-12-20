/**
 * PR 4 §4 `HarnessGateway.oneShot`: one model request with no tools (chat titles), resolved like a
 * turn for its purpose. The pi driver makes one pi-ai request in Mousse's process; the gateway owns
 * a 60 s inactivity timeout and never retries; hidden models, turned-off instances and drivers without
 * a route (`oneShotRoute` absent) are refused with their typed errors. Claude Code and Codex run one-shots
 * through their own runtimes (covered in their provider tests).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Context, type Model } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Harness, type OneShotRequest } from '../../src/mms/harness/gateway'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import { runPiOneShot } from '../../src/mms/harness/drivers/pi/oneShot'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CODEX_CAPABILITIES } from '../../src/mms/harness/drivers/codex/adapter'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { CODEX_DIRECT_FACTS } from '../../src/mms/harness/oneShot/routes'
import { botDigestOneShot, botNameOneShot } from '../../src/mms/bots/botOneShots'

const homes: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const MODEL = { id: 'gpt-x', name: 'GPT X', api: 'openai-responses', provider: 'openai', baseUrl: 'http://127.0.0.1:1', reasoning: true, input: ['text'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 } as unknown as Model<'openai-responses'>

const reply = (text: string): AssistantMessage => ({
  role: 'assistant', api: MODEL.api, provider: MODEL.provider, model: MODEL.id, content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 0,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
})

/** pi-ai models whose `streamSimple` is scripted per test; every request is recorded. */
function piModels() {
  const requests: Array<{ model: Model<never>; context: Context; options: Record<string, unknown> }> = []
  let script: (stream: AssistantMessageEventStream, signal?: AbortSignal) => void = (stream) => {
    const message = reply('A clear title')
    stream.push({ type: 'text_delta', contentIndex: 0, delta: 'A clear title', partial: message })
    stream.push({ type: 'done', reason: 'stop', message })
    stream.end(message)
  }
  const models = {
    getModel: (provider: string, id: string) => (provider === 'openai' && id === MODEL.id ? MODEL : undefined),
    getModels: () => [MODEL],
    getAuth: async () => ({ apiKey: 'sk-test' }),
    stream: vi.fn(),
    streamSimple: vi.fn((model: Model<never>, context: Context, options: Record<string, unknown>) => {
      requests.push({ model, context, options })
      const stream = createAssistantMessageEventStream()
      queueMicrotask(() => script(stream, options.signal as AbortSignal | undefined))
      return stream
    })
  }
  return { models, requests, respond: (next: typeof script) => { script = next } }
}

/** An agent runtime without one-shots (the test kit's driver for it declares none): runs turns only. */
const agent: ProviderAdapter = {
  driver: 'codex',
  capabilities: { ...CODEX_CAPABILITIES },
  configured: () => true,
  startTurn: async () => { throw new Error('unused') },
  interrupt: async () => 'not_active'
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-one-shot-'))
  homes.push(home)
  const pi = piModels()
  const credentials = {
    has: () => true,
    getConfiguredProviders: () => [{ id: 'openai', label: 'OpenAI', authType: 'api_key' as const }],
    getConfiguredLlmProviders: () => [{ id: 'openai', label: 'OpenAI', models: [{ id: MODEL.id, label: 'GPT X' }] }],
    models: pi.models
  }
  let stored: unknown = { 'pi:openai': { driver: 'pi', enabled: true }, codex: { driver: 'codex', enabled: true } }
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
  const harness = testHarness({
    adapters: [agent],
    drivers: [piDriver({ credentials: () => credentials as never })],
    instances,
    profileHome: home
  })
  harnesses.push(harness)
  const request = (patch: Partial<OneShotRequest> = {}): OneShotRequest => ({
    selection: { instanceId: 'pi:openai', llmProvider: 'openai', model: MODEL.id, effort: 'low' },
    purpose: 'title',
    system: 'You name chats.',
    prompt: 'User request: fix the login bug',
    maxChars: 80,
    sessionKey: 'thread-1',
    ...patch
  })
  return { harness, pi, request }
}

describe('gateway.oneShot on the pi driver', () => {
  it('makes one pi-ai request with no tools and returns its text', async () => {
    const s = setup()
    expect(await s.harness.oneShot(s.request())).toEqual({ text: 'A clear title' })
    expect(s.pi.requests).toHaveLength(1)
    const [sent] = s.pi.requests
    expect(sent.model.id).toBe(MODEL.id)
    expect(sent.context).toEqual({ systemPrompt: 'You name chats.', messages: [expect.objectContaining({ role: 'user', content: 'User request: fix the login bug' })] })
    expect(sent.context.tools).toBeUndefined()
    // The effort suffix becomes the reasoning level; the thread id reaches the provider only hashed.
    expect(sent.options).toMatchObject({ reasoning: 'low', sessionId: expect.stringMatching(/^mousse-[0-9a-f]{48}$/) })
    expect(JSON.stringify(sent.options)).not.toContain('thread-1')
  })
})

describe('runPiOneShot cancellation', () => {
  it('a pre-cancelled one-shot never starts the credential read, so its failure cannot go unhandled', async () => {
    const getAuth = vi.fn(async () => { throw new Error('offline credential refresh failed') })
    const model = { id: 'offline', provider: 'openai', api: 'openai-responses' }
    const models = { getModel: () => model, getModels: () => [model], getAuth, stream: vi.fn(), streamSimple: vi.fn() }
    await expect(runPiOneShot(models as never, 'openai', { model: model.id, system: '', prompt: '', onActivity: () => {} }, AbortSignal.abort()))
      .rejects.toMatchObject({ name: 'AbortError' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(getAuth).not.toHaveBeenCalled()
    expect(models.streamSimple).not.toHaveBeenCalled()
  })

  it('a credential read that fails after a stop is handled', async () => {
    let fail: (error: Error) => void = () => {}
    const getAuth = vi.fn(() => new Promise((_resolve, reject) => { fail = reject }))
    const model = { id: 'offline', provider: 'openai', api: 'openai-responses' }
    const models = { getModel: () => model, getModels: () => [model], getAuth, stream: vi.fn(), streamSimple: vi.fn() }
    const stop = new AbortController()
    const pending = runPiOneShot(models as never, 'openai', { model: model.id, system: '', prompt: '', onActivity: () => {} }, stop.signal)
    stop.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    fail(new Error('offline credential refresh failed'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(models.streamSimple).not.toHaveBeenCalled()
  })
})

describe('a local server model through the gateway', () => {
  const LOCAL = { ...MODEL, id: 'phi3:medium', name: 'phi3:medium', provider: 'local-ollama', reasoning: false } as unknown as Model<'openai-responses'>
  function localSetup() {
    const home = mkdtempSync(join(tmpdir(), 'mousse-one-shot-local-'))
    homes.push(home)
    const pi = piModels()
    pi.models.getModel = (provider: string, id: string) => (provider === 'local-ollama' && id === 'phi3:medium' ? LOCAL : undefined)
    const credentials = {
      has: () => true,
      getConfiguredProviders: () => [{ id: 'local-ollama', label: 'Ollama', authType: 'api_key' as const }],
      // The server lists only the literal id, which ends like a reasoning level.
      getConfiguredLlmProviders: () => [{ id: 'local-ollama', label: 'Ollama', models: [{ id: 'phi3:medium', label: 'phi3:medium', local: { tools: 'reported', images: false, loaded: true } }] }],
      models: pi.models
    }
    let stored: unknown = { 'pi:local-ollama': { driver: 'pi', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ drivers: [piDriver({ credentials: () => credentials as never })], instances, profileHome: home })
    harnesses.push(harness)
    return { harness, pi }
  }

  it("names its own thread with the exact id it lists, though the id ends like a level; another thread's request is refused", async () => {
    const s = localSetup()
    const request = { selection: { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'phi3:medium' }, purpose: 'title' as const, system: 'You name chats.', prompt: 'fix the login bug', maxChars: 80 }
    expect(await s.harness.oneShot({ ...request, localThread: { resident: true } })).toEqual({ text: 'A clear title' })
    expect(s.pi.requests.map((sent) => sent.model.id)).toEqual(['phi3:medium'])
    await expect(s.harness.oneShot(request)).rejects.toMatchObject({ code: 'unsupported' })
    expect(s.pi.requests).toHaveLength(1)
  })
})

describe('pi:direct checks the entry again once its credential is read', () => {
  it('a sign-in that changed while the credential was read stops the request before it is sent', async () => {
    const s = setup()
    const getAuth = s.pi.models.getAuth
    s.pi.models.getAuth = async (...args: Parameters<typeof getAuth>) => {
      // Another sign-in lands on the entry while its credential is read.
      ;(s.harness as unknown as { counters: { bumpAccount(id: string): void } }).counters.bumpAccount('pi:openai')
      return getAuth(...args)
    }
    await expect(s.harness.oneShot(s.request())).rejects.toMatchObject({ code: 'binding_stale' })
    expect(s.pi.requests).toHaveLength(0)
  })
})

describe('the gateway admits from cached state', () => {
  function entrySetup(options: { config?: Record<string, unknown>; auth?: 'signed_out'; enabled?: false } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'mousse-one-shot-entry-'))
    homes.push(home)
    const oneShot = vi.fn(async () => 'An answer')
    const base = adapterDriver(agent, {
      runtime: {
        oneShotTransport: () => ({ send: oneShot }),
        llmProvider: () => ({ id: 'codex', label: 'Codex', models: [{ id: 'gpt-5', label: 'GPT-5' }] }),
        models: () => [{ id: 'gpt-5', label: 'GPT-5' }],
        ...(options.auth ? { auth: async () => ({ state: options.auth! }) } : {})
      }
    })
    const driver = { ...base, oneShotRoute: () => ({ route: { id: 'codex:direct' as const, facts: CODEX_DIRECT_FACTS } }), ...(options.config ? { decodeConfig: () => ({ ...options.config }) } : {}) }
    let stored: unknown = { codex: { driver: 'codex', enabled: options.enabled ?? true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ drivers: [driver], instances, profileHome: home })
    harnesses.push(harness)
    return { harness, oneShot }
  }
  const selection = { instanceId: 'codex', model: 'gpt-5' }

  it("a bot-only entry runs its bots' name and digest through the bots' own callbacks, and refuses a thread's title", async () => {
    const s = entrySetup({ config: { profile: 'locked', home: 'private' } })
    expect(await botNameOneShot(s.harness, { selection, prompt: 'Watches the build.' })).toBe('An answer')
    expect(await botDigestOneShot(s.harness, { selection, system: 'Summarise.', prompt: 'The chat.' })).toBe('An answer')
    await expect(s.harness.oneShot({ selection: { ...selection, llmProvider: 'codex' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(s.oneShot).toHaveBeenCalledTimes(2)
  })
})
