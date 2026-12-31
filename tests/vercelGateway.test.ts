import { apiUsageDays } from '../src/renderer/lib/apiUsage'
import { installExactDefinitionRuntime } from './fixtures/agent-platform/exactDefinitionRuntime'
import { createOrchestrator } from './run/testOrchestrator'
import { LineEditStatsStore } from '../src/mms/stats/LineEditStatsStore'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeContext, type Context } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { guardProvider, type RequestOutcome } from '../src/mms/harness/pi/extension/guard'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'

const id = 'vercel-ai-gateway'
const key = 'fixture-vercel-key'
const modelId = 'example/chat'
const context: Context = {
  systemPrompt: 'Help',
  messages: [{ role: 'user', content: 'Read it', timestamp: 0 }],
  tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }]
}
const http = vi.fn<typeof fetch>()
let home: string
let auth: ProviderAuthService

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'gateway-'))
  vi.stubGlobal('fetch', http.mockReset())
  auth = new ProviderAuthService(join(home, 'auth.json'), { environmentKeys: false })
  await auth.setApiKey(id, key)
})

afterEach(() => {
  auth.stop()
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

// Hand-authored V2 responses. The real SDK parses both config and SSE.
function reply(...parts: unknown[]) {
  return new Response(parts.map(part => 'data: ' + JSON.stringify(part) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
}
const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 3, reasoningTokens: 1, totalTokens: 23 } }

async function discover() {
  http.mockResolvedValueOnce(Response.json({ models: ['language', 'embedding', 'image'].map(modelType => ({
    id: modelType === 'language' ? modelId : 'example/' + modelType,
    modelType, name: 'Example', pricing: { input: '0.000002', output: '0.000004', input_cache_read: '0.000001' },
    specification: { specificationVersion: 'v2', provider: 'example', modelId: 'chat' }
  })) }))
  const result = await auth.models.refresh({ providers: [id] })
  expect([...result.errors]).toEqual([])
  return auth.models.getModel(id, modelId)!
}

it('discovers only chat models with the stored key and restores them offline after restart', async () => {
  const legacy = auth.models.getModels(id)[0].id
  await discover()
  expect(String(http.mock.calls[0][0])).toBe('https://ai-gateway.vercel.sh/v1/ai/config')
  expect(new Headers(http.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer ' + key)
  auth.stop()
  auth = new ProviderAuthService(join(home, 'auth.json'), { environmentKeys: false })
  await auth.models.refresh({ providers: [id], allowNetwork: false })
  const available = await auth.models.getAvailable(id)
  const ids = available.map(model => model.id)
  expect(ids).toContain(legacy)
  expect(ids).toContain(modelId)
  expect(ids).not.toContain('example/embedding')
  expect(ids).not.toContain('example/image')
  expect(available.find(model => model.id === modelId)?.cost).toMatchObject({ input: 2, output: 4, cacheRead: 1 })
  expect(http.mock.calls).toHaveLength(1)
})

it('passes a tool call and its result through the SDK, then streams the reply with disjoint usage', async () => {
  const model = await discover()
  http.mockResolvedValueOnce(reply(
    { type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'check' },
    { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature: 'signed' } } },
    { type: 'tool-call', toolCallId: 'a', toolName: 'read', providerMetadata: { google: { thoughtSignature: 'opaque' } }, input: '{"file":"one"}' },
    { ...finish, finishReason: 'tool-calls' }
  ))
  const call = await auth.models.streamSimple(model, context).result()
  expect(call.stopReason).toBe('toolUse')
  expect(call.content).toMatchObject([{ type: 'thinking' }, { type: 'toolCall', name: 'read', id: 'a', arguments: { file: 'one' } }])
  http.mockResolvedValueOnce(reply(
    { type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'ok' }, { type: 'reasoning-end', id: 'r' },
    { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'a' }, { type: 'text-delta', id: 't', delta: 'b' },
    { type: 'text-end', id: 't' }, finish
  ))
  const stream = auth.models.streamSimple(model, { ...context, messages: [...context.messages, call,
    { role: 'toolResult', toolName: 'read', toolCallId: 'a', content: [{ type: 'text', text: 'result' }], isError: false, timestamp: 1 }] })
  const deltas = []
  for await (const event of stream) if (event.type === 'text_delta') deltas.push(event.delta)
  expect(deltas).toEqual(['a', 'b'])
  const answer = await stream.result()
  expect(answer.content).toEqual([{ type: 'thinking', thinking: 'ok' }, { type: 'text', text: 'ab' }])
  expect(answer.usage).toMatchObject({ input: 15, cacheRead: 5, output: 3, reasoning: 1, totalTokens: 23 })
  expect(answer.usage.cost.total).toBeCloseTo(0.000047, 9)
  const [url, init] = http.mock.calls[2]
  expect(String(url)).toBe('https://ai-gateway.vercel.sh/v1/ai/language-model')
  expect(new Headers(init?.headers).get('ai-language-model-id')).toBe(modelId)
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + key)
  expect(JSON.parse(String(init?.body))).toMatchObject({
    tools: [{ type: 'function', name: 'read' }],
    prompt: [{ role: 'system', content: 'Help' }, { role: 'user' },
      { role: 'assistant', content: [
        { type: 'reasoning', text: 'check', providerOptions: { anthropic: { signature: 'signed' } } },
        { type: 'tool-call', toolCallId: 'a', providerOptions: { google: { thoughtSignature: 'opaque' } } }
      ] },
      { role: 'tool', content: [{ toolCallId: 'a', output: { type: 'text', value: 'result' } }] }]
  })
})

it('respects the Pi grant and settles the reported charge once without adding it to account spend', async () => {
  const model = await discover()
  const settled: RequestOutcome[] = []
  const guarded = guardProvider(auth.models.getProvider(id)!, undefined, {
    request: async () => ({ id: 'grant', maxTokens: 400, cap: 400, thinkingBudget: 0 }),
    settle: async (_, outcome) => { settled.push(outcome) }
  })
  http.mockResolvedValueOnce(reply({ ...finish, providerMetadata: { gateway: { cost: '0.002', gatewayCost: '0.003' } } }))
  await guarded.streamSimple(model, normalizeContext(context), { apiKey: key }).result()
  expect(JSON.parse(String(http.mock.calls[1][1]?.body)).maxOutputTokens).toBe(400)
  expect(settled).toEqual([{ kind: 'used', input: 20, output: 3, usd: 0.003 }])
  http.mockResolvedValueOnce(Response.json({ balance: '4', total_used: '7' }))
  const usage = await auth.getUsage(provider => provider === id)
  expect(usage.providers).toMatchObject([{ id, label: 'Vercel AI Gateway', credit: { usedUsd: 7, balanceUsd: 4 } }])
})

it.each([
  [() => Response.json({ error: { message: key } }, { status: 401 }), /key/i],
  [() => Response.json({}, { status: 429 }), /rate/i],
  [() => reply({ type: 'error', error: key }), /failed/i],
  [() => reply({ type: 'text-start', id: 'unfinished' }), /failed/i]
] as const)('fails closed on bad HTTP or stream responses without leaking credentials (%#)', async (response, pattern) => {
  http.mockResolvedValueOnce(response())
  const result = await auth.models.streamSimple(auth.models.getModels(id)[0], context).result()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toMatch(pattern)
  expect(result.errorMessage).not.toContain(key)
  expect(http.mock.calls).toHaveLength(1)
})

it('keeps the last good picker list on discovery failure and hides the response body', async () => {
  await discover()
  http.mockResolvedValueOnce(Response.json({ error: { message: key } }, { status: 403 }))
  const result = await auth.models.refresh({ providers: [id] })
  expect(result.errors.has(id)).toBe(true)
  expect(result.errors.get(id)?.message).not.toContain(key)
  expect(auth.models.getModel(id, modelId)).toBeDefined()
})

it('aborts the in-flight SDK request when chat is stopped', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  http.mockImplementationOnce(async (_, init) => {
    started.resolve()
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
  })
  const stream = auth.models.streamSimple(auth.models.getModels(id)[0], context, { signal: controller.signal })
  await started.promise
  controller.abort()
  expect((await stream.result()).stopReason).toBe('aborted')
})

