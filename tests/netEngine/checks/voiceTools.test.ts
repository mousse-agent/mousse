/**
 * An agent's voice tools in a voice chat held on another computer, over real daemons paired through the engine: `host`
 * runs the thread and the bot, and the person speaks from `listener` while `bystander` has the same chats in view. The
 * tools act on the listener alone; the host's own settings and windows, and the bystander, are never part of it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BotEngineHost } from '../../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../../src/mms/bots/grants/compile'
import type { AdapterHost, TurnControl, TurnInput, TurnResult, TurnSink } from '../../../src/mms/harness/adapter'
import { ProviderInstanceService } from '../../../src/mms/harness/instanceMap'
import { VOICE_NOT_CONFIRMED } from '../../../src/mms/run/voiceAsk'
import { adapterDriver, testHarness } from '../../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../../src/shared/bots/personal/definition'
import type { NodeId } from '../../../src/shared/net'
import { qualifyId } from '../../../src/shared/threadRef'
import type { VoiceValues } from '../../../src/shared/voiceAsk'
import { VendorAdapter, callTool } from '../../run/appToolVendorFixture'
import { Fabric, type Computer } from './harness'

/** Reads a steer at once, as a provider that takes one in the middle of its turn does. */
class SteeredAdapter extends VendorAdapter {
  async startTurn(input: TurnInput, sink: TurnSink, control: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const unregister = control.delivery.register({ offer: (batch) => queueMicrotask(() => control.delivery.consumed(batch.token)) })
    try {
      return await super.startTurn(input, sink, control, host)
    } finally {
      unregister()
    }
  }
}

const BOT = 'voice-qa'
const VOICE = { speed: 1, processingCues: true, endOfTurnMs: 800 } as VoiceValues

