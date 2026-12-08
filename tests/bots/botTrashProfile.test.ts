/**
 * PR 6 §4 through the real profile: trashing a thread of a working bot ends its activation and
 * stops its run before the trash's own idle check, so the trash is not refused. Ordinary threads
 * are trashed as before. Deleting a bot (Bot Phase 1 §5.3.3) archives its threads, and the purge
 * 30 days later deletes them for good.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { dispatchMethod } from '../../src/mms/protocol/handlers'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { ResourceLifecycleStore } from '../../src/mms/lifecycle/ResourceLifecycleStore'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function profile(domains = new DomainHandlerRegistry(), profileId = randomUUID(), at?: string): MmsProfileServices {
  const home = at ?? realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-trash-')))
  if (!at) cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.load(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains, installationHome: home, profileId, allowLegacyProjectData: false }
  )
  cleanup.push(() => services.stop())
  return services
}

describe('a bot\'s threads from an earlier build', () => {
  it('leave the thread lists once bots.db opens, though the bot never runs again', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-marks-')))
    cleanup.push(() => rmSync(home, { recursive: true, force: true }))
    const profileId = randomUUID()
    const first = profile(undefined, profileId, home)
    const store = (first as unknown as { botStore: BotStore }).botStore
    // Made before threads were marked: listed like any other thread.
    const thread = first.threads.ensureExecutionThread('bot:old-helper', 'Old helper')
    const other = first.threads.createThread('Mine', undefined, undefined, { started: true })
    expect(first.threads.getThread(thread.id)?.botOwned).toBeUndefined()
    store.ensureRegistry('old-helper')
    store.setHomeThread('old-helper', thread.id)
    store.putThread({ threadId: thread.id, botId: 'old-helper', role: 'home', key: 'home' })
    const updatedAt = first.threads.getThread(thread.id)!.updatedAt
    await first.stop()
    const reopened = profile(undefined, profileId, home)
    expect(reopened.threads.getThread(thread.id)).toMatchObject({ botOwned: true, updatedAt })
    expect(reopened.threads.getThread(other.id)?.botOwned).toBeUndefined()
    expect(reopened.threads.listThreads().find((entry) => entry.id === thread.id)?.botOwned).toBe(true)
  }, 60_000)

  it('are found with one read of the lists, not one per bot thread, so opening stays fast as threads add up', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-marks-')))
    cleanup.push(() => rmSync(home, { recursive: true, force: true }))
    const profileId = randomUUID()
    const first = profile(undefined, profileId, home)
    const store = (first as unknown as { botStore: BotStore }).botStore
    const threads = 40
    const botThreads = 40
    for (let i = 0; i < threads; i++) first.threads.createThread(`Mine ${i}`, undefined, undefined, { started: true })
    const listed = first.threads.ensureExecutionThread('bot:old-helper', 'Old helper')
    store.ensureRegistry('old-helper')
    store.setHomeThread('old-helper', listed.id)
    store.putThread({ threadId: listed.id, botId: 'old-helper', role: 'home', key: 'home' })
    // Most of a long-lived profile's bot threads are no longer listed anywhere.
    for (let i = 1; i < botThreads; i++) store.putThread({ threadId: randomUUID(), botId: 'old-helper', role: 'activation', key: `gone-${i}` })
    await first.stop()
    const reads = vi.spyOn(ResourceLifecycleStore.prototype, 'get')
    const reopened = profile(undefined, profileId, home)
    const count = reads.mock.calls.length
    reads.mockRestore()
    expect(reopened.threads.getThread(listed.id)?.botOwned).toBe(true)
    // Reading the lists once per bot thread made this threads × botThreads (1600 here).
    expect(count).toBeLessThan(3 * (threads + botThreads))
  }, 60_000)
})

describe('trashing a working bot\'s thread through the profile', () => {
  it('ends the activation, stops its run, and moves the thread to the trash', async () => {
    const services = profile()
    const bots = services.personalBots!
    const store = (services as unknown as { botStore: BotStore }).botStore
    const home = services.threads.ensureExecutionThread('bot:site-editor', 'Site editor')
    const thread = services.threads.ensureExecutionThread('bot:site-editor:act:a1', 'Site editor: go', undefined, { parentTaskId: home.id })
    store.ensureRegistry('site-editor')
    store.setHomeThread('site-editor', home.id)
    store.putThread({ threadId: home.id, botId: 'site-editor', role: 'home', key: 'home' })
    store.putThread({ threadId: thread.id, botId: 'site-editor', role: 'activation', key: 'main', activationId: 'act_1' })
    store.insertActivation({ id: 'act_1', botId: 'site-editor', revision: 'r', grantDigest: 'g', trigger: { kind: 'manual', input: 'go' }, idempotencyKey: 'manual:1', status: 'running', createdAt: new Date().toISOString() }, {})
    store.moveActivation('act_1', ['running'], 'running', { threadId: thread.id })
    const sent = await services.runEngine.sendWithStart({ kind: 'send', threadId: thread.id, clientRequestId: 'act_1:d1', source: 'bot' }, (runId) => ({ kind: 'bot', runId, threadId: thread.id, activationId: 'act_1', dispatchN: 1 }))
    if (sent.status !== 'accepted') throw new Error('not accepted')
    store.insertDispatch({ activationId: 'act_1', n: 1, kind: 'start', clientRequestId: 'act_1:d1', threadId: thread.id, prompt: { text: 'go' }, policyDigest: 'g' })
    store.setDispatchRun('act_1', 1, sent.runId)
    services.runEngine.markStarting(sent.runId)
    services.runEngine.markRunning(sent.runId)
    // The bot's turn is live: the profile counts it as active work until its thread is stopped.
    const orchestrator = services.orchestrator as unknown as { getOwnedActivity(): Record<string, number>; stopThread(threadId: string, ...rest: unknown[]): Promise<unknown> }
    let live = true
    const activity = orchestrator.getOwnedActivity.bind(orchestrator)
    orchestrator.getOwnedActivity = () => ({ ...activity(), ...(live ? { [`bot-turn:${thread.id}`]: 1 } : {}) })
    orchestrator.stopThread = async (threadId: string) => {
      if (threadId !== thread.id) return
      live = false
      services.runEngine.markTerminal(sent.runId, 'interrupted', { interruptedBy: 'user' })
    }

    await services.trashThread(thread.id)
    expect(bots.getActivation('act_1')).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    expect(services.runEngine.getRun(sent.runId)!.status).not.toBe('running')
    expect(services.threads.lifecycleStore.get(thread.id)?.state).not.toBe('active')
  }, 60_000)

  it('an ordinary thread is trashed as before', async () => {
    const services = profile()
    const thread = services.threads.createThread('Plain thread')
    await services.trashThread(thread.id)
    expect(services.threads.lifecycleStore.get(thread.id)?.state).not.toBe('active')
  }, 60_000)
})

/** A real profile with one approved bot and a running activation (runtime checks stubbed; no turn runs). */
async function withBot() {
  const domains = new DomainHandlerRegistry()
  const profileId = randomUUID()
  const services = profile(domains, profileId)
  vi.spyOn(services.harness, 'checkPolicy').mockReturnValue({ ok: true })
  vi.spyOn(services.harness, 'nativeToolNames').mockReturnValue({ ok: true, names: [] })
  cleanup.push(() => vi.restoreAllMocks())
  const bots = services.personalBots!
  // The seams the lead wires in `MmsProfileServices` (WP3's model resolver, #681's archive, WP6's purge), as fakes.
  const purged: string[] = []
  const host = (bots as unknown as { host: BotEngineHost }).host
  host.models = { resolve: async () => ({ selection: { instanceId: 'pi:test', model: 'test' } }), markLimited: () => {} }
  host.archiveThread = (threadId) => { services.threads.setThreadArchived(threadId, true) }
  host.memory = { list: () => ({ entries: [], gauge: '' }), forget: () => ({ redacted: [] }), edit: () => { throw new Error('unused') }, export: async () => ({ files: [] }), reindex: async () => {}, purge: async (botId) => { purged.push(botId) } }
  const definition: BotDefinition = {
    format: 2, id: 'review-bot', name: 'Review bot', description: 'test', look: { colour: 'coral', accessory: 'none' },
    owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
    main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto', depth: 'normal' } },
    context: [], triggers: { manual: true },
    permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
  }
  const draft = bots.save(definition)
  bots.publish(definition.id, draft.draftHash)
  bots.approve(definition.id, botManifestDigest(definition.permissions))
  const activation = await bots.activate({ botId: definition.id, input: 'test', clientRequestId: 'one' })
  const home = (services as unknown as { botStore: BotStore }).botStore.registry('review-bot')!.homeThreadId!
  return { services, bots, activation, home, domains, profileId, purged }
}

