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
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import { BOT_CHAT_IMAGE_HINT, rewriteBotChatImagePrompt } from '../../src/mms/bots/chat/BotChatService'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { callTool, listTools, type Mcp, type ToolCallResult } from '../run/appToolVendorFixture'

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
  readonly capabilities: ProviderAdapter['capabilities'] = { steer: 'none', interrupt: true, rollback: 'none', fork: 'portable', events: 'rich', containment: 'strong', historyInjection: 'prompt', mcp: true, childPolicy: 'enforced' }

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
    host.context.nativeHistoryAfterTurn(reply)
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
      drivers: [{ ...adapterDriver(new ScriptedRuntime(chatScript ?? script(daemon)), { toolControl: 'exact', runtime: { configured: () => true, models: () => [{ id: MODEL.model, label: MODEL.model, images: vision }] } }), botAuthority: () => true }],
      instances: new ProviderInstanceService({ store: { read: () => ({ instances, seedVersion: 1 }), write: (next) => { instances = next.instances } } }),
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
  main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto', depth: 'normal' } },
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

  it('the owner\'s Stop after the reboot, before the notice\'s turn acts, still holds: nothing is recovered', async () => {
    const w = await world()
    const before = await launchAndStop(w)
    w.beforeRecovery = (mms) => mms.orchestrator.stopThread(before.threadId, 'user', { clientRequestId: `stop-${randomUUID()}` })
    await afterNotice(w, before)
    expect(w.recovery!.isError).toBe(true)
    expect(w.recovery!.text).toMatch(/stopped after the restart cut it off, so only your owner restarts it\. Nothing was sent/)
  })

  it('a revoked grant after the reboot, before the notice\'s turn acts, still holds: nothing is recovered', async () => {
    const w = await world()
    const before = await launchAndStop(w)
    w.beforeRecovery = (mms) => mms.personalBots!.revoke(BOT)
    await afterNotice(w, before)
    expect(w.recovery!.isError).toBe(true)
    expect(JSON.parse(w.recovery!.text!)).toMatchObject({ refused: { code: 'not_granted' } })
  })
})

