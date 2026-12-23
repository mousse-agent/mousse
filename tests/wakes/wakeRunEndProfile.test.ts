/**
 * A wake on a thread, through the real profile (`MmsProfileServices`): the run's end is told (its terminal `run.status`)
 * before its turn lets go of the thread, and a queued message can start the next run at once. The wake waiting on that
 * thread still fires, with the run that ended: its outcome comes from the terminal event, not from how the thread stands
 * when it is looked at.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { isThreadWakeRow, type ThreadWakePayload } from '../../src/mms/run/types'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

function profile(): MmsProfileServices {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-wake-run-end-')))
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.loadProfile(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() }
  )
  cleanup.push(() => services.stop())
  return services
}

/** A run of `threadId` in `running`, as the turn executor moves it. */
async function running(services: MmsProfileServices, threadId: string, key: string): Promise<string> {
  const sent = await services.runEngine.dispatch({ kind: 'send', threadId, clientRequestId: key, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  services.runEngine.markStarting(sent.runId)
  services.runEngine.markRunning(sent.runId)
  return sent.runId
}

describe('a wake on a thread whose run ends while its turn still holds the thread', () => {
  it('fires with that run\'s outcome, though the next run has already started', async () => {
    const services = profile()
    const watcher = services.threads.createThread('Reviewer')
    const worker = services.threads.createThread('Port the parser')
    const first = await running(services, worker.id, 'first')
    services.threadWakes.start()
    const set = await services.threadWakes.add(watcher.id, { brief: 'Review what the parser port wrote.', event: { kind: 'thread', threadId: worker.id } })
    const bots = services.personalBots ? vi.spyOn(services.personalBots, 'threadRunEnded') : undefined

    // The turn has not let go yet when its run's end is told; a queued message starts the next run straight after.
    let turnHeld = true
    const isTurnActive = services.orchestrator.isTurnActive.bind(services.orchestrator)
    vi.spyOn(services.orchestrator, 'isTurnActive').mockImplementation((threadId) => (threadId === worker.id && turnHeld) || isTurnActive(threadId))
    services.runEngine.markTerminal(first, 'failed', { error: 'tests failed' })
    turnHeld = false
    await running(services, worker.id, 'second')
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))

    const rows = services.runEngine.inbox.listForThread(watcher.id).filter(isThreadWakeRow)
    expect(rows.map((row) => (row.payload as ThreadWakePayload).wakeId)).toEqual([set.wakeId])
    expect((rows[0]!.payload as ThreadWakePayload).label).toBe('Following up · "Port the parser" failed')
    expect(services.threadWakes.list(watcher.id)).toEqual([])
    // A bot's wakes on the thread are told the same outcome.
    expect(bots).toBeDefined()
    expect(bots).toHaveBeenCalledWith(worker.id, expect.objectContaining({ status: 'failed' }))
  }, 60_000)
})

/**
 * A wake on a thread being done (`on: 'settled'`, the tools' default), through the real profile: it fires when nothing of
 * the thread is busy by the rule a subagent's result waits on (`childBusy`), no wake-up of its own is to come and its agent watches no pull request, looked
 * at when the thread's run ends, its background work changes, or it is archived.
 */
describe('a wake on a thread being done', () => {
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)) }
  const setUp = async () => {
    const services = profile()
    const watcher = services.threads.createThread('Reviewer')
    const worker = services.threads.createThread('Port the parser')
    const first = await running(services, worker.id, 'first')
    services.threadWakes.start()
    const set = await services.threadWakes.add(watcher.id, { brief: 'Review the parser port.', event: { kind: 'thread', threadId: worker.id, on: 'settled' } })
    const fired = () => services.runEngine.inbox.listForThread(watcher.id).filter(isThreadWakeRow).map((row) => [(row.payload as ThreadWakePayload).wakeId, (row.payload as ThreadWakePayload).label])
    return { services, watcher, worker, first, set, fired }
  }

  it('two threads waiting for each other to be done do not hold each other: the first to end wakes the other', async () => {
    const { services, watcher, worker, first, set, fired } = await setUp()
    const second = await running(services, watcher.id, 'watcher')
    const back = await services.threadWakes.add(worker.id, { brief: 'Check the review.', event: { kind: 'thread', threadId: watcher.id, on: 'settled' } })
    services.runEngine.markTerminal(second, 'completed')
    await settle()
    // The reviewer's only wake-up waits for the worker to be done: for the worker's own wake, the reviewer is done.
    expect(services.runEngine.inbox.listForThread(worker.id).filter(isThreadWakeRow).map((row) => (row.payload as ThreadWakePayload).wakeId)).toEqual([back.wakeId])
    // The worker now has that notice to answer, so the reviewer's wake on it still waits.
    services.runEngine.markTerminal(first, 'completed')
    await settle()
    expect(fired()).toEqual([])
    expect(services.threadWakes.list(watcher.id).map((wake) => wake.wakeId)).toEqual([set.wakeId])
  }, 60_000)

  it('a thread that watches a pull request is not done until the watch ends', async () => {
    const { services, worker, first, set, fired } = await setUp()
    vi.spyOn(services.pullRequestWatch, 'tick').mockResolvedValue()
    services.threads.updateThreadMeta(worker.id, { pullRequest: { host: 'github.com', nameWithOwner: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7', headRefName: 'parser', baseRefName: 'main', headRepository: 'acme/app', isCrossRepository: false, linkedAt: new Date().toISOString() } })
    services.pullRequestWatch.setMode(worker.id, 'wake')
    services.runEngine.markTerminal(first, 'completed')
    await settle()
    // The worker goes on by itself when its pull request changes, and its own row says it waits.
    expect(services.orchestrator.hasThreadWake(worker.id)).toBe(true)
    expect(fired()).toEqual([])
    services.pullRequestWatch.setMode(worker.id, 'off')
    await settle()
    expect(fired()).toEqual([[set.wakeId, 'Following up · "Port the parser" done']])
  }, 60_000)
})