describe('round 2: the trash cancels bot work only when it is accepted', () => {
  it('a stale trash is refused and leaves the activation running', async () => {
    const { services, bots, activation } = await withBot()
    const record = services.threads.lifecycleStore.require(activation.threadId!)
    await expect(services.trashThread(record.taskId, 'stale-trash', record.generation + 1)).rejects.toMatchObject({ code: 'stale' })
    expect(services.threads.lifecycleStore.require(record.taskId).state).toBe('active')
    expect(bots.getActivation(activation.id).status).toBe('running')
  }, 60_000)

  it('replaying an old, completed trash after a restore leaves new work alone', async () => {
    const { services, bots, activation, home } = await withBot()
    await bots.stop(activation.id)
    await services.trashThread(home, 'first-trash')
    await services.restoreThread(home, 'restore')
    const next = await bots.activate({ botId: 'review-bot', input: 'new', clientRequestId: 'two' })
    expect(next.status).toBe('running')
    await services.trashThread(home, 'first-trash')
    expect(services.threads.lifecycleStore.require(home).state).toBe('active')
    expect(bots.getActivation(next.id).status).toBe('running')
  }, 60_000)

  it('a provider stop that never settles is bounded: the trash is refused busy and nothing moves', async () => {
    const { services, bots, activation } = await withBot()
    ;(bots as unknown as { host: { quiesceTimeoutMs?: number } }).host.quiesceTimeoutMs = 300
    // The bot's run is live, and its provider stop never settles.
    const runId = services.runEngine.listRuns(activation.threadId!)[0].runId
    services.runEngine.markStarting(runId)
    services.runEngine.markRunning(runId)
    vi.spyOn(services.orchestrator, 'stopThread').mockImplementation(() => new Promise(() => {}))
    await expect(services.trashThread(activation.threadId!)).rejects.toMatchObject({ code: 'busy' })
    expect(services.threads.lifecycleStore.require(activation.threadId!).state).not.toBe('trashed')
  }, 60_000)
})

