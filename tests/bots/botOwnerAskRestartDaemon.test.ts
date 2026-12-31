/**
 * A saved ask's work carried on across a real restart (issue #2541, docs/plans/bot-owner-ask-continuation.md, rule 4):
 * the whole daemon (`MousseMainService`) over a temporary home, stopped while the ask's thread runs and booted again
 * from the same files. Nothing is marked or granted by hand after the reboot: the Run Engine's boot recovery ends the
 * run, the bot's job pass delivers its notice, and the bot's turn calls `thread_send` over the daemon's own MCP server.
 *
 * The provider is scripted (a stand-in for the bot's and the thread's model, as the other daemon tests do): a real
 * provider cannot be made to stop at a chosen point mid-run, or to make the same tool calls on every run, and these tests
 * must never sign in to anyone's account. Everything past the provider is the shipped code.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { callTool, type Mcp, type ToolCallResult } from '../run/appToolVendorFixture'

vi.setConfig({ testTimeout: 120_000 })

const MODEL = { instanceId: 'pi:openai', model: 'gpt-replay' }
const BOT = 'restart-bot'
const OWNER_TEXT = 'Fix the login page.'

/** A model reply: what the turn says, or a turn the daemon's stop cuts off (`hold`). */
type Reply = string | { hold: true }

/**
 * The scripted provider: each turn gets the Mousse MCP server its bridge attached, with the turn token stamped on each
 * call, as Claude Code calls Mousse's tools. `script` is its model.
 */
class ScriptedRuntime implements ProviderAdapter {
  readonly driver = 'pi' as const
  // As Pi's engine runs under Mousse: Mousse runs and contains every tool, so a bot's turn may run on it.
  readonly capabilities: ProviderAdapter['capabilities'] = { humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true, rollback: 'none', fork: 'portable', events: 'rich', containment: 'strong', historyInjection: 'prompt', mcp: true, childPolicy: 'enforced' }

  constructor(private readonly script: (input: TurnInput, mcp: Mcp) => Promise<Reply>) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const providerRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    const bridge = host.bridge
    if (!bridge?.mcp) throw new Error('expected the turn to carry the Mousse MCP server')
    const reply = await this.script(input, { ...bridge.mcp, turnToken: bridge.turnToken })
    const result = (text: string, aborted: boolean): TurnResult => ({
      text, aborted, modelName: 'scripted', totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted', nativeMessages: [], providerRef
    })
    if (typeof reply !== 'string') {
      // Held until the daemon stops under it: the turn never ends on its own.
      await new Promise<void>((resolve) => {
        if (input.signal.aborted) return resolve()
        input.signal.addEventListener('abort', () => resolve(), { once: true })
        held.add(resolve)
      })
      return result('', true)
    }
    sink.text({ phase: 'complete', content: reply, contentIndex: 0 })
    return result(reply, false)
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

/** Turns still held when a test ends: released so nothing waits past it. */
const held = new Set<() => void>()
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const resolve of held) resolve()
  held.clear()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

interface Call { daemon: number; tool: string; result: ToolCallResult }

