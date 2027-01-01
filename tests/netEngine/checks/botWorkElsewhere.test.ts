/**
 * A bot's work on another computer, over two real daemons (`MOUSSE_NET_HELPER=<mousse-helper>` runs it over the real
 * network helper): the bot's turn starts a thread there with its own tools, and what that thread replies reaches the bot
 * here, and through it the owner. Each side's model is scripted; everything past it is the shipped code.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import type { BotEngineHost } from '../../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../../src/mms/bots/grants/compile'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../../src/mms/harness/adapter'
import { ProviderInstanceService } from '../../../src/mms/harness/instanceMap'
import type { MousseMainService } from '../../../src/mms/MousseMainService'
import { adapterDriver, testHarness } from '../../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../../src/shared/bots/personal/definition'
import { BOT_THREADS_PERMISSION } from '../../../src/shared/bots/personal/manifest'
import { callTool, type Mcp } from '../../run/appToolVendorFixture'
import { cleanupAll, cleanups, linked } from '../../net/bridge/routed/routerFixture'

// The thread there is read again this long after an answer that was not its last; the app waits 15 seconds.
vi.mock('../../../src/mms/bots/remoteWakeThreads', async (original) => ({
  ...(await original<typeof import('../../../src/mms/bots/remoteWakeThreads')>()),
  DEFAULT_IDLE_MS: 500
}))

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })
afterEach(cleanupAll)

const MODEL = { instanceId: 'pi:openai', model: 'gpt-scripted' }
const BOT = 'far-bot'
type Script = (input: TurnInput, mcp: Mcp) => Promise<string>

class ScriptedRuntime implements ProviderAdapter {
  readonly driver = 'pi' as const
  readonly capabilities: ProviderAdapter['capabilities'] = { humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true, rollback: 'none', fork: 'portable', events: 'rich', containment: 'strong', historyInjection: 'prompt', mcp: true, childPolicy: 'enforced' }
  constructor(private readonly script: Script) {}
  configured(): boolean { return true }
  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const providerRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input, { ...host.bridge!.mcp!, turnToken: host.bridge!.turnToken })
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return { text, aborted: false, modelName: 'scripted', totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }
  async interrupt(): Promise<'interrupted' | 'not_active'> { return 'not_active' }
}

function runsOn(mms: MousseMainService, script: Script): void {
  let instances: unknown = { [MODEL.instanceId]: { driver: 'pi', enabled: true } }
  const harness = testHarness({
    drivers: [adapterDriver(new ScriptedRuntime(script), { toolControl: 'exact', botControl: 'exact', runtime: { configured: () => true, models: () => [{ id: MODEL.model, label: MODEL.model }] } })],
    instances: new ProviderInstanceService({ store: { read: () => ({ instances }), write: (next) => { instances = next.instances } } }),
    profileHome: mms.getProfileHomeDir()
  })
  mms.harness = harness
  mms.orchestrator.setHarness(harness)
  const host = (mms.personalBots as unknown as { host: BotEngineHost }).host
  host.models = { resolve: async () => ({ selection: MODEL }), markLimited: () => {} }
  host.harness = harness
  mms.settings.set({ provider: { instanceId: MODEL.instanceId, llmProvider: 'openai', model: MODEL.model } })
}

const definition: BotDefinition = {
  format: 2, id: BOT, name: 'Far bot', description: 'test', look: { colour: 'coral', accessory: 'none' },
  owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
  main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
  context: [], triggers: { manual: true },
  permissions: { tools: [], appTools: [BOT_THREADS_PERMISSION], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 600_000 }, audience: 'owner' }
}

/** The bot here and the thread there; `worker` is that thread's model. The bot passes on each answer it is given. */
async function twoComputers(worker: Script) {
  const t = await linked({ startDaemons: true })
  const told: string[] = []
  runsOn(t.owner, worker)
  runsOn(t.caller, async ({ prompt }, mcp) => {
    const answers = [...prompt.matchAll(/<quoted from="its answer">\s*([^\n]+)/g)].map((match) => match[1]!)
    if (answers.length) {
      told.push(prompt)
      return `Heard: ${answers.join(' + ')}`
    }
    if (prompt.includes('Build page A there')) {
      const made = await callTool(mcp, 'thread_create', { kind: 'thread', computer: t.node, projectId: null, title: 'Page A', message: 'WORKER-TASK' })
      return made.isError ? `Not started: ${made.text}` : 'Started.'
    }
    return '[SILENT]'
  })
  const bots = t.caller.personalBots!
  bots.publish(BOT, bots.save(definition).draftHash)
  bots.approve(BOT, botManifestDigest(definition.permissions))
  await bots.service.chatSend({ botId: BOT, text: 'Build page A there', clientRequestId: randomUUID() })
  const chat = () => bots.service.chatList(BOT, { limit: 100 }).messages.filter((message) => message.author === 'bot').map((message) => message.text)
  return { t, bots, told, chat, heard: () => chat().filter((text) => text.startsWith('Heard:')) }
}

it('the reply of the thread there reaches the bot here once, with no wake set', async () => {
  const { heard, told, chat, bots } = await twoComputers(async () => 'Page A is built.')
  await vi.waitFor(() => expect(heard(), chat().join(' | ')).toEqual(['Heard: Page A is built.']), { timeout: 40_000 })
  // That computer says nothing more comes, so nothing is left in doubt.
  expect(told[0]).not.toContain('another computer')
  await bots.maintain()
  expect(heard()).toHaveLength(1)
  expect(bots.remoteWork()).toEqual([])
})

it('a thread there that replies beside its working subagent is not finished, and its next reply comes too', async () => {
  let release = () => {}
  const reviewed = new Promise<void>((resolve) => { release = resolve })
  cleanups.push(() => release())
  const { heard, told, chat, bots } = await twoComputers(async ({ prompt }, mcp) => {
    if (prompt.includes('REVIEW-BRIEF')) {
      await reviewed
      return 'Review: looks good.'
    }
    if (prompt.includes('Review: looks good.')) return 'Reply two: page A is built.'
    const sub = await callTool(mcp, 'thread_create', { kind: 'subagent', title: 'Reviewer', message: 'REVIEW-BRIEF', workspace: 'shared' })
    return sub.isError ? `No subagent: ${sub.text}` : 'Reply one: a reviewer looks at it.'
  })
  await vi.waitFor(() => expect(heard(), chat().join(' | ')).toEqual(['Heard: Reply one: a reviewer looks at it.']), { timeout: 40_000 })
  expect(told[0]).toContain('it is not finished')
  expect(bots.remoteWork()).toHaveLength(1)
  release()
  await vi.waitFor(() => expect(heard(), chat().join(' | ')).toEqual(['Heard: Reply one: a reviewer looks at it.', 'Heard: Reply two: page A is built.']), { timeout: 40_000 })
  expect(told[1]).toContain('finished its turn (done)')
  expect(told[1]).not.toContain('another computer')
  expect(bots.remoteWork()).toEqual([])
})