describe('deleting a bot through the real request path (archive, then the 30-day purge)', () => {
  it('archives its threads now and deletes them for good once 30 days have passed', async () => {
    const { services, bots, activation, home, domains, profileId, purged } = await withBot()
    registerPersonalBotMethods(domains, () => bots.service)
    const result = await dispatchMethod({ mms: services, connection: { id: 'test', binding: { profileId, epoch: 1 }, capabilities: new Set() } } as never, 'bots.delete', { botId: 'review-bot' }) as { purgeAt: string }
    expect(Date.parse(result.purgeAt) - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60_000)
    expect(bots.getActivation(activation.id).status).toBe('cancelled')
    // Kept, archived: it leaves every list but is not purged yet.
    expect(services.threads.getThread(home)?.archivedAt).toBeTruthy()
    expect(services.threads.lifecycleStore.get(home)?.state ?? 'active').not.toBe('purged')
    expect(bots.service.list().bots).toEqual([])
    expect(await bots.sweepDeleted(Date.now())).toEqual([])
    expect(purged).toEqual([])
    // Thirty days later the sweep deletes the threads for good and purges the memory, once.
    expect(await bots.sweepDeleted(Date.now() + 31 * 24 * 60 * 60_000)).toEqual(['review-bot'])
    // The delete answers once the threads are in the trash; storage cleanup removes them right after.
    await services.storageCleanup.deletesSettled()
    expect(services.threads.lifecycleStore.require(home).state).toBe('purged')
    expect(purged).toEqual(['review-bot'])
    expect(await bots.sweepDeleted(Date.now() + 32 * 24 * 60 * 60_000)).toEqual([])
    expect(purged).toEqual(['review-bot'])
  }, 60_000)
})

