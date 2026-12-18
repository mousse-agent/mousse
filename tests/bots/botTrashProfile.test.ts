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
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'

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
})