describe('owner screenshots in bot chat', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII='

  it.each([
    { label: 'no images inlined leaves hint unchanged', total: 1, inlined: [] as string[], contains: 'call view_chat_attachment', excludes: 'included directly' },
    { label: 'single image inlined swaps hint to direct note', total: 1, inlined: ['a.png'], contains: 'The attached picture is included directly', excludes: 'To inspect a picture attached here, call view_chat_attachment' },
    { label: 'two images inlined swaps hint to plural direct note', total: 2, inlined: ['a.png', 'b.png'], contains: 'The attached pictures are included directly', excludes: 'To inspect a picture attached here, call view_chat_attachment' },
    { label: 'partial inline names included file and keeps fallback hint', total: 2, inlined: ['a.png'], contains: 'Included directly in this message: a.png.', excludes: 'The attached picture is included directly' }
  ])('rewriteBotChatImagePrompt: $label', ({ total, inlined, contains, excludes }) => {
    const base = `Look at this\n\nAttached files:\n- a.png: /files/a.png\n\n${BOT_CHAT_IMAGE_HINT}`
    const rewritten = rewriteBotChatImagePrompt(base, total, inlined)
    expect(rewritten).toContain('- a.png: /files/a.png')
    expect(rewritten).toContain(contains)
    expect(rewritten).not.toContain(excludes)
  })

  it.each([true, false])('delivers a single attached PNG inline when vision is on and preserves view_chat_attachment safety (vision: %s)', async (vision) => {
    const results: ToolCallResult[] = []
    const prompts: string[] = []
    const seenImages: Array<TurnInput['images']> = []
    const tools: string[][] = []
    const w = await world(async (input, mcp) => {
      prompts.push(input.prompt)
      seenImages.push(input.images)
      tools.push(await listTools(mcp))
      const path = input.prompt.match(/^- sample[.]png: (.+)$/m)?.[1]
      if (!path) return 'Screenshot path missing.'
      results.push(await callTool(mcp, 'view_chat_attachment', { path }))
      const original = join(w.folder, 'sample.png')
      results.push(await callTool(mcp, 'view_chat_attachment', { path: original }))
      if (vision) {
        // Even a path from the message cannot be used to read a different file linked into its place.
        rmSync(path)
        linkSync(original, path)
        results.push(await callTool(mcp, 'view_chat_attachment', { path }))
      }
      return input.images?.some((img) => img.data === png && img.mimeType === 'image/png') ? 'I see the screenshot.' : 'Image unavailable.'
    }, vision)
    const { mms } = await w.boot(1)
    mms.settings.set({ agentAccess: { computerUse: false } })
    const bots = mms.personalBots!
    const draft = bots.save(definition)
    bots.publish(BOT, draft.draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))
    const path = join(w.folder, 'sample.png')
    writeFileSync(path, Buffer.from(png, 'base64'))
    const { message: sent } = await bots.service.chatSend({ botId: BOT, text: 'What is in this screenshot?', attachments: [{ name: 'sample.png', path }], clientRequestId: randomUUID() })
    const reply = vision ? 'I see the screenshot.' : 'Image unavailable.'
    const answers = () => bots.service.chatList(BOT).messages.filter((message) => message.replyTo?.id === sent.id)
    await vi.waitFor(() => expect(answers()).toHaveLength(1), { timeout: 30_000 })
    expect(answers()[0]).toMatchObject({ author: 'bot', text: reply })
    expect(prompts).toHaveLength(1)
    expect(tools[0]?.includes('view_chat_attachment')).toBe(vision)
    if (vision) {
      expect(seenImages[0]).toEqual([{ name: 'sample.png', mimeType: 'image/png', data: png }])
      expect(prompts[0]).toContain('The attached picture is included directly')
      expect(prompts[0]).not.toContain('To inspect a picture attached here, call view_chat_attachment')
      expect(results[0]?.content).toContainEqual({ type: 'image', data: png, mimeType: 'image/png' })
    } else {
      expect(seenImages[0]).toBeUndefined()
      expect(prompts[0]).toContain('call view_chat_attachment')
      expect(results[0]?.content?.some((part) => part.type === 'image')).toBeFalsy()
    }
    expect(results).toHaveLength(vision ? 3 : 2)
    for (const refused of results.slice(1)) {
      expect(refused.isError).toBe(true)
      expect(refused.content?.some((part) => part.type === 'image')).toBeFalsy()
    }
    expect(bots.service.chatList(BOT).messages.filter((message) => message.kind === 'ask')).toEqual([])
    expect(bots.launchedThreads(BOT)).toEqual([])
  })

  it('inlines up to 2 images alongside non-image files, keeps 3+ image batches path-only for lazy reading, and skips non-raster files', async () => {
    const prompts: string[] = []
    const seenImages: Array<TurnInput['images']> = []
    const toolReads: ToolCallResult[] = []
    const w = await world(async (input, mcp) => {
      prompts.push(input.prompt)
      seenImages.push(input.images)
      if (!input.images?.length) {
        const thirdPath = input.prompt.match(/^- img3[.]png: (.+)$/m)?.[1]
        if (thirdPath) toolReads.push(await callTool(mcp, 'view_chat_attachment', { path: thirdPath }))
      }
      return `Saw ${input.images?.length ?? 0} inline.`
    }, true)
    const { mms } = await w.boot(1)
    const bots = mms.personalBots!
    const draft = bots.save(definition)
    bots.publish(BOT, draft.draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))

    const p1 = join(w.folder, 'img1.png')
    const p2 = join(w.folder, 'img2.png')
    const p3 = join(w.folder, 'img3.png')
    const txt = join(w.folder, 'notes.txt')
    const fake = join(w.folder, 'fake.png')
    writeFileSync(p1, Buffer.from(png, 'base64'))
    writeFileSync(p2, Buffer.from(png, 'base64'))
    writeFileSync(p3, Buffer.from(png, 'base64'))
    writeFileSync(txt, 'hello')
    writeFileSync(fake, 'not actually a png')

    // Case 1: 2 PNGs + 1 text file -> both PNGs inlined, all 3 saved paths kept.
    const first = await bots.service.chatSend({
      botId: BOT, text: 'Check both and the notes.',
      attachments: [{ name: 'img1.png', path: p1 }, { name: 'img2.png', path: p2 }, { name: 'notes.txt', path: txt }],
      clientRequestId: randomUUID()
    })
    await vi.waitFor(() => expect(bots.service.chatList(BOT).messages.some((m) => m.replyTo?.id === first.message.id)).toBe(true), { timeout: 30_000 })
    expect(seenImages[0]?.map((img) => img.name)).toEqual(['img1.png', 'img2.png'])
    expect(prompts[0]).toContain('- notes.txt: ')
    expect(prompts[0]).toContain('The attached pictures are included directly')

    // Case 2: 3 PNGs -> batch stays path-only (no inline images), view_chat_attachment reads on demand.
    const second = await bots.service.chatSend({
      botId: BOT, text: 'Hand these three to a worker.',
      attachments: [{ name: 'img1.png', path: p1 }, { name: 'img2.png', path: p2 }, { name: 'img3.png', path: p3 }],
      clientRequestId: randomUUID()
    })
    await vi.waitFor(() => expect(bots.service.chatList(BOT).messages.some((m) => m.replyTo?.id === second.message.id)).toBe(true), { timeout: 30_000 })
    expect(seenImages[1]).toBeUndefined()
    expect(prompts[1]).toContain('call view_chat_attachment')
    expect(toolReads[0]?.content).toContainEqual({ type: 'image', data: png, mimeType: 'image/png' })

    // Case 3: 1 valid PNG + 1 disguised non-raster .png -> partial inline names the real PNG and keeps fallback hint.
    const third = await bots.service.chatSend({
      botId: BOT, text: 'Check these two.',
      attachments: [{ name: 'img1.png', path: p1 }, { name: 'fake.png', path: fake }],
      clientRequestId: randomUUID()
    })
    await vi.waitFor(() => expect(bots.service.chatList(BOT).messages.some((m) => m.replyTo?.id === third.message.id)).toBe(true), { timeout: 30_000 })
    expect(seenImages[2]?.map((img) => img.name)).toEqual(['img1.png'])
    expect(prompts[2]).toContain('Included directly in this message: img1.png.')
    expect(prompts[2]).toContain('call view_chat_attachment')
  })

  it('keeps a GIF path-only for a model that accepts WebP but not GIF', async () => {
    const seen: Array<Pick<TurnInput, 'prompt' | 'images'>> = []
    const reads: ToolCallResult[] = []
    const w = await world(async (input, mcp) => {
      seen.push({ prompt: input.prompt, images: input.images })
      const path = input.prompt.match(/^- moving[.]gif: (.+)$/m)?.[1]
      if (path) reads.push(await callTool(mcp, 'view_chat_attachment', { path }))
      return 'Done.'
    }, true)
    const { mms } = await w.boot(1)
    vi.spyOn(mms.harness.catalog, 'promptImages').mockImplementation((_instanceId, _modelId, mimeType) => mimeType !== 'image/gif')
    const bots = mms.personalBots!
    const draft = bots.save(definition)
    bots.publish(BOT, draft.draftHash)
    bots.approve(BOT, botManifestDigest(definition.permissions))
    const path = join(w.folder, 'moving.gif')
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
    writeFileSync(path, Buffer.concat([gif, Buffer.alloc(4 * 1024 * 1024)]))

    const sent = await bots.service.chatSend({ botId: BOT, text: 'Look at this GIF.', attachments: [{ name: 'moving.gif', path }], clientRequestId: randomUUID() })
    await vi.waitFor(() => expect(bots.service.chatList(BOT).messages.some((message) => message.replyTo?.id === sent.message.id)).toBe(true), { timeout: 30_000 })
    expect(seen[0]?.images).toBeUndefined()
    expect(seen[0]?.prompt).toContain('call view_chat_attachment')
    expect(reads[0]?.content).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/webp' }))
  })
})