it.each([
  ['anthropic/claude-sonnet-4.5', 'low', { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } }],
  ['anthropic/claude-sonnet-4.5', 'high', { anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } } }],
  ['anthropic/claude-sonnet-4.6', 'high', { anthropic: { thinking: { type: 'adaptive' }, effort: 'high' } }],
  ['openai/gpt-5', 'medium', { openai: { reasoningEffort: 'medium' } }],
  ['google/gemini-2.5-pro', 'low', { google: { thinkingConfig: { thinkingBudget: 2048 } } }]
] as const)('sends the selected effort for %s at %s', async (name, reasoning, providerOptions) => {
  const model = auth.models.getModel(id, name)!
  http.mockResolvedValueOnce(reply(finish))
  const result = await auth.models.streamSimple(model, context, { reasoning }).result()
  expect(result.stopReason).toBe('stop')
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toMatchObject({ providerOptions })
})

it('keeps only new chats on the Limits chart after changing keys on the same day', async () => {
  vi.stubEnv('MOUSSE_HOME', home)
  const model = await discover()
  const stats = new LineEditStatsStore(home)
  auth.chatTokens = provider => stats.providerDays(provider)
  const threads = new ThreadDataStore(new ProjectManager())
  const orchestrator = createOrchestrator(home, threads, [], undefined, undefined, stats)
  const { harness, instanceId } = installExactDefinitionRuntime({
    orchestrator, profileHome: home, providerId: id,
    next: (prompt, signal) => auth.models.streamSimple(model, prompt, { signal }).result()
  })
  http.mockImplementation(async url => {
    if (String(url).endsWith('/credits')) return Response.json({ balance: 10, total_used: 20 })
    if (String(url).endsWith('/language-model')) return reply({ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: 'Done' }, { type: 'text-end', id: 'a' }, finish)
    throw new Error('Unexpected request')
  })
  const send = async () => {
    const threadId = threads.createThread('Gateway').id
    orchestrator.setThreadModelOverride(threadId, { instanceId, llmProvider: id, model: modelId, effort: 'low' })
    await orchestrator.send('Hi', false, { threadId, clientRequestId: threadId })
    expect(orchestrator.getMessages(threadId).map(message => message.content)).toContain('Done')
  }
  const read = async () => {
    const usage = (await auth.getUsage(provider => provider === id)).providers[0].apiUsage!
    return { day: apiUsageDays(usage, Date.now(), 7).mousse.at(-1), since: usage.mousse!.since }
  }
  try {
    await read()
    await send()
    expect(await read()).toEqual({ day: 0.000047, since: 0.000047 })
    await auth.setApiKey(id, 'fixture-replacement')
    expect(await read()).toEqual({ day: 0, since: 0 })
    await send()
    auth.stop()
    auth = new ProviderAuthService(join(home, 'auth.json'), { environmentKeys: false })
    auth.chatTokens = provider => stats.providerDays(provider)
    await auth.models.refresh({ providers: [id], allowNetwork: false })
    expect(await read()).toEqual({ day: 0.000047, since: 0.000047 })
  } finally {
    await orchestrator.shutdown()
    harness.stop()
    stats.close()
    vi.unstubAllEnvs()
  }
})