describe('voice tools in a voice chat held on another computer', () => {
  const fabric = new Fabric()
  let host: Computer
  let listener: Computer
  let bystander: Computer
  /** The host, as each of the others knows it, and each of them as the host does. */
  let hostOn: Map<Computer, NodeId>
  let onHost: Map<Computer, NodeId>
  let threadId: string
  let sends = 0
  let runId: string
  /** Runs inside the next turn, as the model: `tool` calls a Mousse tool and gives its answer. */
  let turn: (tool: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>) => Promise<void>

  beforeAll(async () => {
    const pick = { instanceId: 'claude', model: 'fixture' }
    const adapter = new SteeredAdapter(async ({ input, mcp }) => {
      runId = input.runId
      await turn(async (name, args = {}) => {
        const { isError = false, text = '' } = await callTool(mcp!, name, args)
        return { isError, text }
      })
      return 'Done.'
    })
    host = await fabric.computer('voice-host', (mms) => {
      const instances = new ProviderInstanceService({
        store: { read: () => ({ instances: { claude: { driver: 'claude', enabled: true } } }), write: () => {} }
      })
      const harness = testHarness({ profileHome: mms.config.getHomeDir(), drivers: [adapterDriver(adapter, { toolControl: 'exact', botControl: 'exact' })], instances })
      mms.harness = harness
      mms.orchestrator.setHarness(harness)
      const bots = (mms.personalBots as unknown as { host: BotEngineHost }).host
      bots.harness = harness
      bots.models = { resolve: async () => ({ selection: pick }), markLimited: () => {} }
      mms.settings.set({ provider: { ...pick, llmProvider: 'claude-subscription' }, speech: { speed: 0.75 } })
    })
    await host.mms.start()
    listener = await fabric.computer('voice-listener')
    bystander = await fabric.computer('voice-bystander')
    hostOn = new Map()
    onHost = new Map()
    for (const viewer of [listener, bystander]) {
      const { callerOnOwner, ownerOnCaller } = await fabric.pair(host, viewer)
      await fabric.connect(viewer, ownerOnCaller)
      hostOn.set(viewer, ownerOnCaller)
      onHost.set(viewer, callerOnOwner)
    }
    const definition: BotDefinition = {
      format: 2, id: BOT, name: 'Voice QA', description: 'Talks.',
      look: { colour: 'teal', accessory: 'cap' }, owner: { kind: 'person', id: 'self' },
      placement: { kind: 'this_computer' }, role: 'test',
      main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
      context: [], triggers: { manual: true },
      permissions: { tools: [], appTools: ['threads'], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
    }
    const bots = host.mms.personalBots!
    bots.publish(BOT, bots.save(definition).draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))
    host.mms.botDeviceAccess.set(BOT, { mode: 'chosen', nodes: [...onHost.values()] })
    await host.dispatch('netEngine.workOnThreads', { enabled: true }, true)
    threadId = host.mms.threads.createThread('Voice').id
    for (const viewer of [listener, bystander]) {
      const node = hostOn.get(viewer)!
      await vi.waitFor(() => expect(viewer.mms.bridge.remoteBots.row(node, BOT)).toBeDefined(), { timeout: 30_000 })
      await viewer.dispatch('bots.focus', { botId: qualifyId(node, BOT) })
      await viewer.dispatch('threads.focus', { threadId: qualifyId(node, threadId) })
      await viewer.dispatch('thread.snapshot', { threadId: qualifyId(node, threadId) })
    }
  }, 120_000)
  afterAll(() => fabric.close(), 60_000)

  type Chat = 'thread' | 'bot'
  /** Says something in `chat` from `from` and gives what `work` answered in the turn it starts. */
  async function speak<T>(chat: Chat, work: (tool: Parameters<typeof turn>[0]) => Promise<T>, from: Computer = listener): Promise<T> {
    const done = Promise.withResolvers<T>()
    turn = async (tool) => {
      try {
        done.resolve(await work(tool))
      } catch (error) {
        done.reject(error)
      }
    }
    const node = from === host ? undefined : hostOn.get(from)!
    const id = (local: string): string => (node ? qualifyId(node, local) : local)
    const clientRequestId = `spoken-${++sends}`
    // What it answers is what the turn's tools were told.
    void (chat === 'bot'
      ? from.dispatch('bots.chat.send', { botId: id(BOT), text: 'Speak faster', clientRequestId, spoken: true })
      : from.dispatch('orchestrator.send', { threadId: id(threadId), content: 'Speak faster', clientRequestId, spoken: true })
    ).catch(done.reject)
    return done.promise
  }
  const asks = (computer: Computer) => computer.events.filter((event) => event.type === 'voice.ask').map((event) => event.data as { askId: string; threadId?: string; botId?: string; set?: Partial<VoiceValues> })
  /** Answers `ask` from `computer`, as its voice chat does. */
  const answer = (computer: Computer, ask: ReturnType<typeof asks>[number], values: VoiceValues): Promise<{ taken: boolean }> =>
    ask.botId
      ? computer.dispatch('bots.chat.voiceAnswer', { botId: ask.botId, askId: ask.askId, values })
      : computer.dispatch('threads.voiceAnswer', { threadId: ask.threadId, askId: ask.askId, values })
  /** A voice chat that is open on `computer`, set to `values`. */
  function voiceChatOn(computer: Computer, values: VoiceValues): { values: VoiceValues; close(): void } {
    const heard = ((event: { type: string; data: any }) => {
      if (event.type !== 'voice.ask') return
      Object.assign(values, event.data.set)
      void answer(computer, event.data, { ...values })
    }) as (data: unknown) => void
    computer.mms.events.on('protocol:event', heard)
    return { values, close: () => computer.mms.events.off('protocol:event', heard) }
  }
  /** How long an unanswered ask waits, while `work` runs. */
  async function waiting<T>(waitMs: number, work: () => Promise<T>): Promise<T> {
    const wait = host.mms.orchestrator.voiceAsks as unknown as { waitMs: number }
    const before = wait.waitMs
    wait.waitMs = waitMs
    try {
      return await work()
    } finally {
      wait.waitMs = before
    }
  }

  it.each(['thread', 'bot'] as const)('%s: speed is changed and read on the listener, and nowhere else', async (chat) => {
    const before = new Map([host, listener, bystander].map((computer) => [computer, asks(computer).length]))
    const open = voiceChatOn(listener, { ...VOICE })
    try {
      const [faster, read, end] = await speak(chat, async (tool) => [
        await tool('voice_settings_set', { pace: 'faster', endOfTurnMs: 1200 }),
        await tool('voice_settings_read'),
        await tool('voice_chat_end')
      ])
      expect(faster).toMatchObject({ isError: false })
      expect(JSON.parse(faster!.text)).toMatchObject({ speed: 1.25, endOfTurnMs: 1200, processingCues: true, before: { speed: 1 } })
      expect(JSON.parse(read!.text)).toMatchObject({ speed: 1.25, endOfTurnMs: 1200 })
      expect(JSON.parse(end!.text)).toMatchObject({ status: 'closing' })
      expect(open.values).toEqual({ speed: 1.25, processingCues: true, endOfTurnMs: 1200 })
      const node = hostOn.get(listener)!
      expect(asks(listener).slice(before.get(listener))).toEqual([{}, { set: { speed: 1.25, endOfTurnMs: 1200 } }, {}, { end: true }].map((ask) =>
        ({ ...ask, askId: expect.any(String), ...(chat === 'bot' ? { botId: qualifyId(node, BOT) } : { threadId: qualifyId(node, threadId) }) })))
      expect(host.mms.settings.get().speech).toEqual({ speed: 0.75 })
      for (const computer of [host, bystander]) expect(asks(computer)).toHaveLength(before.get(computer)!)
    } finally {
      open.close()
    }
  }, 60_000)

  it.each(['thread', 'bot'] as const)('%s: only the listener’s answer is taken, once', async (chat) => {
    const from = asks(listener).length
    const read = await speak(chat, async (tool) => {
      const outcome = tool('voice_settings_read')
      await vi.waitFor(() => expect(asks(listener)).toHaveLength(from + 1), { timeout: 4_000, interval: 5 })
      const ask = asks(listener).at(-1)!
      const id = chat === 'bot' ? { botId: qualifyId(hostOn.get(bystander)!, BOT) } : { threadId: qualifyId(hostOn.get(bystander)!, threadId) }
      expect(await answer(bystander, { askId: ask.askId, ...id }, { ...VOICE, speed: 3 })).toEqual({ taken: false })
      expect(await answer(host, { askId: ask.askId, ...(chat === 'bot' ? { botId: BOT } : { threadId }) }, { ...VOICE, speed: 3 })).toEqual({ taken: false })
      expect(await answer(listener, ask, { ...VOICE, speed: 1.5 })).toEqual({ taken: true })
      expect(await answer(listener, ask, { ...VOICE, speed: 2 })).toEqual({ taken: false })
      return outcome
    })
    expect(JSON.parse(read.text)).toMatchObject({ speed: 1.5 })
  }, 60_000)

  it.each(['thread', 'bot'] as const)('%s: without a voice chat there, the tool says it was not confirmed', async (chat) => {
    const outcome = await waiting(100, () => speak(chat, (tool) => tool('voice_settings_set', { speed: 2 })))
    expect(outcome).toMatchObject({ isError: true, text: expect.stringContaining(VOICE_NOT_CONFIRMED) })
    expect(host.mms.settings.get().speech).toEqual({ speed: 0.75 })
  }, 60_000)

  it('a spoken steer from another device of the same person moves the tools there', async () => {
    // Both are the owner's phones: a steer joins only a turn of the same person.
    vi.spyOn(host.mms.netEngine, 'isPhone').mockReturnValue(true)
    const here = voiceChatOn(listener, { ...VOICE })
    const there = voiceChatOn(bystander, { ...VOICE, speed: 2 })
    try {
      const speeds = await speak('thread', async (tool) => {
        const first = JSON.parse((await tool('voice_settings_read')).text).speed
        await bystander.dispatch('orchestrator.steer', { threadId: qualifyId(hostOn.get(bystander)!, threadId), text: 'And slower', runId, clientRequestId: `steer-${++sends}`, spoken: true })
        return [first, await vi.waitFor(async () => {
          const { speed } = JSON.parse((await tool('voice_settings_read')).text)
          expect(speed).toBe(2)
          return speed
        }, { timeout: 5_000 })]
      })
      expect(speeds).toEqual([1, 2])
    } finally {
      vi.mocked(host.mms.netEngine.isPhone).mockRestore()
      here.close()
      there.close()
    }
  }, 60_000)

  it('words spoken on the host itself ask the host’s own windows', async () => {
    const before = asks(listener).length
    const open = voiceChatOn(host, { ...VOICE, speed: 1.75 })
    try {
      expect(JSON.parse((await speak('thread', (tool) => tool('voice_settings_read'), host)).text)).toMatchObject({ speed: 1.75 })
      expect(asks(listener)).toHaveLength(before)
    } finally {
      open.close()
    }
  }, 60_000)

  it.each(['thread', 'bot'] as const)('%s: a device that may not use it any more is not asked', async (chat) => {
    const open = voiceChatOn(listener, { ...VOICE })
    const before = asks(listener).length
    try {
      const outcome = await waiting(300, () => speak(chat, async (tool) => {
        if (chat === 'bot') host.mms.botDeviceAccess.set(BOT, { mode: 'chosen', nodes: [onHost.get(bystander)!] })
        else await host.dispatch('netEngine.workOnThreads', { enabled: false }, true)
        return tool('voice_settings_set', { speed: 3 })
      }))
      expect(outcome).toMatchObject({ isError: true })
      expect(asks(listener)).toHaveLength(before)
      expect(open.values.speed).toBe(1)
    } finally {
      open.close()
    }
  }, 60_000)
})
