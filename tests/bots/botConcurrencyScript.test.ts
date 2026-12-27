/**
 * `scripts/bot-concurrency.mjs` sends a bot messages without waiting for its answers and measures what really ran
 * together. Shown on the real service, its real connection and its real databases; only the model is scripted. The
 * script's model holds its first answer until every message is saved, so a runner that waited for answers never ends.
 *
 * Also here, because a mistake in them is silent and costly: which homes it refuses, how overlap is counted, and that a
 * message nobody answered is reported.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { claimHome, cleaner, connect, drive, measure, overlaps, readScenario, serviceEnv } from '../../scripts/bot-concurrency.mjs'
import { loadLocalMmsClient } from '../../scripts/load-local-mms-client.mjs'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { readOwnerRecord } from '../../src/mms/ownership/MmsOwnerLease'
import { MmsProtocolServer } from '../../src/mms/protocol/server'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { callTool, type Mcp } from '../run/appToolVendorFixture'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function temp(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-concurrency-')))
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

const MODEL = { instanceId: 'pi:openai', model: 'gpt-scripted' }
const BOT = 'pilot-bot'
const SECRET = 'invented-sign-in-value'
const definition: BotDefinition = {
  format: 2, id: BOT, name: 'Pilot', description: 'test', look: { colour: 'coral', accessory: 'none' },
  owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
  main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
  context: [], triggers: { manual: true },
  permissions: { tools: [], appTools: [BOT_THREADS_PERMISSION], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 600_000 }, audience: 'owner' }
}

class ScriptedRuntime implements ProviderAdapter {
  readonly driver = 'pi' as const
  readonly capabilities: ProviderAdapter['capabilities'] = { humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true, rollback: 'none', fork: 'portable', events: 'rich', containment: 'strong', historyInjection: 'prompt', mcp: true, childPolicy: 'enforced' }

  constructor(private readonly script: (prompt: string, mcp: Mcp, sink: TurnSink) => Promise<string>) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const providerRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input.prompt, { ...host.bridge!.mcp!, turnToken: host.bridge!.turnToken }, sink)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return { text, aborted: false, modelName: 'scripted', totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

async function service(script: ConstructorParameters<typeof ScriptedRuntime>[0]) {
  const home = temp()
  const previous = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  cleanup.push(() => { if (previous === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previous })
  const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  cleanup.push(() => mms.stop())
  let instances: unknown = { [MODEL.instanceId]: { driver: 'pi', enabled: true } }
  const harness = testHarness({
    drivers: [adapterDriver(new ScriptedRuntime(script), { toolControl: 'exact', botControl: 'exact', runtime: { configured: () => true, models: () => [{ id: MODEL.model, label: MODEL.model }] } })],
    instances: new ProviderInstanceService({ store: { read: () => ({ instances }), write: (next) => { instances = next.instances } } }),
    profileHome: home
  })
  mms.harness = harness
  mms.orchestrator.setHarness(harness)
  const host = (mms.personalBots as unknown as { host: BotEngineHost }).host
  host.workerPilot = BOT
  host.models = { resolve: async () => ({ selection: MODEL }), markLimited: () => {} }
  host.harness = harness
  mms.settings.set({ provider: { instanceId: MODEL.instanceId, llmProvider: 'openai', model: MODEL.model } })
  await mms.start()
  const bots = mms.personalBots!
  bots.publish(BOT, bots.save(definition).draftHash)
  bots.approve(BOT, botManifestDigest(definition.permissions))
  const server = new MmsProtocolServer({ mms, ownerToken: readOwnerRecord(home)!.token, version: 'test' })
  cleanup.push(() => server.stop())
  mms.getOwnerLease()!.setEndpoint(await server.start())
  const client = await connect(home, await loadLocalMmsClient())
  cleanup.push(() => client.close())
  return { home, client, store: (mms as unknown as { botStore: BotStore }).botStore }
}

const deferred = () => {
  let release!: () => void
  const reached = new Promise<void>((resolve) => { release = resolve })
  return { release, reached }
}

describe('scripts/bot-concurrency.mjs', () => {
  it('sends while earlier answers are pending, and measures the work that ran beside the chat', async () => {
    const workRuns = deferred()
    const chatSawIt = deferred()
    let started = false
    let store: BotStore | undefined
    const ownerMessages = () => store!.all("SELECT id FROM bot_messages WHERE bot_id = ? AND author = 'owner'", BOT).length
    const world = await service(async (prompt, mcp, sink) => {
      if (prompt.includes('Look up invented fares.')) {
        sink.usage({ input: 100, output: 20, cacheRead: 30, cacheWrite: 4 })
        workRuns.release()
        await chatSawIt.reached
        return `The fare is 12. ${SECRET}`
      }
      if (started) return 'Noted.'
      started = true
      sink.usage({ input: 7, output: 3, cacheRead: 0, cacheWrite: 0 })
      sink.compaction('start')
      sink.compaction('complete')
      const saved = JSON.parse((await callTool(mcp, 'asks_save', { asks: ['Compare the fares.'] })).text!) as { asks: Array<{ ask: string }> }
      await callTool(mcp, 'thread_create', { kind: 'subagent', ask: saved.asks[0]!.ask, title: 'Fares', brief: 'Look up invented fares.', worker: 'act_missing' })
      // Both run now, and no message has an answer until all three are saved.
      await workRuns.reached
      await vi.waitFor(() => expect(ownerMessages()).toBe(3), { timeout: 10_000 })
      chatSawIt.release()
      return 'I am on the fares.'
    })
    store = world.store
    const scenario = readScenario(JSON.stringify({ synthetic: true, messages: [
      { id: 'fares', atMs: 0, text: 'Compare the fares.' },
      { id: 'hotel', atMs: 20, text: 'Pick an invented hotel.' },
      { id: 'both', atMs: 40, text: 'Say when it is done.', replyTo: 'fares' }
    ] }))

    const run = await drive(world.client, BOT, scenario.messages, { timeoutMs: 15_000, pollMs: 20, quietMs: 200, idleWatchMs: 100 })
    const report = measure({ profileDir: world.client.profileDir, botId: BOT, run, conditions: {}, clean: cleaner({ home: world.home, env: { PILOT_TOKEN: SECRET } }) })

    expect(report.outcome).toBe('answered')
    expect(report.messages.map((message) => message.unansweredBefore)).toEqual([0, 1, 2])
    const chat = report.spans.find((span) => span.kind === 'chat')!
    const work = report.spans.find((span) => span.kind === 'work')!
    // Asking for an unavailable worker must not count as a successful handoff.
    expect(work).toMatchObject({ requestedWorker: 'act_missing', continuedFrom: null })
    expect(report.concurrency.max).toBe(2)
    expect(report.concurrency.pairs.map((pair) => [...pair.between].sort())).toContainEqual([chat.id, work.id].sort())
    // The first message is bound to its own turn, its ask and the work started for it.
    expect(report.messages[0]!.binding.turn).toBe(chat.activationId)
    expect(report.messages[0]!.binding.asks[0]!.launches).toMatchObject([{ kind: 'work', workId: work.activationId }])
    expect(report.usage.work).toMatchObject({ turnsReported: 1, input: 100, cacheRead: 30, cacheWrite: 4, output: 20 })
    expect(report.compactions).toBe(1)
    expect(report.idle.turnsStarted).toBe(0)
    expect(report.replies.some((reply) => reply.text.includes('The fare is 12.'))).toBe(true)
    expect(JSON.stringify(report)).not.toContain(SECRET)
    // The later messages' turn told no tokens: it is named, not counted as 0.
    expect(report.spans.map((span) => span.usage)).toContain(null)
    expect(report.unavailable.map((entry) => entry.metric)).toContain('usage')
  })

  it('never sends delayed messages after timing out', async () => {
    const sent: string[] = []
    const request = async (method: string) => {
      if (method === 'bots.chat.send') sent.push(method)
      return { summary: {}, messages: [] }
    }
    vi.useFakeTimers()
    try {
      const run = drive({ request }, BOT, [{ id: 'late', atMs: 60_000, text: 'late' }], { timeoutMs: 200 })
      await vi.advanceTimersByTimeAsync(61_000)
      expect((await run).outcome).toBe('timed_out')
      expect(sent).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts a file reply but leaves a handoff with just an activity chip unanswered', async () => {
    const list: Array<Record<string, unknown>> = []
    const request = async (method: string, params: { text?: string }) => {
      if (method === 'bots.get') return { summary: {} }
      if (method === 'bots.chat.list') return { messages: [...list] }
      const message = { id: 'owner', author: 'owner', kind: 'text', activationId: 'turn', text: params.text }
      list.push(message, { id: 'chip', author: 'bot', kind: 'text', activationId: 'turn', text: '', chips: [{ icon: 'think', text: 'started', highlight: 'Fares' }] })
      if (params.text === 'file') list.push({ id: 'file', author: 'bot', kind: 'run_report', replyTo: { id: message.id }, text: '', attachments: [{ name: 'fares.csv' }] })
      return { message }
    }
    for (const text of ['chip', 'file']) {
      list.length = 0
      const run = await drive({ request }, BOT, [{ id: 'ask', atMs: 0, text }], { pollMs: 1, quietMs: 5, unansweredMs: 20 })
      expect(run.outcome).toBe(text === 'file' ? 'answered' : 'quiet_with_unanswered')
    }
  })

  it('reports a message nobody answered', async () => {
    const list: Array<Record<string, unknown>> = []
    const request = async (method: string, params: { text?: string }) => {
      if (method === 'bots.get') return { summary: {} }
      if (method === 'bots.chat.list') return { messages: [...list] }
      const message = { id: `m${list.length}`, author: 'owner', kind: 'text', activationId: `turn-${params.text}` }
      list.push(message)
      if (params.text === 'one') {
        list.push({ id: 'reply', author: 'bot', kind: 'text', text: 'One.', activationId: 'turn-one' })
        list.push({ id: 'earlier', author: 'bot', kind: 'text', text: 'Earlier.', activationId: 'turn-two', at: new Date(0).toISOString() })
      } else list.push({ id: 'error', author: 'bot', kind: 'error', activationId: 'turn-two' })
      return { message }
    }
    const run = await drive({ request }, BOT, [{ id: 'one', atMs: 0, text: 'one' }, { id: 'two', atMs: 0, text: 'two' }], { pollMs: 1, quietMs: 5, unansweredMs: 20 })
    expect(run.outcome).toBe('quiet_with_unanswered')
  })

  it.each([
    ['nested', [[0, 10], [2, 5]], 2, 3],
    ['three at once', [[0, 10], [2, 8], [4, 6]], 3, 6],
    ['one starts as the other ends', [[0, 5], [5, 9]], 1, 0],
    ['one never ended', [[0, 5], [1, null]], 1, 0],
    ['none', [], 0, 0]
  ] as Array<[string, Array<[number, number | null]>, number, number]>)('overlap: %s', (_name, spans, max, togetherMs) => {
    expect(overlaps(spans.map(([startedAt, endedAt], id) => ({ id: String(id), startedAt, endedAt })))).toMatchObject({ max, togetherMs })
  })

  it('takes a new, empty or own home, and refuses every other', () => {
    const root = temp()
    const real = join(root, 'real')
    mkdirSync(join(real, 'profiles'), { recursive: true })
    symlinkSync(real, join(root, 'link'), 'junction')
    mkdirSync(join(root, 'used'))
    writeFileSync(join(root, 'used', 'notes.txt'), 'x')
    const env = { MOUSSE_HOME: real }
    for (const path of [real, join(real, 'profiles'), join(real, 'new'), join(root, 'link'), join(root, 'link', 'new'), root]) expect(() => claimHome(path, root, env), path).toThrow('real Mousse home')
    expect(() => claimHome(join(root, 'used'), root, env)).toThrow('not empty')
    const mine = claimHome(join(root, 'mine'), root, env)
    expect(claimHome(mine, root, env)).toBe(mine)
    expect(() => claimHome(mine, real, env)).toThrow('another checkout')
    // The measured service gets that home, and nothing of the Mousse that started the script.
    expect(serviceEnv(mine, { ...env, MOUSSE_TOKEN: SECRET, PATH: '/bin' })).toMatchObject({ MOUSSE_HOME: mine, PATH: '/bin' })
    expect(serviceEnv(mine, { MOUSSE_TOKEN: SECRET })).not.toHaveProperty('MOUSSE_TOKEN')
  })
})
