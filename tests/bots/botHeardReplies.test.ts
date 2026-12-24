/**
 * What the owner did not hear of a bot's spoken reply reaches the bot's next chat turn, through the whole service: the
 * bot engine clears the home thread's context before most chat turns (every one on a runtime that keeps no conversation,
 * the first of an epoch on one that does), and that is not the owner clearing the chat. Only the provider is scripted.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'

vi.setConfig({ testTimeout: 60_000 })

const BOT = 'spoken-bot'
const PARTS = [{ heard: 'Heard whole.', cut: 'Cut short.', missed: 'Never voiced.' }]

const PI_CAPABILITIES: ProviderAdapter['capabilities'] = { humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true, rollback: 'none', fork: 'portable', events: 'rich', containment: 'strong', historyInjection: 'prompt', mcp: true, childPolicy: 'enforced' }
const RUNTIMES = {
  pi: { instanceId: 'pi:openai', capabilities: PI_CAPABILITIES },
  claude: { instanceId: 'claude', capabilities: CLAUDE_SUBSCRIPTION_CAPABILITIES }
} as const

class ScriptedRuntime implements ProviderAdapter {
  readonly capabilities: ProviderAdapter['capabilities']
  /** What each turn was told beside its words. */
  readonly preambles: string[] = []
  /** The turn lost the runtime's conversation, so the bot's next one starts a fresh epoch. */
  losesResume = false

  constructor(readonly driver: keyof typeof RUNTIMES) {
    this.capabilities = RUNTIMES[driver].capabilities
  }

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.preambles.push(host.bridge?.turnPreamble ?? '')
    const providerRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    if (this.losesResume) sink.providerMetrics({ totalResponseTimeMs: 1, resumeLost: true })
    sink.text({ phase: 'complete', content: 'Reply.', contentIndex: 0 })
    host.context.headEntryIdAfterTurn('Reply.')
    return {
      text: 'Reply.', aborted: false, modelName: 'scripted', totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted', nativeMessages: [], providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

const definition: BotDefinition = {
  format: 2, id: BOT, name: 'Spoken bot', description: 'test', look: { colour: 'coral', accessory: 'none' },
  owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
  main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
  context: [], triggers: { manual: true },
  permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 600_000 }, audience: 'owner' }
}

describe('what was not heard of a bot\'s reply', () => {
  let home: string
  let previousHome: string | undefined
  let mms: MousseMainService | undefined

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-heard-')))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
  })
  afterEach(async () => {
    await mms?.stop()
    mms = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  async function boot(driver: keyof typeof RUNTIMES) {
    const model = { instanceId: RUNTIMES[driver].instanceId, model: 'scripted-model' }
    const runtime = new ScriptedRuntime(driver)
    const service = mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    let instances: unknown = { [model.instanceId]: { driver, enabled: true } }
    const harness = testHarness({
      drivers: [adapterDriver(runtime, { toolControl: 'exact', botControl: 'exact', runtime: { configured: () => true, models: () => [{ id: model.model, label: model.model }] } })],
      instances: new ProviderInstanceService({ store: { read: () => ({ instances, seedVersion: 1 }), write: (next) => { instances = next.instances } } }),
      profileHome: home
    })
    service.harness = harness
    service.orchestrator.setHarness(harness)
    const host = (service.personalBots as unknown as { host: BotEngineHost }).host
    host.models = { resolve: async () => ({ selection: model }), markLimited: () => {} }
    host.harness = harness
    await service.start()
    const bots = service.personalBots!
    const { botStore: store } = service as unknown as { botStore: BotStore }
    bots.publish(BOT, bots.save(definition).draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))
    /** One message of the owner's and its turn, to the end. */
    const say = async (text: string) => {
      const turns = runtime.preambles.length
      await bots.service.chatSend({ botId: BOT, text, clientRequestId: `owner-${randomUUID()}` })
      await vi.waitFor(() => {
        expect(runtime.preambles.length).toBe(turns + 1)
        expect(store.laneActivations(BOT, 'chat', ['queued', 'running'])).toEqual([])
      }, { timeout: 30_000 })
    }
    return {
      runtime, bots, say,
      /** As `bots.chat.heard` does. */
      note: () => bots.service.noteHeard(BOT, PARTS),
      /** How often each turn was told it. */
      told: () => runtime.preambles.map((preamble) => preamble.split('Never voiced.').length - 1)
    }
  }

  it('is told once on a runtime that keeps no conversation, where every turn starts from a cleared context', async () => {
    const w = await boot('pi')
    await w.say('First')
    w.note()
    await w.say('Second')
    await w.say('Third')
    expect(w.told()).toEqual([0, 1, 0])
  })

  it('is told once at a fresh epoch of a runtime that keeps the conversation, and within one', async () => {
    const w = await boot('claude')
    w.runtime.losesResume = true
    await w.say('First')
    w.runtime.losesResume = false
    const cleared = vi.spyOn(mms!.orchestrator, 'clearConversationContext')
    w.note()
    await w.say('Fresh epoch')
    expect(cleared).toHaveBeenCalledOnce()
    w.note()
    await w.say('Same epoch')
    expect(cleared).toHaveBeenCalledOnce()
    await w.say('Fourth')
    expect(w.told()).toEqual([0, 1, 1, 0])
  })

  it.each([
    ['/clear', (w: Awaited<ReturnType<typeof boot>>) => w.bots.clearChat(BOT)],
    ['/forget history', (w: Awaited<ReturnType<typeof boot>>) => w.bots.wipeMemory(BOT, 'saved')],
    ['/reset', (w: Awaited<ReturnType<typeof boot>>) => w.bots.resetBot(BOT)]
  ])('goes with the replies the owner removes with %s', async (_command, remove) => {
    const w = await boot('pi')
    await w.say('First')
    w.note()
    await remove(w)
    await w.say('Second')
    expect(w.told()).toEqual([0, 0])
  })
})
