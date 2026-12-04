/**
 * Multimodal image inputs for `oneShot`: bounding (`boundOneShotImages`), vision capability gating in
 * `Harness.supportsOneShotImages` / `Harness.oneShot`, and wire encoding across `pi:direct`, `codex:direct`,
 * `claude:cli` (`OneShotInput`), and `runPlan`.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Model } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Harness } from '../../src/mms/harness/gateway'
import { admit, type AdmissionEntry, type OneShotPlan } from '../../src/mms/harness/oneShot/admission'
import { boundOneShotImages, ONE_SHOT_IMAGE_MAX_DATA_CHARS, ONE_SHOT_IMAGES_MAX_DATA_CHARS, type OneShotWireRequest } from '../../src/mms/harness/oneShot/route'
import { PI_DIRECT_FACTS } from '../../src/mms/harness/oneShot/routes'
import { runPlan } from '../../src/mms/harness/oneShot/runner'
import { runPiOneShot } from '../../src/mms/harness/drivers/pi/oneShot'
import { runCodexDirectOneShot } from '../../src/mms/harness/vendors/codex/directOneShot'
import { codexModelOption } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import { OneShotInput } from '../../src/mms/harness/vendors/claude/oneShotSpare'
import { modelsFromListing } from '../../src/mms/harness/opencode/sessions'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { ChatImageAttachment } from '../../src/shared/types'

const PNG: ChatImageAttachment = { name: 'modal.png', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' }
const JPEG: ChatImageAttachment = { name: 'after.jpg', mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRgABAQAAAQ==' }
const WEBP: ChatImageAttachment = { name: 'third.webp', mimeType: 'image/webp', data: 'UklGRh4AAABXRUJQVlA4==' }
const SVG: ChatImageAttachment = { name: 'icon.svg', mimeType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' }
const STRIPPED: ChatImageAttachment = { name: 'preview.png', mimeType: 'image/png', data: '' }

const homes: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const assistantReply = (text: string): AssistantMessage => ({
  role: 'assistant', api: 'openai-responses', provider: 'openai', model: 'gpt-vision',
  content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 0,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
})

describe('boundOneShotImages', () => {
  it('keeps up to two valid images and drops unsupported MIME types, empty data, and oversized payloads', () => {
    const tooLargeSingle: ChatImageAttachment = { name: 'huge.png', mimeType: 'image/png', data: 'a'.repeat(ONE_SHOT_IMAGE_MAX_DATA_CHARS + 1) }
    expect(boundOneShotImages([SVG, STRIPPED, tooLargeSingle, PNG, JPEG, WEBP])).toEqual([PNG, JPEG])

    const bigFirst: ChatImageAttachment = { name: 'a.png', mimeType: 'image/png', data: 'a'.repeat(ONE_SHOT_IMAGE_MAX_DATA_CHARS) }
    const pushesOverTotal: ChatImageAttachment = { name: 'b.png', mimeType: 'image/png', data: 'b'.repeat(ONE_SHOT_IMAGES_MAX_DATA_CHARS - ONE_SHOT_IMAGE_MAX_DATA_CHARS + 1) }
    expect(boundOneShotImages([bigFirst, pushesOverTotal])).toEqual([bigFirst])
  })
})

describe('runPlan and Harness.oneShot image gating', () => {
  it('runPlan forwards images onto OneShotWireRequest only when provided', async () => {
    const seen: OneShotWireRequest[] = []
    const identity = { instanceId: 'claude', runtime: 'r1' }
    const entry: AdmissionEntry = {
      instanceId: 'claude', label: 'Claude', enabled: true, retired: false, stopped: false, signedOut: false, locked: false, checked: true,
      route: () => ({ route: { id: 'pi:direct', facts: PI_DIRECT_FACTS } }),
      model: () => ({ hidden: false, local: false }),
      identity: () => identity
    }
    const plan = admit('thread_title', { kind: 'model', instanceId: 'claude', model: 'haiku' }, { entry: () => entry }) as OneShotPlan
    const transport = {
      send: async (wire: OneShotWireRequest, events: { sending(): void }) => {
        seen.push(wire)
        events.sending()
        return 'Modal header overlap'
      }
    }
    await runPlan({ plan, transport, live: () => identity, label: 'Claude', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await runPlan({ plan, transport, live: () => identity, label: 'Claude', system: 's', prompt: 'p', maxChars: 80 })
    expect(seen[0]!.images).toEqual([PNG])
    expect(seen[1]!.images).toBeUndefined()
  })

  it('Harness.oneShot sends bounded images on vision models (including Antigravity and image-capable ACP) and strips them on text-only models, OpenCode, and non-image ACP', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-oneshot-img-'))
    homes.push(home)
    const sent: Array<{ instance: string; wire: OneShotWireRequest }> = []
    const makeDriver = (
      kind: 'pi' | 'claude' | 'codex' | 'antigravity' | 'opencode' | 'acp',
      models: Array<{ id: string; images?: true }>,
      runtimeFacts?: () => { binary: { path: string; size: number; mtimeMs: number }; observedAt: number; agentCapabilities?: { promptCapabilities?: { image?: boolean } } }
    ) => {
      const adapter = {
        driver: kind,
        configured: () => true,
        capabilities: { containment: 'strong' as const, contextUsage: 'none' as const }
      } as unknown as ProviderAdapter
      const base = adapterDriver(adapter, {
        runtime: {
          configured: () => true,
          auth: async () => ({ state: 'signed_in' as const }),
          models: () => models.map((m) => ({ id: m.id, name: m.id, ...(m.images !== undefined ? { images: m.images } : {}) })),
          ...(runtimeFacts ? { runtimeFacts } : {}),
          oneShotTransport: () => ({
            send: async (wire: OneShotWireRequest, events: { sending(): void }) => {
              sent.push({ instance: kind, wire })
              events.sending()
              return 'Modal header overlap'
            }
          })
        }
      })
      return {
        ...base,
        oneShotRoute: () => ({ route: { id: 'pi:direct' as const, facts: PI_DIRECT_FACTS } })
      }
    }

    let stored: unknown = {
      'pi:openai': { driver: 'pi', enabled: true },
      claude: { driver: 'claude', enabled: true },
      codex: { driver: 'codex', enabled: true },
      antigravity: { driver: 'antigravity', enabled: true },
      opencode: { driver: 'opencode', enabled: true },
      'acp:vision': { driver: 'acp', enabled: true }
    }
    const instances = new ProviderInstanceService({
      store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } }
    })
    const binaryStat = statSync(process.execPath)
    const binary = { path: process.execPath, size: binaryStat.size, mtimeMs: binaryStat.mtimeMs }
    let acpImageCap = true
    const harness = testHarness({
      profileHome: home,
      instances,
      drivers: [
        makeDriver('pi', [{ id: 'vision-model', images: true }, { id: 'text-only' }]),
        makeDriver('claude', [{ id: 'haiku' }]),
        makeDriver('codex', [{ id: 'gpt-vision', images: true }, { id: 'gpt-text-only' }]),
        makeDriver('antigravity', [{ id: 'gemini-3.8-flash' }]),
        makeDriver('opencode', modelsFromListing([
          { providerID: 'fixture', id: 'oc-vision', capabilities: { input: ['text', 'image'] } },
          { providerID: 'fixture', id: 'oc-text', capabilities: { input: ['text'] } },
          { providerID: 'fixture', id: 'oc-unknown' }
        ])),
        makeDriver('acp', [{ id: 'agent-default' }], () => ({
          binary,
          observedAt: Date.now(),
          agentCapabilities: { promptCapabilities: { image: acpImageCap } }
        }))
      ]
    })
    harnesses.push(harness)
    await harness.instances.snapshots({ kind: 'device' })
    await harness.instances.refreshModels('acp:vision')

    expect(harness.supportsOneShotImages('pi:openai', 'vision-model')).toBe(true)
    expect(harness.supportsOneShotImages('pi:openai', 'text-only')).toBe(false)
    expect(harness.supportsOneShotImages('claude', 'haiku')).toBe(true)
    expect(harness.supportsOneShotImages('codex', 'gpt-vision')).toBe(true)
    expect(harness.supportsOneShotImages('codex', 'gpt-text-only')).toBe(false)
    expect(harness.supportsOneShotImages('antigravity', 'gemini-3.8-flash')).toBe(true)
    expect(harness.catalog.promptImages('opencode', 'fixture/oc-vision', 'image/png')).toBe(true)
    expect(harness.catalog.promptImages('opencode', 'fixture/oc-text')).toBe(false)
    expect(harness.catalog.promptImages('opencode', 'fixture/oc-unknown')).toBe(false)
    expect(harness.catalog.promptImages('opencode', 'fixture/unlisted')).toBe(false)
    expect(harness.supportsOneShotImages('opencode', 'fixture/oc-vision')).toBe(false)
    expect(harness.supportsOneShotImages('acp:vision', 'agent-default')).toBe(true)

    await harness.oneShot({ selection: { instanceId: 'pi:openai', llmProvider: '', model: 'vision-model' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [SVG, PNG, JPEG, WEBP] })
    await harness.oneShot({ selection: { instanceId: 'pi:openai', llmProvider: '', model: 'text-only' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await harness.oneShot({ selection: { instanceId: 'claude', llmProvider: '', model: 'haiku' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await harness.oneShot({ selection: { instanceId: 'codex', llmProvider: '', model: 'gpt-vision' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await harness.oneShot({ selection: { instanceId: 'codex', llmProvider: '', model: 'gpt-text-only' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await harness.oneShot({ selection: { instanceId: 'antigravity', llmProvider: '', model: 'gemini-3.8-flash' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await harness.oneShot({ selection: { instanceId: 'opencode', llmProvider: '', model: 'fixture/oc-vision' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })
    await harness.oneShot({ selection: { instanceId: 'acp:vision', llmProvider: '', model: 'agent-default' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })

    acpImageCap = false
    await harness.instances.refreshModels('acp:vision')
    expect(harness.supportsOneShotImages('acp:vision', 'agent-default')).toBe(false)
    await harness.oneShot({ selection: { instanceId: 'acp:vision', llmProvider: '', model: 'agent-default' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [PNG] })

    expect(sent[0]!.wire.images).toEqual([PNG, JPEG])
    expect(sent[1]!.wire.images).toBeUndefined()
    expect(sent[2]!.wire.images).toEqual([PNG])
    expect(sent[3]!.wire.images).toEqual([PNG])
    expect(sent[4]!.wire.images).toBeUndefined()
    expect(sent[5]!.wire.images).toEqual([PNG])
    expect(sent[6]!.wire.images).toBeUndefined()
    expect(sent[7]!.wire.images).toEqual([PNG])
    expect(sent[8]!.wire.images).toBeUndefined()

    const gif: ChatImageAttachment = { name: 'anim.gif', mimeType: 'image/gif', data: 'R0lGODlhAQABAAAAACw=' }
    expect(harness.supportsOneShotImages('antigravity', 'gemini-3.8-flash', [gif])).toBe(false)
    expect(harness.supportsOneShotImages('antigravity', 'gemini-3.8-flash', [gif, PNG])).toBe(true)
    expect(harness.supportsOneShotImages('antigravity', 'gemini-3.8-flash', [gif, gif, PNG])).toBe(true)
    expect(harness.supportsOneShotImages('claude', 'haiku', [gif])).toBe(true)
    await harness.oneShot({ selection: { instanceId: 'antigravity', llmProvider: '', model: 'gemini-3.8-flash' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [gif] })
    expect(sent[9]!.wire.images).toBeUndefined()
    await harness.oneShot({ selection: { instanceId: 'antigravity', llmProvider: '', model: 'gemini-3.8-flash' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 80, images: [gif, gif, PNG] })
    expect(sent[10]!.wire.images).toEqual([PNG])

    expect(codexModelOption({
      id: 'gpt-text', model: 'gpt-text', displayName: 'GPT Text', description: '', hidden: false,
      supportedReasoningEfforts: [], defaultReasoningEffort: '', isDefault: false, inputModalities: ['text']
    }).images).toBeUndefined()
    expect(codexModelOption({
      id: 'gpt-vision', model: 'gpt-vision', displayName: 'GPT Vision', description: '', hidden: false,
      supportedReasoningEfforts: [], defaultReasoningEffort: '', isDefault: false, inputModalities: ['text', 'image']
    }).images).toBe(true)
  })
})

describe('transport wire encoding for images', () => {
  it('runPiOneShot sends image content blocks only when model.input includes image', async () => {
    const seen: Context[] = []
    const visionModel = { id: 'gpt-vision', name: 'Vision', api: 'openai-responses', provider: 'openai', baseUrl: 'http://127.0.0.1:1', reasoning: false, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 } as unknown as Model<'openai-responses'>
    const textModel = { ...visionModel, id: 'gpt-text', input: ['text'] } as unknown as Model<'openai-responses'>
    const models = {
      getModel: (_p: string, id: string) => (id === 'gpt-vision' ? visionModel : textModel),
      getModels: () => [visionModel, textModel],
      getAuth: async () => ({ apiKey: 'sk-test' }),
      stream: vi.fn(),
      streamSimple: vi.fn((_m: Model<never>, context: Context) => {
        seen.push(context)
        const stream = createAssistantMessageEventStream()
        queueMicrotask(() => {
          const message = assistantReply('Fix modal header')
          stream.push({ type: 'done', reason: 'stop', message })
          stream.end(message)
        })
        return stream
      })
    }

    await runPiOneShot(models, 'openai', { model: 'gpt-vision', system: 'sys', prompt: 'prompt', images: [PNG], onActivity: () => {} }, new AbortController().signal)
    await runPiOneShot(models, 'openai', { model: 'gpt-text', system: 'sys', prompt: 'prompt', images: [PNG], onActivity: () => {} }, new AbortController().signal)

    expect(seen[0]!.messages[0]!.content).toEqual([
      { type: 'text', text: 'prompt' },
      { type: 'image', data: PNG.data, mimeType: PNG.mimeType }
    ])
    expect(seen[1]!.messages[0]!.content).toBe('prompt')
  })

  it('runCodexDirectOneShot enables image input on the model and sends image blocks when images are provided', async () => {
    const seen: Array<{ model: Model<'openai-codex-responses'>; context: Context }> = []
    const send = vi.fn((model: Model<'openai-codex-responses'>, context: Context) => {
      seen.push({ model, context })
      const stream = createAssistantMessageEventStream()
      queueMicrotask(() => {
        const message = assistantReply('Fix modal header')
        stream.push({ type: 'done', reason: 'stop', message })
        stream.end(message)
      })
      return stream
    })

    const events = { activity: () => {}, text: () => {}, sending: () => {} }
    await runCodexDirectOneShot({ model: 'gpt-6-luna', token: 'tok', system: 'sys', prompt: 'prompt', images: [PNG], events }, new AbortController().signal, send)
    await runCodexDirectOneShot({ model: 'gpt-6-luna', token: 'tok', system: 'sys', prompt: 'prompt', events }, new AbortController().signal, send)

    expect(seen[0]!.model.input).toEqual(['text', 'image'])
    expect(seen[0]!.context.messages.find((m) => m.role === 'user')!.content).toEqual([
      { type: 'text', text: 'prompt' },
      { type: 'image', data: PNG.data, mimeType: PNG.mimeType }
    ])
    expect(seen[1]!.model.input).toEqual(['text'])
    expect(seen[1]!.context.messages.find((m) => m.role === 'user')!.content).toBe('prompt')
  })

  it('Claude OneShotInput streams multimodal content blocks', async () => {
    const input = new OneShotInput()
    const blocks = [
      { type: 'text' as const, text: 'Name this' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: PNG.data } }
    ]
    input.push(blocks)
    const iter = input[Symbol.asyncIterator]()
    const first = await iter.next()
    input.end()
    expect(first.done).toBe(false)
    expect(first.value.message.content).toEqual(blocks)
  })
})