describe('round 3: a running bot holding its thread\'s execution lease', () => {
  it('an accepted trash stops the bot, then trashes the thread', async () => {
    const { services, bots, activation } = await withBot()
    const threadId = activation.threadId!
    const run = services.runEngine.listRuns(threadId)[0]
    services.runEngine.markStarting(run.runId)
    services.runEngine.markRunning(run.runId)
    // The real turn lease, as `executeTurn` holds it; stopping the turn lets go of it and ends the run.
    let lease = tryAcquireExecutionLease(services.threads.getThreadDir(threadId), { source: 'orchestrator' })
    expect(lease).not.toBeNull()
    cleanup.push(() => { if (lease) releaseExecutionLeaseHandle(lease) })
    let live = true
    const stop = vi.spyOn(services.orchestrator, 'stopThread').mockImplementation(async () => {
      live = false
      if (lease) releaseExecutionLeaseHandle(lease)
      lease = null
      services.runEngine.markTerminal(run.runId, 'interrupted', { interruptedBy: 'user' })
      return undefined as never
    })
    vi.spyOn(services.orchestrator, 'getOwnedActivity').mockImplementation(() => (live ? { [`bot-turn:${threadId}`]: 1 } : {}))
    await services.trashThread(threadId, 'trash-running-bot')
    expect(stop).toHaveBeenCalled()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    expect(services.threads.lifecycleStore.require(threadId).state).toBe('trashed')
  }, 60_000)

  it('a trash refused by other work leaves the bot running', async () => {
    const { services, bots, activation } = await withBot()
    const stop = vi.spyOn(services.orchestrator, 'stopThread')
    // Work of the whole profile (an automation's turn, tied to no thread): the trash is refused at admission. An
    // ordinary turn in another thread no longer refuses it (`MmsProfileServices.deleteGuard`).
    vi.spyOn(services.orchestrator, 'getOwnedWork').mockReturnValue([{ label: 'scheduled-turn', scope: null }])
    await expect(services.trashThread(activation.threadId!, 'refused-trash')).rejects.toMatchObject({ code: 'busy' })
    expect(stop).not.toHaveBeenCalled()
    expect(bots.getActivation(activation.id).status).toBe('running')
    expect(services.threads.lifecycleStore.require(activation.threadId!).state).toBe('active')
  }, 60_000)

  it('a turn in another thread does not refuse the trash: the bot is stopped and its thread trashed', async () => {
    const { services, bots, activation } = await withBot()
    const other = services.threads.createThread('Mine, still working', undefined, undefined, { started: true })
    // Another thread's turn and an MCP call it makes, both counted under that thread.
    vi.spyOn(services.orchestrator, 'getOwnedWork').mockReturnValue([{ label: 'turn', scope: { threadIds: [other.id] } }])
    vi.spyOn(services.mcpManager, 'getActiveWork').mockReturnValue([{ label: 'mcp-call', scope: { threadIds: [other.id] } }])
    const stop = vi.spyOn(services.orchestrator, 'stopThread')
    await services.trashThread(activation.threadId!, 'trash-beside-other-work')
    expect(services.threads.lifecycleStore.require(activation.threadId!).state).toBe('trashed')
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    // Only the bot's own thread was stopped.
    expect(stop.mock.calls.map((call) => call[0])).not.toContain(other.id)
    expect(services.threads.lifecycleStore.get(other.id)?.state ?? 'active').toBe('active')
  }, 60_000)

  it('a deleted bot\'s threads are deleted for good while a turn in another thread runs', async () => {
    const { services, bots, home, domains, profileId, purged } = await withBot()
    registerPersonalBotMethods(domains, () => bots.service)
    await dispatchMethod({ mms: services, connection: { id: 'test', binding: { profileId, epoch: 1 }, capabilities: new Set() } } as never, 'bots.delete', { botId: 'review-bot' })
    const other = services.threads.createThread('Mine, still working', undefined, undefined, { started: true })
    vi.spyOn(services.orchestrator, 'getOwnedWork').mockReturnValue([{ label: 'turn', scope: { threadIds: [other.id] } }])
    // The 30-day sweep trashes the bot's threads through `BotEngineHost.trashThread` (the one delete, for good).
    expect(await bots.sweepDeleted(Date.now() + 31 * 24 * 60 * 60_000)).toEqual(['review-bot'])
    // The delete answers once the threads are in the trash; storage cleanup removes them right after.
    await services.storageCleanup.deletesSettled()
    expect(services.threads.lifecycleStore.require(home).state).toBe('purged')
    expect(purged).toEqual(['review-bot'])
    expect(services.threads.getThread(other.id)).toBeDefined()
  }, 60_000)
})