async function world(chatScript?: (input: TurnInput, mcp: Mcp) => Promise<Reply>, vision = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-owner-ask-restart-')))
  const previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  cleanup.push(() => {
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
  const folder = join(home, 'project')
  mkdirSync(folder)

  /** Every tool call the bot made, with its result, by daemon. */
  const calls: Call[] = []
  /** What each turn on the ask's thread was asked, by daemon. */
  const jobTurns: Array<{ daemon: number; prompt: string }> = []
  /** `mms`: the daemon booted last (the notice's turn may start while it boots). */
  const state = { daemon: 0, mms: undefined as MousseMainService | undefined, jobThread: undefined as string | undefined, projectId: '', ask: undefined as string | undefined }
  /** Runs before the notice's turn sends: where the owner's Stop or a revoke lands. */
  let beforeRecovery: ((mms: MousseMainService) => Promise<unknown> | unknown) | undefined
  let recovery: ToolCallResult | undefined
  let attempted = false

  const call = async (daemon: number, mcp: Mcp, tool: string, args: Record<string, unknown>) => {
    const result = await callTool(mcp, tool, args)
    calls.push({ daemon, tool, result })
    return result
  }
  const script = (daemon: number) => async (input: TurnInput, mcp: Mcp): Promise<Reply> => {
    if (input.threadId === state.jobThread) {
      jobTurns.push({ daemon, prompt: input.prompt })
      // The first daemon stops while the ask's work runs; on the next boot it finishes.
      return daemon === 1 ? { hold: true } : 'Fixed the login page.'
    }
    if (!state.jobThread && input.prompt.includes(OWNER_TEXT)) {
      const saved = await call(daemon, mcp, 'asks_save', { asks: [OWNER_TEXT] })
      state.ask = (JSON.parse(saved.text!) as { asks: Array<{ ask: string }> }).asks[0]!.ask
      const created = await call(daemon, mcp, 'thread_create', { kind: 'thread', ask: state.ask, title: 'Login page', message: OWNER_TEXT, projectId: state.projectId })
      state.jobThread = (JSON.parse(created.text!) as { threadId: string }).threadId
      return 'Started on the login page.'
    }
    // The job's notice after the reboot: it carries the work on, as told.
    if (daemon === 2 && state.jobThread && !attempted && input.prompt.includes(state.jobThread)) {
      attempted = true
      await beforeRecovery?.(state.mms!)
      try {
        recovery = await call(daemon, mcp, 'thread_send', { threadId: state.jobThread, content: 'Carry on where you stopped.' })
      } catch (error) {
        // A turn whose credential went with its grant reaches no tool at all.
        recovery = { status: 0, isError: true, text: error instanceof Error ? error.message : String(error) }
      }
      return recovery.isError || recovery.error ? 'I could not carry it on.' : 'Carried on.'
    }
    return 'Noted.'
  }

  const boot = async (daemon: number) => {
    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    let stopped = false
    const stop = async () => {
      if (stopped) return
      stopped = true
      await mms.stop()
    }
    cleanup.push(stop)
    let instances: unknown = { [MODEL.instanceId]: { driver: 'pi', enabled: true } }
    const harness = testHarness({
      drivers: [adapterDriver(new ScriptedRuntime(chatScript ?? script(daemon)), { toolControl: 'exact', botControl: 'exact', runtime: { configured: () => true, models: () => [{ id: MODEL.model, label: MODEL.model, images: vision }] } })],
      instances: new ProviderInstanceService({ store: { read: () => ({ instances }), write: (next) => { instances = next.instances } } }),
      profileHome: home
    })
    mms.harness = harness
    mms.orchestrator.setHarness(harness)
    // The bot engine checks its turns against the same gateway the orchestrator runs them on.
    const host = (mms.personalBots as unknown as { host: BotEngineHost }).host
    host.models = { resolve: async () => ({ selection: MODEL }), markLimited: () => {} }
    host.harness = harness
    mms.settings.set({ provider: { instanceId: MODEL.instanceId, llmProvider: 'openai', model: MODEL.model } })
    state.daemon = daemon
    state.mms = mms
    await mms.start()
    return { mms, stop, store: (mms as unknown as { botStore: BotStore }).botStore }
  }

  return {
    home, folder, calls, jobTurns, state, boot,
    get recovery() { return recovery },
    set beforeRecovery(fn: typeof beforeRecovery) { beforeRecovery = fn }
  }
}

const definition: BotDefinition = {
  format: 2, id: BOT, name: 'Restart bot', description: 'test', look: { colour: 'coral', accessory: 'none' },
  owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
  main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
  context: [], triggers: { manual: true },
  permissions: { tools: [], appTools: [BOT_THREADS_PERMISSION], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 600_000 }, audience: 'owner' }
}

/** The first daemon: the owner asks, the bot saves the ask and starts it, and the daemon stops while that work runs. */
async function launchAndStop(w: Awaited<ReturnType<typeof world>>) {
  const first = await w.boot(1)
  const bots = first.mms.personalBots!
  const draft = bots.save(definition)
  bots.publish(BOT, draft.draftHash)
  bots.approve(BOT, botManifestDigest(definition.permissions))
  w.state.projectId = first.mms.projects.openProject(w.folder).id
  await bots.service.chatSend({ botId: BOT, text: OWNER_TEXT, clientRequestId: `owner-${randomUUID()}` })
  await vi.waitFor(() => expect(w.jobTurns).toHaveLength(1), { timeout: 30_000 })
  const threadId = w.state.jobThread!
  const [firstRun] = first.mms.runEngine.store.listRuns(threadId, { limit: 5 })
  expect(firstRun!.status).toBe('running')
  const [job] = first.store.jobsOfOwnerAsk(BOT, w.state.ask!)
  expect(job).toMatchObject({ threadId, ownerAsk: w.state.ask })
  await first.stop()
  return { threadId, firstRun: firstRun!.runId, jobId: job!.id, ask: w.state.ask! }
}

/** What the owner did in the chat: their messages and taps. */
const ownerActions = (store: BotStore) => store.all("SELECT provenance FROM bot_activations WHERE bot_id = ? AND provenance IN ('owner_message', 'owner_tap')", BOT)

describe('a saved ask\'s work across a real restart (issue #2541)', () => {
  it('the job\'s notice after the reboot carries the cut-off run on once, on the same job, ask and thread, with nothing from the owner', async () => {
    const w = await world()
    const before = await launchAndStop(w)

    const second = await w.boot(2)
    const runs = () => second.mms.runEngine.store.listRuns(before.threadId, { limit: 10 })
    await vi.waitFor(() => expect(runs().some((run) => run.status === 'completed')).toBe(true), { timeout: 30_000 })

    // Boot recovery cut the first run off; the notice's turn recovered exactly that run, once.
    const [recovered, cut, ...older] = runs()
    expect(older).toEqual([])
    expect(cut).toMatchObject({ runId: before.firstRun, status: 'interrupted', outcome: expect.objectContaining({ interruptedBy: 'daemon_restart' }) })
    expect(recovered).toMatchObject({ status: 'completed', outcome: expect.objectContaining({ continuationOf: before.firstRun }) })
    expect(w.recovery?.isError).toBeFalsy()
    expect(JSON.parse(w.recovery!.text!)).toMatchObject({ ask: before.ask, runId: recovered!.runId, job: { jobId: before.jobId } })
    expect(w.jobTurns.map((turn) => turn.daemon)).toEqual([1, 2])

    // The same job and ask; nothing new from the owner after the reboot (one message, no tap), and nothing held for them.
    const jobs = second.store.jobsOfOwnerAsk(BOT, before.ask)
    expect(jobs.map((job) => job.id)).toEqual([before.jobId])
    expect(ownerActions(second.store)).toEqual([{ provenance: 'owner_message' }])
    expect(second.mms.questions.listPendingForThread(before.threadId)).toEqual([])
    expect(w.calls.filter((entry) => entry.daemon === 2).map((entry) => entry.tool)).toEqual(['thread_send'])
  })

  /** The rebooted daemon once the notice's turn has tried to carry the work on and every bot turn has ended. */
  async function afterNotice(w: Awaited<ReturnType<typeof world>>, before: Awaited<ReturnType<typeof launchAndStop>>) {
    const second = await w.boot(2)
    await vi.waitFor(() => {
      expect(w.recovery).toBeDefined()
      expect(second.store.all("SELECT 1 FROM bot_activations WHERE bot_id = ? AND status IN ('queued', 'running')", BOT)).toEqual([])
    }, { timeout: 30_000 })
    const runs = second.mms.runEngine.store.listRuns(before.threadId, { limit: 10 })
    // Nothing carried the work on: the cut-off run is still the thread's last, and its model never ran again.
    expect(runs.map((run) => [run.runId, run.status])).toEqual([[before.firstRun, 'interrupted']])
    expect(w.jobTurns.map((turn) => turn.daemon)).toEqual([1])
    expect(second.store.jobsOfOwnerAsk(BOT, before.ask).map((job) => job.id)).toEqual([before.jobId])
    return second
  }

  it('a revoked grant after the reboot, before the notice\'s turn acts, still holds: nothing is recovered', async () => {
    const w = await world()
    const before = await launchAndStop(w)
    w.beforeRecovery = (mms) => mms.personalBots!.revoke(BOT)
    await afterNotice(w, before)
    expect(w.recovery!.isError).toBe(true)
    expect(JSON.parse(w.recovery!.text!)).toMatchObject({ refused: { code: 'not_granted' } })
  })
})

describe('a saved local work result reaches its owner through the bot chat', () => {
  const request = 'Find the install folder and check that the game launches.'
  const brief = 'Check the synthetic install folder.'
  const answer = 'The install folder is D:/new-install, and the game launches.'
  const partial = 'I found D:/new-install. I still need to check that the game launches.'

  // The work's own report is the reply (issue #3620, rule 10): no turn of its own rewrites it, and it closes the saved
  // request when it ends with the ask-complete marker. Inputs: a report that finishes the request, one that doesn't,
  // and one that lands after the owner cleared the chat.
  it.each(['complete', 'partial', 'clear during work'] as const)('handles %s', async (scenario) => {
    let workId: string | undefined
    let ask: string | undefined
    let item: string | undefined
    let other: string | undefined
    let settled: ToolCallResult | undefined
    let receipt: ToolCallResult | undefined
    let listed: ToolCallResult | undefined
    let source: string | undefined
    let premature: ToolCallResult | undefined
    let workerStarted = false
    let releasesWork!: () => void
    const workWait = new Promise<void>((resolve) => { releasesWork = resolve })
    held.add(releasesWork)
    const run = await world(async (input, mcp) => {
      if (input.prompt.includes(brief)) {
        workerStarted = true
        expect(input.prompt).toContain('[ASK_COMPLETE]')
        // Only its report closes the request, never the work before it lands.
        premature = await callTool(mcp, 'item_save', { id: item, state: 'done' })
        if (scenario === 'partial') {
          receipt = await callTool(mcp, 'item_save', { id: item, reliesOn: { claim: 'A successful launch is required.', source } })
          listed = await callTool(mcp, 'item_list', { query: item })
          const found = JSON.parse((await callTool(mcp, 'item_save', { id: item, found: { claim: 'The folder moved to another drive.', source } })).text!)
          const target = found.related.items.find((entry: { item: string }) => entry.item.split('@')[0] === other)
          settled = await callTool(mcp, 'item_save', { id: item, affects: { finding: found.evidence.found, items: [target.item] } })
        }
        if (scenario === 'clear during work') await workWait
        return scenario === 'partial' ? partial : `${answer}\n[ASK_COMPLETE]`
      }
      if (input.prompt.includes(request) && !workId) {
        const saved = await callTool(mcp, 'asks_save', { asks: [request, 'Write the backup guide.'] })
        const [first, second] = (JSON.parse(saved.text!) as { asks: Array<{ ask: string; item: string }> }).asks
        ;({ ask, item } = first!)
        other = second!.item
        source = `j${daemon.store.get("SELECT seq FROM bot_journal WHERE bot_id = ? AND kind = 'owner_msg' ORDER BY seq DESC LIMIT 1", BOT)?.seq}`
        const created = await callTool(mcp, 'thread_create', { kind: 'subagent', ask, title: 'Install folder', brief })
        workId = (JSON.parse(created.text!) as { workId: string }).workId
        return 'I started the Work item. I will send the result when it comes back.'
      }
      return 'Noted.'
    })
    const daemon = await run.boot(1)
    const bots = daemon.mms.personalBots!
    const draft = bots.save(definition)
    bots.publish(BOT, draft.draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))
    const { message } = await bots.service.chatSend({ botId: BOT, text: request, clientRequestId: randomUUID() })
    const replies = () => bots.service.chatList(BOT).messages.filter((entry) => entry.author === 'bot')
    const cleared = scenario === 'clear during work'
    if (cleared) {
      await vi.waitFor(() => expect(workerStarted).toBe(true), { timeout: 30_000 })
      await bots.service.chatClear(BOT, 'local')
      releasesWork()
    }
    const expected = scenario === 'partial' ? partial : answer
    await vi.waitFor(() => expect(replies().filter((entry) => entry.text === expected)).toHaveLength(1), { timeout: 30_000 })
    expect(premature?.text).toContain('closes this item when its report lands')
    if (scenario === 'partial') {
      expect(receipt?.text).toContain('reliesOn')
      const ref = JSON.parse(receipt!.text!).evidence.reliesOn
      const launch = daemon.store.get('SELECT request_key FROM bot_owner_ask_launches WHERE work_id = ?', workId!)
      expect(JSON.parse(listed!.text!).asks[0].evidence).toMatchObject([{ ref, source, kind: 'reliesOn' }])
      expect(listed?.text).not.toContain('A successful launch')
      const row = daemon.store.get('SELECT json, activation_id FROM bot_journal WHERE seq = ?', Number(ref.slice(1)))
      expect(row?.activation_id).toBe(workId)
      expect(JSON.parse(String(row?.json))).toMatchObject({ ask, item, attempt: launch!.request_key })
      // The work itself settled what its finding affects: the other request holds a review, and nothing was started for it.
      const { finding, items } = JSON.parse(settled!.text!).affects
      expect(items[0]).toMatch(new RegExp(`^${other}@`))
      expect(JSON.parse(String(daemon.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', BOT, `review:${finding.slice(1)}:${other}`)?.value))).toMatchObject({ status: 'pending' })
      expect(daemon.store.all("SELECT 1 FROM bot_activations WHERE bot_id = ? AND lane = 'run'", BOT)).toHaveLength(1)
    }
    // One message from each turn: the handoff's short line, then the work's report under the owner's request.
    const report = replies().find((entry) => entry.text === expected)!
    expect(report).toMatchObject({ kind: 'run_report', activationId: workId })
    expect(report.replyTo?.id).toBe(cleared ? undefined : message.id)
    expect(replies().filter((entry) => entry.activationId === workId).map((entry) => entry.text)).toEqual([expected])
    expect(replies().filter((entry) => entry.text.includes('I started the Work item.'))).toHaveLength(cleared ? 0 : 1)
    expect(daemon.store.all("SELECT 1 FROM bot_activations WHERE bot_id = ? AND idempotency_key LIKE 'job:work-reply:%'", BOT)).toEqual([])
    const itemState = JSON.parse(String(daemon.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', BOT, `item:${item!.slice(1)}`)?.value)).state
    if (scenario === 'partial') expect(itemState).not.toBe('done')
    else expect(itemState).toBe('done')
  })
})

describe('two saved asks on one thread, over the whole daemon', () => {
  const SECOND = 'Write the release notes.'

  /** The first ask's run works on its thread, and the second waits there behind it. */
  async function waiting() {
    const FIRST = 'Fix the login page.'
    let threadId: string | undefined
    const asks: string[] = []
    const turns: string[] = []
    let stopped: ToolCallResult | undefined
    const w = await world(async (input, mcp) => {
      if (input.threadId === threadId) {
        turns.push(input.prompt)
        return turns.length === 1 ? { hold: true } : 'Wrote the release notes.'
      }
      const save = async (text: string) => {
        const saved = await callTool(mcp, 'asks_save', { asks: [text] })
        asks.push((JSON.parse(saved.text!) as { asks: Array<{ ask: string }> }).asks[0]!.ask)
        return asks.at(-1)
      }
      if (input.prompt.includes(FIRST) && !asks.length) {
        const created = await callTool(mcp, 'thread_create', { kind: 'thread', ask: await save(FIRST), title: 'Work', message: FIRST, projectId: w.state.projectId })
        threadId = (JSON.parse(created.text!) as { threadId: string }).threadId
        return 'Started.'
      }
      if (input.prompt.includes(SECOND) && asks.length === 1) {
        const sent = await callTool(mcp, 'thread_send', { threadId, ask: await save(SECOND), content: SECOND })
        return sent.isError ? `Not sent: ${sent.text}` : 'It waits there.'
      }
      if (input.prompt.includes('Stop the login work.') && !stopped) {
        const active = w.state.mms!.runEngine.getActiveRun(threadId!)!.runId
        stopped = await callTool(mcp, 'thread_stop', { threadId, runId: active })
        return 'Stopped.'
      }
      return '[SILENT]'
    })
    const daemon = await w.boot(1)
    const bots = daemon.mms.personalBots!
    const draft = bots.save(definition)
    bots.publish(BOT, draft.draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))
    w.state.projectId = daemon.mms.projects.openProject(w.folder).id
    const say = (text: string) => bots.service.chatSend({ botId: BOT, text, clientRequestId: randomUUID() })
    const runs = () => daemon.mms.runEngine.store.listRuns(threadId!, { limit: 10 }).reverse()
    await say(FIRST)
    await vi.waitFor(() => expect(turns).toHaveLength(1), { timeout: 30_000 })
    await say(SECOND)
    await vi.waitFor(() => expect(runs()).toHaveLength(2), { timeout: 30_000 })
    const [first, second] = runs()
    expect([first!.status, second!.status]).toEqual(['running', 'queued'])
    await vi.waitFor(() => {
      expect(daemon.store.jobsOfOwnerAsk(BOT, asks[1]!)).toHaveLength(1)
      // The chat turn that sent it is over: from here only the Stop or the withdrawal under test acts on it.
      expect(daemon.store.all("SELECT 1 FROM bot_activations WHERE bot_id = ? AND status IN ('queued', 'running')", BOT)).toEqual([])
    }, { timeout: 30_000 })
    return { daemon, bots, threadId: threadId!, asks, turns, say, runs, first, second }
  }

  it('taking "use your threads" from the bot withdraws the ask that waits, and it never runs', async () => {
    const { daemon, bots, threadId, turns, runs } = await waiting()
    bots.withdrawThreadMessages(BOT)
    expect(runs()[1]!.status).toBe('cancelled')
    expect(runs()[0]!.status).toBe('running')
    expect(daemon.mms.orchestrator.listQueue(threadId).filter((item) => item.content.includes(SECOND))).toEqual([])
    expect(turns).toHaveLength(1)
  })

  // Who stops A while B waits behind it: the person in the thread, or the bot when its owner tells it to.
  it.each(['person', 'bot'] as const)('a Stop of the first by the %s leaves the second waiting, and it runs exactly once', async (who) => {
    const { daemon, threadId, asks, turns, say, runs, first, second } = await waiting()
    if (who === 'person') await daemon.mms.orchestrator.stopThread(threadId, 'user', { starter: 'local', runId: first!.runId, clientRequestId: 'person-stop' })
    else await say('Stop the login work.')
    await vi.waitFor(() => expect(runs()[1]!.status).toBe('completed'), { timeout: 30_000 })
    // The same Stop again reaches nothing newer.
    if (who === 'person') await daemon.mms.orchestrator.stopThread(threadId, 'user', { starter: 'local', runId: first!.runId, clientRequestId: 'person-stop' })
    await vi.waitFor(() => expect(daemon.store.jobsOfOwnerAsk(BOT, asks[1]!)[0]).toMatchObject({ state: 'done' }), { timeout: 30_000 })
    expect(runs().map((run) => [run.runId, run.status])).toEqual([[first!.runId, 'interrupted'], [second!.runId, 'completed']])
    expect(turns.filter((prompt) => prompt.includes(SECOND))).toHaveLength(1)
    expect(daemon.store.jobsOfOwnerAsk(BOT, asks[0]!)[0]).toMatchObject({ state: 'stopped' })
  })

  it.each(['person', 'bot'] as const)('what a person queued behind both, after a Stop by the %s', async (who) => {
    const { daemon, threadId, turns, say, runs, first } = await waiting()
    const { orchestrator } = daemon.mms
    orchestrator.enqueueForThread(threadId, 'My own words.', { starter: 'local' })
    const mine = () => orchestrator.listQueue(threadId).find((item) => item.content.includes('My own words.'))
    if (who === 'person') await orchestrator.stopThread(threadId, 'user', { starter: 'local', runId: first!.runId, clientRequestId: 'person-stop' })
    else await say('Stop the login work.')
    await vi.waitFor(() => expect(runs()[1]!.status).toBe('completed'), { timeout: 30_000 })
    if (who === 'bot') {
      // A bot's Stop holds it only until the thread runs again, as its tool says.
      await vi.waitFor(() => expect(turns.some((prompt) => prompt.includes('My own words.'))).toBe(true), { timeout: 30_000 })
      return
    }
    // The second ask's run is its own: it does not send what the person's Stop held for them.
    await vi.waitFor(() => expect(daemon.mms.runEngine.getActiveRun(threadId)).toBeFalsy(), { timeout: 30_000 })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(mine()).toMatchObject({ state: 'pending', heldAfterStop: true })
    expect(turns.some((prompt) => prompt.includes('My own words.'))).toBe(false)
    // Their next message carries the thread on, and it with it.
    void orchestrator.send({ content: 'Carry on.' }, false, { threadId, source: 'gui', starter: 'local' })
    await vi.waitFor(() => expect(turns.some((prompt) => prompt.includes('My own words.'))).toBe(true), { timeout: 30_000 })
  })
})

/**
 * Every reply of a thread reaches its bot, and through it the owner, once: as it comes though a subagent of the thread
 * still works, at the end, and after a follow-up. The stand-in bot passes on each answer it is given, so what the chat
 * shows is what the bot was told.
 */
it('the owner hears each reply of a thread the bot started once: beside its working subagent, at the end and after a follow-up', async () => {
  let threadId: string | undefined
  let projectId = ''
  let release = () => {}
  const reviewed = new Promise<void>((resolve) => { release = resolve })
  cleanup.push(() => release())
  const w = await world(async (input, mcp) => {
    const { prompt } = input
    if (prompt.includes('REVIEW-BRIEF')) {
      if (input.threadId !== threadId) {
        await reviewed
        return 'Review: looks good.'
      }
    }
    if (input.threadId === threadId) {
      if (prompt.includes('Check it once more')) return 'Reply three: checked again.'
      if (prompt.includes('Review: looks good.')) return 'Reply two: page A is fixed.'
      const sub = await callTool(mcp, 'thread_create', { kind: 'subagent', title: 'Reviewer', message: 'REVIEW-BRIEF', workspace: 'shared' })
      expect(sub.isError, sub.text).toBeFalsy()
      return 'Reply one: which color?'
    }
    const answer = [...prompt.matchAll(/<quoted from="its answer">\s*([^\n]+)/g)].map((match) => match[1]!)
    if (answer.length) return `Heard: ${answer.join(' + ')}`
    if (prompt.includes('Fix page A')) {
      const made = await callTool(mcp, 'thread_create', { kind: 'thread', title: 'Page A', message: 'Fix page A', projectId })
      threadId = (JSON.parse(made.text!) as { threadId: string }).threadId
      return 'Started.'
    }
    if (prompt.includes('Once more please')) {
      await callTool(mcp, 'thread_send', { threadId, content: 'Check it once more.' })
      return 'Asked.'
    }
    return '[SILENT]'
  })
  const daemon = await w.boot(1)
  const bots = daemon.mms.personalBots!
  bots.publish(BOT, bots.save(definition).draftHash)
  bots.approve(BOT, botManifestDigest(definition.permissions))
  projectId = daemon.mms.projects.openProject(w.folder).id
  const heard = () => bots.service.chatList(BOT, { limit: 100 }).messages.map((message) => message.text).filter((text) => text.startsWith('Heard:'))
  const say = (text: string) => bots.service.chatSend({ botId: BOT, text, clientRequestId: randomUUID() })

  await say('Fix page A')
  await vi.waitFor(() => expect(heard()).toEqual(['Heard: Reply one: which color?']), { timeout: 30_000 })
  release()
  await vi.waitFor(() => expect(heard()).toHaveLength(2), { timeout: 30_000 })
  await say('Once more please')
  await vi.waitFor(() => expect(heard()).toHaveLength(3), { timeout: 30_000 })
  // A late look at the thread, as each upkeep pass takes, tells nothing again. A notice is saved as it is made.
  const notices = () => daemon.store.all("SELECT id FROM bot_activations WHERE idempotency_key LIKE 'job:%'").length
  const before = notices()
  await bots.maintain()
  expect(notices()).toBe(before)
  expect(heard()).toEqual(['Heard: Reply one: which color?', 'Heard: Reply two: page A is fixed.', 'Heard: Reply three: checked again.'])
  expect(daemon.store.openJobsOn(threadId!)).toEqual([])
})
