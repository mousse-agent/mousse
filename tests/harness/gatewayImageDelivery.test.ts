/**
 * End-to-end provider-boundary image delivery through `Harness`: `startTurn` (turn-start images and mid-turn
 * `host.prepareImages` steers, including Claude's >20-image step-down across prior transcript + turn + steer) and
 * `oneShot` (1024 px cap), always leaving caller-owned attachment objects untouched.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../../shared/transcript'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import type { Harness } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { PI_DIRECT_FACTS } from '../../src/mms/harness/oneShot/routes'
import type { OneShotWireRequest } from '../../src/mms/harness/oneShot/route'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { pictureInfoOfBytes } from '../../src/shared/pictureInfo'
import type { ChatImageAttachment } from '../../src/shared/types'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'

const homes: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const sink: TurnSink = {
  text: () => {},
  thinking: () => {},
  tool: () => {},
  providerRef: () => {},
  steerAccepted: () => {}
}
const control: TurnControl = { drainSteer: () => undefined, heartbeat: () => {} }

async function makeImage(width: number, height: number, format: 'png' | 'webp', name: string): Promise<ChatImageAttachment> {
  const img = sharp({ create: { width, height, channels: 4, background: '#224466' } })
  const data = (format === 'webp' ? await img.webp().toBuffer() : await img.png().toBuffer()).toString('base64')
  return { name, mimeType: `image/${format}`, data }
}

function makeHarness(
  driverKind: ProviderDriverKind,
  instanceId: string,
  models: Array<{ id: string; images?: true }>,
  onTurn?: (input: TurnInput, host: AdapterHost) => Promise<void>,
  onOneShot?: (wire: OneShotWireRequest) => void
): Harness {
  const home = mkdtempSync(join(tmpdir(), 'mousse-gw-img-'))
  homes.push(home)
  const adapter: ProviderAdapter = {
    driver: driverKind,
    capabilities: { containment: 'strong', contextUsage: 'none' },
    configured: () => true,
    startTurn: async (input, _sink, _ctl, host) => {
      await onTurn?.(input, host)
      return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1 }
    },
    interrupt: async () => 'not_active'
  }
  const base = adapterDriver(adapter, {
    runtime: {
      configured: () => true,
      auth: async () => ({ state: 'signed_in' as const }),
      models: () => models.map((m) => ({ id: m.id, name: m.id, ...(m.images ? { images: true } : {}) })),
      oneShotTransport: () => ({
        send: async (wire: OneShotWireRequest, events: { sending(): void }) => {
          onOneShot?.(wire)
          events.sending()
          return 'Title'
        }
      })
    }
  })
  const driver = {
    ...base,
    oneShotRoute: () => ({ route: { id: 'pi:direct' as const, facts: PI_DIRECT_FACTS } })
  }
  let stored: unknown = { [instanceId]: { driver: driverKind, enabled: true } }
  let seedVersion: number | undefined
  const instanceMap = new ProviderInstanceService({
    store: { read: () => ({ instances: stored, seedVersion }), write: (next) => { stored = next.instances; seedVersion = next.seedVersion } },
    providerAuth: { credentials: { listProviderIds: () => [] } }
  })
  const harness = testHarness({ drivers: [driver], instances: instanceMap, profileHome: home })
  harnesses.push(harness)
  return harness
}

function makeTurnInput(
  instanceId: string,
  model: string,
  images: ChatImageAttachment[],
  permissionMode: TurnInput['permissionMode'],
  messages: Message[] = []
): TurnInput {
  return {
    runId: 'run-1',
    attemptId: 'attempt-1',
    threadId: 'thread-1',
    cwd: null,
    model,
    instanceId,
    llmProvider: instanceId,
    modelPinned: true,
    mode: 'agent',
    permissionMode,
    prompt: 'check this',
    messages,
    images,
    signal: new AbortController().signal
  }
}

describe('Harness gateway image delivery', () => {
  it('downscales oversized turn images for local servers to 1568 px PNG without mutating originals', async () => {
    let delivered: ChatImageAttachment[] | undefined
    const harness = makeHarness('pi', 'pi:local-ollama', [{ id: 'qwen-vl', images: true }], async (input) => {
      delivered = input.images
    })
    const original = await makeImage(3200, 1600, 'webp', 'screen.webp')
    const snapshot = { ...original }

    const resolved = harness.resolveStored({ instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'qwen-vl' }, { purpose: 'chat' })
    const binding = await harness.bind(resolved, { policy: { permissionMode: 'full', approvals: 'ask' } })
    await harness.startTurn({
      binding,
      input: makeTurnInput('pi:local-ollama', 'qwen-vl', [original], binding.policy.permissionMode ?? 'ask'),
      sink,
      control,
      host: {}
    }).result

    expect(original).toEqual(snapshot)
    expect(delivered).toHaveLength(1)
    expect(delivered![0]!.mimeType).toBe('image/png')
    expect(delivered![0]!.name).toBe('screen.png')
    expect(pictureInfoOfBytes(Buffer.from(delivered![0]!.data, 'base64'))).toMatchObject({ width: 1568, height: 784 })
  })

  it('tracks prior transcript + turn images so a Claude steer crossing 20 images steps down from 2576 px to 2000 px', async () => {
    let turnDelivered: ChatImageAttachment[] | undefined
    let steerDelivered: ChatImageAttachment[] | undefined
    const steerImg = await makeImage(3200, 1600, 'png', 'steer.png')
    const harness = makeHarness('claude', 'claude', [{ id: 'opus', images: true }], async (input, host) => {
      turnDelivered = input.images
      expect(host.prepareImages).toBeTypeOf('function')
      steerDelivered = await host.prepareImages!([steerImg])
    })

    // 19 prior images in earlier messages + trailing user message carrying current turn's image (must not double-count).
    const priorMessages = [
      { role: 'user', content: Array.from({ length: 19 }, () => ({ type: 'image', data: '', mimeType: 'image/png' })), timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'seen' }], timestamp: 2 },
      { role: 'user', content: [{ type: 'image', data: '', mimeType: 'image/png' }], timestamp: 3 }
    ] as unknown as Message[]
    const turnImg = await makeImage(3200, 1600, 'png', 'turn.png')

    const resolved = harness.resolveStored({ instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, { purpose: 'chat' })
    const binding = await harness.bind(resolved, { policy: { permissionMode: 'full', approvals: 'ask' } })
    await harness.startTurn({
      binding,
      input: makeTurnInput('claude', 'opus', [turnImg], binding.policy.permissionMode ?? 'ask', priorMessages),
      sink,
      control,
      host: {}
    }).result

    // 19 prior + 1 turn = 20 -> stays at Claude 4.7+ ceiling (2576 px).
    expect(pictureInfoOfBytes(Buffer.from(turnDelivered![0]!.data, 'base64'))).toMatchObject({ width: 2576, height: 1288 })
    // Mid-turn steer pushes total to 21 (> 20) -> steps down to 2000 px.
    expect(pictureInfoOfBytes(Buffer.from(steerDelivered![0]!.data, 'base64'))).toMatchObject({ width: 2000, height: 1000 })
  })

  it('reserves overlapping steer batch counts before awaiting so the 21st image clamps to 2000 px', async () => {
    let first: ChatImageAttachment[] | undefined
    let second: ChatImageAttachment[] | undefined
    const imgA = await makeImage(3200, 1600, 'png', 'a.png')
    const imgB = await makeImage(3200, 1600, 'png', 'b.png')
    const harness = makeHarness('claude', 'claude', [{ id: 'opus', images: true }], async (_input, host) => {
      ;[first, second] = await Promise.all([host.prepareImages!([imgA]), host.prepareImages!([imgB])])
    })

    const priorMessages = [
      { role: 'user', content: Array.from({ length: 19 }, () => ({ type: 'image', data: '', mimeType: 'image/png' })), timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'seen' }], timestamp: 2 },
      { role: 'user', content: 'now', timestamp: 3 }
    ] as unknown as Message[]

    const resolved = harness.resolveStored({ instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, { purpose: 'chat' })
    const binding = await harness.bind(resolved, { policy: { permissionMode: 'full', approvals: 'ask' } })
    await harness.startTurn({
      binding,
      input: makeTurnInput('claude', 'opus', [], binding.policy.permissionMode ?? 'ask', priorMessages),
      sink,
      control,
      host: {}
    }).result

    expect(pictureInfoOfBytes(Buffer.from(first![0]!.data, 'base64'))).toMatchObject({ width: 2576, height: 1288 })
    expect(pictureInfoOfBytes(Buffer.from(second![0]!.data, 'base64'))).toMatchObject({ width: 2000, height: 1000 })
  })

  it('downscales oversized one-shot images to 1024 px without mutating caller attachments', async () => {
    let wireSent: OneShotWireRequest | undefined
    const harness = makeHarness('claude', 'claude', [{ id: 'haiku', images: true }], undefined, (wire) => {
      wireSent = wire
    })
    const big = await makeImage(3200, 1600, 'png', 'title.png')
    const snapshot = { ...big }

    await harness.oneShot({
      task: 'thread_title',
      purpose: 'title',
      selection: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'haiku' },
      system: 'Name this chat',
      prompt: 'Fix layout',
      images: [big],
      maxChars: 80
    })

    expect(big).toEqual(snapshot)
    expect(wireSent?.images).toHaveLength(1)
    expect(pictureInfoOfBytes(Buffer.from(wireSent!.images![0]!.data, 'base64'))).toMatchObject({ width: 1024, height: 512 })
  })
})