describe('a saved local work result reaches its owner through the bot chat', () => {
  const request = 'Find the install folder and check that the game launches.'
  const brief = 'Check the synthetic install folder.'
  const correction = 'That path is wrong. Use the new install folder.'
  const oldFinding = 'Worker found C:/old-install.'
  const newFinding = 'Worker verified D:/new-install.'
  const answer = 'The install folder is D:/new-install, and the game launches.'

  const partial = 'I found D:/new-install. I still need to check that the game launches.'
  it.each(['delivery', 'correction', 'empty reply', 'two empty replies', 'partial', 'stop', 'clear during work', 'clear during reply', 'forget history'] as const)('handles %s', async (scenario) => {
    let workId: string | undefined
    let ask: string | undefined
    let item: string | undefined
    let noticed = 0
    let workerStarted = false
    let releasesOld!: () => void
    let releasesCorrection!: () => void
    const oldWait = new Promise<void>((resolve) => { releasesOld = resolve })
    const correctionWait = new Promise<void>((resolve) => { releasesCorrection = resolve })
    held.add(releasesOld)
    held.add(releasesCorrection)
    const run = await world(async (input, mcp) => {
      if (input.prompt.includes('Its findings follow.') || input.prompt.includes('The prior reply did not supply an answer.')) {
        noticed++
        if ((scenario === 'correction' || scenario === 'stop') && noticed === 1) {
          expect(input.prompt).toContain(scenario === 'correction' ? oldFinding : newFinding)
          await oldWait
          return 'The old install folder is C:/old-install.'
        }
        if ((scenario === 'clear during reply' || scenario === 'forget history') && noticed === 1) {
          await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }))
          return 'This reply was cancelled by the chat clear.'
        }
        if (scenario === 'empty reply' && noticed === 1) return 'Done.'
        expect(input.prompt).toContain(newFinding)
        if (scenario === 'two empty replies') return ''
        const premature = await callTool(mcp, 'item_save', { id: item, state: 'done' })
        expect(premature.text).toContain('closes this item when it delivers the answer')
        expect(input.prompt).toContain(request)
        return scenario === 'partial' ? partial : `${answer}\n[ASK_COMPLETE]`
      }
      if (input.prompt.includes('The owner added while you worked:')) {
        expect(input.prompt).toContain(correction)
        return newFinding
      }
      if (input.prompt.includes(brief)) {
        workerStarted = true
        if (scenario === 'clear during work') await oldWait
        return scenario === 'correction' ? oldFinding : newFinding
      }
      if (input.prompt.includes(correction)) {
        await correctionWait
        const note = await callTool(mcp, 'thread_send', { runId: workId, intent: 'note', content: correction })
        expect(note.isError).toBeFalsy()
        return '[SILENT]'
      }
      if (input.prompt.includes(request) && !workId) {
        const saved = await callTool(mcp, 'asks_save', { asks: [request] })
        ;({ ask, item } = (JSON.parse(saved.text!) as { asks: Array<{ ask: string; item: string }> }).asks[0]!)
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
    if (scenario === 'correction') {
      await vi.waitFor(() => expect(noticed).toBe(1), { timeout: 30_000 })
      await bots.service.chatSend({ botId: BOT, text: correction, clientRequestId: randomUUID() })
      releasesOld()
      await vi.waitFor(() => {
        const notice = daemon.store.activationByKey(`job:work-reply:${workId}:1`)
        expect(notice?.status).toBe('done')
      }, { timeout: 30_000 })
      expect(replies().map((entry) => entry.text)).not.toContain('The old install folder is C:/old-install.')
      releasesCorrection()
    }
    if (scenario === 'stop') {
      await vi.waitFor(() => expect(noticed).toBe(1), { timeout: 30_000 })
      expect(bots.service.get(BOT).summary.work?.map((entry) => entry.id)).toContain(workId)
      expect(await bots.service.workStop(BOT, workId!)).toEqual({ stopped: true })
      releasesOld()
      await vi.waitFor(() => expect(daemon.store.activationByKey(`job:work-reply:${workId}:1`)?.status).toBe('done'), { timeout: 30_000 })
      expect(replies().map((entry) => entry.text)).not.toContain('The old install folder is C:/old-install.')
      expect(daemon.store.activation(workId!)?.status).toBe('cancelled')
      return
    }
    if (scenario === 'forget history') {
      await vi.waitFor(() => expect(noticed).toBe(1), { timeout: 30_000 })
      await bots.service.memoryWipe(BOT, 'saved')
      expect(replies()).toEqual([])
      expect(bots.service.get(BOT).summary.work?.map((entry) => entry.id) ?? []).not.toContain(workId)
      expect(noticed).toBe(1)
      return
    }
    const cleared = scenario === 'clear during work' || scenario === 'clear during reply'
    if (cleared) {
      await vi.waitFor(() => expect(scenario === 'clear during work' ? workerStarted : noticed > 0).toBe(true), { timeout: 30_000 })
      await bots.service.chatClear(BOT)
      releasesOld()
    }
    const expected = scenario === 'two empty replies' ? newFinding : scenario === 'partial' ? partial : answer
    await vi.waitFor(() => expect(replies().filter((entry) => entry.text === expected)).toHaveLength(1), { timeout: 30_000 })
    expect(replies().find((entry) => entry.text === expected)?.replyTo?.id).toBe(cleared ? undefined : message.id)
    // Its result turn wrote the reply: it names the work it answers, so the chat's live bubble for that work becomes it.
    expect(replies().find((entry) => entry.text === expected)?.forWork).toBe(workId)
    if (cleared) expect(replies().map((entry) => entry.text)).toEqual([answer])
    // The handoff's one short line is posted once, as its reply; the work's report is the answer.
    expect(replies().filter((entry) => entry.text.includes('I started the Work item.'))).toHaveLength(cleared ? 0 : 1)
    expect(daemon.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', BOT, `managed-work:${workId}`)).toBeUndefined()
    const itemState = JSON.parse(String(daemon.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', BOT, `item:${item!.slice(1)}`)?.value)).state
    if (scenario === 'partial' || scenario === 'two empty replies') expect(itemState).not.toBe('done')
    else expect(itemState).toBe('done')
    expect(replies().some((entry) => entry.kind === 'run_report' || entry.text === 'Done.' || entry.text === oldFinding)).toBe(false)
    if (expected !== newFinding) expect(replies().some((entry) => entry.text === newFinding)).toBe(false)
    const extraTurn = ['correction', 'empty reply', 'two empty replies', 'clear during reply'].includes(scenario)
    expect(noticed).toBe(extraTurn ? 2 : 1)
  })
})
