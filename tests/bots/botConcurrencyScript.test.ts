/**
 * `scripts/bot-concurrency.mjs` sends a bot messages without waiting for its answers and measures what really ran
 * together. Shown on the real service, its real connection and its real databases; only the model is scripted. The
 * script's model holds its first answer until every message is saved, so a runner that waited for answers never ends.
 *
 * A message with `replyToAnswer` alone waits, and quotes the bot's real answer: never a hand-off line, a question or a
 * reply that could be another message's, and never after the deadline.
 *
 * Also here, because a mistake in them is silent and costly: which homes it refuses, how overlap is counted, and that a
 * message nobody answered is reported.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { answerOf, claimHome, cleaner, connect, drive, measure, overlaps, readScenario, receiptsOf, serviceEnv } from '../../scripts/bot-concurrency.mjs'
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
import { DEFAULT_MAX_TURNS, EffectWorker } from '../../src/mms/run/EffectWorker'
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

  it.each([['during startup', DEFAULT_MAX_TURNS], ['after startup', 10]] as const)('answers chat with ten jobs %s and drops only the stopped result', async (_, running) => {
    const titles = Array.from({ length: 10 }, (_, i) => `Entry ${i}`)
    const release = deferred()
    // Only the worker's startup clock moves. The run database captures Date.now when it opens.
    if (running === 10) {
      const start = EffectWorker.prototype.start
      const spy = vi.spyOn(EffectWorker.prototype, 'start').mockImplementation(function (this: EffectWorker) {
        vi.setSystemTime(Date.now() - 61_000)
        try { start.call(this) } finally { vi.useRealTimers() }
      })
      cleanup.push(() => spy.mockRestore())
    }
    const live = new Set<number>()
    let started = false
    const world = await service(async (prompt, mcp) => {
      const brief = prompt.match(/Verify entry (\d+)\./)
      if (brief) {
        const i = Number(brief[1])
        live.add(i)
        await release.reached
        return `Verified entry ${i}.\n[ASK_COMPLETE]`
      }
      if (started) return prompt.includes('What is three plus four?') ? 'Seven.' : '[SILENT]'
      started = true
      const saved = await callTool(mcp, 'asks_save', { asks: titles })
      const { asks } = JSON.parse(saved.text!) as { asks: Array<{ ask: string }> }
      for (const [i, title] of titles.entries()) {
        await callTool(mcp, 'thread_create', { kind: 'subagent', ask: asks[i]!.ask, title, brief: `Verify entry ${i}.` })
      }
      return '[SILENT]'
    })
    const pending = drive(world.client, BOT, [{ id: 'batch', atMs: 0, text: `Check these separately: ${titles.join(', ')}` }], { timeoutMs: 12_000, pollMs: 20, quietMs: 200 })
    const { client, store } = world
    let run: Awaited<typeof pending>
    try {
      await vi.waitFor(async () => {
        expect(live.size).toBe(running)
        expect((await client.request('bots.get', { botId: BOT })).summary.chat).toBeFalsy()
      }, { timeout: 3000 })
      await client.request('bots.chat.send', { botId: BOT, clientRequestId: 'arithmetic', text: 'What is three plus four?' })
      await vi.waitFor(() => {
        expect(store.get("SELECT id FROM bot_messages WHERE bot_id = ? AND author = 'bot' AND text = 'Seven.'", BOT)).toBeTruthy()
      }, { timeout: 3000 })
      const jobs = store.all(`SELECT l.work_id FROM bot_owner_ask_launches l JOIN bot_owner_asks a ON a.ask_id = l.ask_id
        WHERE l.bot_id = ? ORDER BY a.ordinal`, BOT)
      expect(jobs).toHaveLength(10)
      expect(await client.request('bots.work.stop', { botId: BOT, workId: jobs[1]!.work_id })).toMatchObject({ stopped: true })
    } finally {
      release.release()
      run = await pending
    }
    const report = measure({ profileDir: client.profileDir, botId: BOT, run, conditions: {}, clean: cleaner({ home: world.home, env: {} }) })
    expect(report.outcome).toBe('answered')
    expect(report.concurrency.max).toBe(running + 1)
    expect(report.messages[0]!.binding.asks).toHaveLength(10)
    const results = report.replies.filter((row) => row.text.startsWith('Verified entry'))
    expect(results.map((row) => row.text).sort()).toEqual(titles.flatMap((_, i) => i === 1 ? [] : [`Verified entry ${i}.`]))
    expect(results.every((row) => row.replyTo === report.messages[0]!.binding.messageId)).toBe(true)
  }, 30_000)

  it('replies to the answer itself, the work report and not its hand-off line, while other messages go at their time', async () => {
    const riversSaved = deferred()
    let store: BotStore | undefined
    const prompts: string[] = []
    const world = await service(async (prompt, mcp) => {
      prompts.push(prompt)
      if (prompt.includes('Draw two invented logos.')) {
        // The answer comes only once the unrelated message was sent.
        await riversSaved.reached
        return 'Logo A is round, logo B is square.'
      }
      if (prompt.includes('Use the other one.')) return 'Then it is logo B.'
      if (prompt.includes('Make it blue.')) return 'Logo B is blue.'
      if (prompt.includes('Sketch the logos.') && prompts.length === 1) {
        const saved = JSON.parse((await callTool(mcp, 'asks_save', { asks: ['Sketch the logos.'] })).text!) as { asks: Array<{ ask: string }> }
        await callTool(mcp, 'thread_create', { kind: 'subagent', ask: saved.asks[0]!.ask, title: 'Logos', brief: 'Draw two invented logos.' })
        return 'I am on the logos.'
      }
      riversSaved.release()
      return 'The Ooze and the Trickle.'
    })
    store = world.store
    const { messages } = readScenario(JSON.stringify({ synthetic: true, messages: [
      { id: 'logos', atMs: 0, text: 'Sketch the logos.' },
      { id: 'pick', atMs: 0, text: 'Use the other one.', replyToAnswer: 'logos' },
      { id: 'late', atMs: 0, text: 'Make it blue.', replyToAnswer: 'pick' },
      { id: 'rivers', atMs: 300, text: 'Name two made-up rivers.' }
    ] }))
    const run = await drive(world.client, BOT, messages, { timeoutMs: 15_000, pollMs: 20, quietMs: 200, receipts: () => receiptsOf(world.client.profileDir, BOT) })
    const report = measure({ profileDir: world.client.profileDir, botId: BOT, run, conditions: {}, clean: cleaner({ home: world.home, env: {} }) })

    expect(report.messages.map((message) => message.error)).toEqual([null, null, null, null])
    expect(report.outcome).toBe('answered')
    // What the service kept: each follow-up quotes the words the bot really answered with.
    const quoted = store.all(`SELECT m.text, q.text AS quote, q.id FROM bot_messages m JOIN bot_messages q ON q.id = m.reply_to WHERE m.bot_id = ? AND m.author = 'owner' ORDER BY m.seq`, BOT) as Array<{ text: string; quote: string; id: string }>
    expect(quoted.map((row) => [row.text, row.quote])).toEqual([['Use the other one.', 'Logo A is round, logo B is square.'], ['Make it blue.', 'Then it is logo B.']])
    const [, pick, late, rivers] = report.messages
    expect(pick!.target).toMatchObject({ answerTo: 'logos', replyId: quoted[0]!.id, kind: 'run_report', link: 'work' })
    expect(late!.target).toMatchObject({ answerTo: 'pick', replyId: quoted[1]!.id, kind: 'text' })
    // The report names the reply that was targeted, never its words.
    expect(JSON.stringify(report.messages)).not.toMatch(/round|square|logo B/)
    // The unrelated message did not wait: the answer the others needed came after it.
    expect(rivers!.submittedMs).toBeLessThan(pick!.submittedMs!)
    // At most the first message has gone out. Both follow-ups are still waiting for their targets.
    expect(rivers!.unansweredBefore).toBeLessThanOrEqual(1)
    expect(rivers!.target).toBeUndefined()
  })

  describe('which reply answers a message', () => {
    // Inputs: what the turn started (nothing, work, a thread), whether it is over, who else is in the turn, the kind of
    // row, and how the row names the message. The message is `m`, taken by turn `t`.
    const row = (id: string, more: Record<string, unknown> = {}) => ({ id, author: 'bot', kind: 'text', text: 'Words.', activationId: 't', replyTo: { id: 'm' }, ...more })
    const other = { id: 'n', author: 'owner', kind: 'text', text: 'Other.', activationId: 't' }
    const turn = { id: 't', ended: true, work: false }
    const work = (id: string, more: Record<string, unknown> = {}) => ({ id, ended: true, work: true, from: 't', replyTo: 'm', ...more })
    const report = (id: string, by: string) => row(id, { kind: 'run_report', activationId: by })
    const cases: Array<[name: string, rows: unknown[], receipts: { activations?: unknown[]; launches?: unknown[]; jobs?: unknown[] }, expected: string | { why: string; ambiguous?: true }]> = [
      ['the reply of its turn', [row('a')], {}, 'a'],
      ['an unquoted reply of a turn of its own', [row('a', { replyTo: undefined })], {}, 'a'],
      ['a file with no words', [row('a', { text: '', attachments: [{ name: 'x' }] })], {}, 'a'],
      ['its quote, in a turn that took another message', [other, row('a')], {}, 'a'],
      ['another message is quoted', [other, row('a', { replyTo: { id: 'n' } })], {}, { why: 'no reply quotes this one' }],
      ['nothing is quoted in a shared turn', [other, row('a', { replyTo: undefined })], {}, { why: 'no reply quotes this one' }],
      ['two replies', [row('a'), row('b')], {}, { why: '2 replies', ambiguous: true }],
      ['the turn still runs', [row('a')], { activations: [{ ...turn, ended: false }] }, { why: 'its turn has not ended' }],
      ['a notice', [row('a', { kind: 'notice' })], {}, { why: 'only a status or an error' }],
      ['an error', [row('a', { kind: 'error' })], {}, { why: 'only a status or an error' }],
      ['a chip with no words', [row('a', { text: '', chips: [{ text: 'started' }] })], {}, { why: 'only a status or an error' }],
      ['a question', [row('a', { question: { status: 'open' } })], {}, { why: 'asked something' }],
      ['an approval', [row('a', { ask: { status: 'open' } })], {}, { why: 'asked something' }],
      ['a reply from before it was sent', [row('a', { at: new Date(1).toISOString() })], {}, { why: 'said nothing' }],
      ['the report of its work', [row('line'), report('a', 'w')], { activations: [turn, work('w')] }, 'a'],
      ['a work report without its records', [report('a', 'w')], {}, { why: 'missing', ambiguous: true }],
      ['a thread result without its job', [row('a', { activationId: 'told' })], { activations: [turn, { id: 'told', ended: true, key: 'job:j:told' }] }, { why: 'missing', ambiguous: true }],
      ['an unrelated quote while a thread result is missing', [row('a', { activationId: 'aside' })], { jobs: [{ id: 'j', message: 'm', from: 't', ended: true }] }, { why: 'said nothing' }],
      ['the work report quotes a different owner message', [other, { ...report('a', 'w'), replyTo: { id: 'n' } }], { activations: [turn, work('w')] }, { why: 'conflict', ambiguous: true }],
      ['another request’s work quotes this message', [other, report('a', 'w')], { activations: [turn, work('w', { replyTo: 'n' })] }, { why: 'conflict', ambiguous: true }],
      ['the launch and the work name different messages', [other, report('a', 'w')], { activations: [turn, work('w')], launches: [{ message: 'n', kind: 'work', state: 'launched', work: 'w' }] }, { why: 'conflict', ambiguous: true }],
      ['another thread’s result quotes this message', [other, row('a', { activationId: 'told' })], { activations: [turn, { id: 'told', ended: true, key: 'job:j:told' }], jobs: [{ id: 'j', message: 'n', from: 't', ended: true }] }, { why: 'conflict', ambiguous: true }],
      ['only the hand-off line, with the work running', [row('line')], { activations: [turn, work('w', { ended: false })] }, { why: 'work it started has not ended' }],
      ['only the hand-off line, with the work over', [row('line')], { activations: [turn, work('w')] }, { why: 'said nothing' }],
      ['reports of two works', [report('a', 'w'), report('b', 'x')], { activations: [turn, work('w'), work('x')] }, { why: '2 replies', ambiguous: true }],
      ['work of the other message in its turn', [other, row('a'), { ...report('b', 'w'), replyTo: { id: 'n' } }], { activations: [turn, work('w', { replyTo: 'n' })] }, 'a'],
      ['work of a shared turn that names no message', [other, report('a', 'w')], { activations: [turn, work('w', { replyTo: undefined })] }, { why: 'names none of them', ambiguous: true }],
      ['a launch whose work is not there yet', [row('line')], { launches: [{ message: 'm', kind: 'work', state: 'reserved' }] }, { why: 'has not ended' }],
      ['a thread still working', [row('line')], { jobs: [{ id: 'j', message: 'm', from: 't', ended: false }] }, { why: 'has not ended' }],
      ['the turn that tells a thread\'s result', [row('line'), row('a', { activationId: 'told', replyTo: undefined })], { activations: [turn, { id: 'told', ended: true, work: false, key: 'job:j:told' }], jobs: [{ id: 'j', message: 'm', from: 't', ended: true }] }, 'a']
    ]
    it.each(cases)('%s', (_name, list, receipts, expected) => {
      const rows = new Map([{ id: 'm', author: 'owner', kind: 'text', activationId: 't' }, ...list as Array<{ id: string }>].map((one) => [one.id, { row: one, seenAt: 200 }]))
      const answer = answerOf({ serverId: 'm', submittedAt: 100 }, rows, { activations: [turn], launches: [], jobs: [], ...receipts })
      if (typeof expected === 'string') expect(answer.row?.id).toBe(expected)
      else {
        expect(answer.row).toBeUndefined()
        expect(answer.why).toContain(expected.why)
        expect(Boolean(answer.ambiguous)).toBe(Boolean(expected.ambiguous))
      }
    })
  })

  it.each([
    ['the deadline comes first', { ended: false, timeoutMs: 5000 }, 'before the deadline: its turn has not ended', 5000],
    ['the turn ended with an error', { ended: true, timeoutMs: 60_000 }, 'only a status or an error', 60_000]
  ] as const)('never sends a reply to an answer that did not come: %s', async (_name, { ended, timeoutMs }, why) => {
    const sent: Array<[string, number]> = []
    const list: Array<Record<string, unknown>> = []
    vi.useFakeTimers()
    try {
      const startedAt = Date.now()
      const request = async (method: string, params: { text: string }) => {
        if (method === 'bots.get') return { summary: { chat: ended ? undefined : {} } }
        if (method === 'bots.chat.list') return { messages: [...list] }
        sent.push([params.text, Date.now() - startedAt])
        const message = { id: params.text, author: 'owner', kind: 'text', activationId: `turn-${params.text}` }
        list.push(message, { id: `${params.text}-reply`, author: 'bot', kind: params.text === 'ask' ? 'error' : 'text', text: 'Words.', activationId: message.activationId, replyTo: { id: params.text } })
        return { message }
      }
      const receipts = () => ({ activations: [{ id: 'turn-ask', ended, work: false }], launches: [], jobs: [] })
      const run = drive({ request }, BOT, [{ id: 'ask', atMs: 0, text: 'ask' }, { id: 'follow', atMs: 0, text: 'follow', replyToAnswer: 'ask' }, { id: 'aside', atMs: 3000, text: 'aside' }], { timeoutMs, unansweredMs: 2000, receipts })
      await vi.advanceTimersByTimeAsync(120_000)
      const { sends, outcome } = await run
      expect(outcome).toBe(ended ? 'quiet_with_unanswered' : 'timed_out')
      expect(sends[1]!.error).toContain(why)
      expect(sends[1]!.submittedAt).toBeNull()
      expect(sent).toEqual([['ask', 0], ['aside', 3000]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a scenario whose reply target is unknown, later or double', () => {
    const scenario = (message: Record<string, unknown>) => () => readScenario(JSON.stringify({ synthetic: true, messages: [{ id: 'a', atMs: 0, text: 'x' }, { id: 'b', atMs: 0, text: 'x', ...message }] }))
    expect(scenario({ replyToAnswer: 'c' })).toThrow('not before it')
    expect(scenario({ replyToAnswer: 'b' })).toThrow('not before it')
    expect(scenario({ replyToAnswer: 'a', replyTo: 'a' })).toThrow('not both')
    expect(scenario({ replyToAnswer: 'a' })).not.toThrow()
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

  it.each([
    ['replyToAnswer', false],
    ['replyToAnswer', true],
    ['replyTo', true]
  ] as const)('reports a lost %s link as a failure even if the bot answers (dependent message %s)', async (link, dependent) => {
    const list: Array<Record<string, unknown>> = []
    const request = async (method: string, params: { text: string }) => {
      if (method === 'bots.get') return { summary: {} }
      if (method === 'bots.chat.list') return { messages: [...list] }
      const message = { id: params.text, author: 'owner', kind: 'text', activationId: params.text }
      list.push(message, { ...message, id: params.text + '-reply', author: 'bot', text: 'Answer.' })
      return { message }
    }
    const receipts = () => ({ activations: list.filter((row) => row.author === 'owner').map(({ id }) => ({ id, ended: true })), launches: [], jobs: [] })
    const run = await drive({ request }, BOT, [
      { id: 'ask', atMs: 0, text: 'ask' },
      { id: 'pick', atMs: 0, text: 'pick', [link]: 'ask' },
      ...(dependent ? [{ id: 'edit', atMs: 0, text: 'edit', replyToAnswer: 'pick' }] : [])
    ], { receipts, pollMs: 1, quietMs: 5, timeoutMs: 3000 })
    expect(run.sends[1]!.error).toContain('without its link')
    expect(run.outcome).toBe('quiet_with_unanswered')
    expect(run.sends[1]!.serverId).toBe('pick')
    if (dependent) expect(run.sends[2]!.submittedAt).toBeNull()
  })

  it('counts a file reply but leaves a handoff with just an activity chip unanswered', async () => {
    const list: Array<Record<string, unknown>> = []
    const request = async (method: string, params: { text?: string }) => {
      if (method === 'bots.get') return { summary: {} }
      if (method === 'bots.chat.list') return { messages: [...list] }
      const message = { id: 'owner', author: 'owner', kind: 'text', activationId: 'turn', text: params.text }
      list.push(message, { id: 'chip', author: 'bot', kind: 'text', activationId: 'turn', text: '', chips: [{ icon: 'think', text: 'started', highlight: 'Fares' }] })
      list.push({ id: 'status', author: 'bot', kind: 'text', activationId: 'turn', text: 'Started.', systemLine: true })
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
