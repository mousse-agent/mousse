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
import { wakeFiredLabel } from '../../src/shared/bots/personal/wakes'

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
    MousseConfigStore.load(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID(), allowLegacyProjectData: false }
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

  it('a wake on the thread\'s archive sleeps through its run ending and fires the moment the thread is archived', async () => {
    const services = profile()
    const watcher = services.threads.createThread('Reviewer')
    const worker = services.threads.createThread('Port the parser')
    const first = await running(services, worker.id, 'first')
    services.threadWakes.start()
    const set = await services.threadWakes.add(watcher.id, { brief: 'Delete the parser port branch.', event: { kind: 'thread', threadId: worker.id, on: 'archived' } })
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)) }
    const wakeRows = () => services.runEngine.inbox.listForThread(watcher.id).filter(isThreadWakeRow)

    services.runEngine.markTerminal(first, 'completed')
    await settle()
    expect(wakeRows()).toEqual([])
    expect(services.threadWakes.list(watcher.id).map((wake) => wake.waitsFor)).toEqual(['when "Port the parser" is archived'])

    // No tick runs here: the archive itself looks at the wake.
    await services.orchestrator.archiveThread(worker.id, true)
    await settle()
    expect(wakeRows().map((row) => [(row.payload as ThreadWakePayload).wakeId, (row.payload as ThreadWakePayload).label]))
      .toEqual([[set.wakeId, 'Following up · "Port the parser" archived']])
    expect(services.threadWakes.list(watcher.id)).toEqual([])
  }, 60_000)

  it('waits for the run that worked when it was set: a queued message taken back does not wake it, and that run\'s end does', async () => {
    const services = profile()
    const watcher = services.threads.createThread('Reviewer')
    const worker = services.threads.createThread('Port the parser')
    const first = await running(services, worker.id, 'first')
    services.threadWakes.start()
    const set = await services.threadWakes.add(watcher.id, { brief: 'Review what the parser port wrote.', event: { kind: 'thread', threadId: worker.id } })
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)) }
    const wakeRows = () => services.runEngine.inbox.listForThread(watcher.id).filter(isThreadWakeRow)

    // A message queued behind the run, then taken back: its queued run ends cancelled (`removeQueuedItem`).
    const queued = await services.runEngine.dispatch({ kind: 'send', threadId: worker.id, clientRequestId: 'queued', source: 'gui' })
    if (queued.status !== 'accepted') throw new Error('send rejected')
    expect(services.runEngine.getRun(queued.runId)?.status).toBe('queued')
    services.runEngine.markTerminal(queued.runId, 'cancelled', { interruptedBy: 'user' })
    await settle()
    expect(wakeRows()).toEqual([])
    expect(services.threadWakes.list(watcher.id).map((wake) => wake.wakeId)).toEqual([set.wakeId])

    services.runEngine.markTerminal(first, 'completed')
    await settle()
    expect(wakeRows().map((row) => [(row.payload as ThreadWakePayload).wakeId, (row.payload as ThreadWakePayload).label]))
      .toEqual([[set.wakeId, wakeFiredLabel({ kind: 'thread', threadId: worker.id, status: 'completed', title: 'Port the parser' })]])
  }, 60_000)

  it('set while a failed run\'s turn still saves it, with a message queued behind: taking that message back fires it with the failed run, not as cancelled', async () => {
    const services = profile()
    const watcher = services.threads.createThread('Reviewer')
    const worker = services.threads.createThread('Port the parser')
    const first = await running(services, worker.id, 'first')
    const queued = await services.runEngine.dispatch({ kind: 'send', threadId: worker.id, clientRequestId: 'queued', source: 'gui' })
    if (queued.status !== 'accepted') throw new Error('send rejected')
    // The run fails; its turn still holds the thread while it saves its checkpoint.
    const isTurnActive = services.orchestrator.isTurnActive.bind(services.orchestrator)
    vi.spyOn(services.orchestrator, 'isTurnActive').mockImplementation((threadId) => threadId === worker.id || isTurnActive(threadId))
    vi.spyOn(services.orchestrator, 'activeTurnRunId').mockImplementation((threadId) => threadId === worker.id ? first : undefined)
    services.runEngine.markTerminal(first, 'failed', { error: 'tests failed' })
    expect(services.runEngine.getRun(queued.runId)?.status).toBe('queued')
    services.threadWakes.start()
    const set = await services.threadWakes.add(watcher.id, { brief: 'Review what the parser port wrote.', event: { kind: 'thread', threadId: worker.id } })

    services.runEngine.markTerminal(queued.runId, 'cancelled', { interruptedBy: 'user' })
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    const rows = services.runEngine.inbox.listForThread(watcher.id).filter(isThreadWakeRow)
    expect(rows.map((row) => [(row.payload as ThreadWakePayload).wakeId, (row.payload as ThreadWakePayload).label]))
      .toEqual([[set.wakeId, wakeFiredLabel({ kind: 'thread', threadId: worker.id, status: 'failed', title: 'Port the parser' })]])
  }, 60_000)
})

/**
 * A wake on a thread being done (`on: 'settled'`, the tools' default), through the real profile: it fires when nothing of
 * the thread is busy by the rule a subagent's result waits on (`childBusy`) and no wake-up of its own is to come, looked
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

  it('fires as the thread\'s run ends when nothing else of it is busy', async () => {
    const { services, first, set, fired } = await setUp()
    expect(set.label).toBe('when "Port the parser" is done')
    services.runEngine.markTerminal(first, 'completed')
    await settle()
    expect(fired()).toEqual([[set.wakeId, 'Following up · "Port the parser" done']])
  }, 60_000)

  it('does not fire when the turn ends while a monitor runs, and fires once the monitor ends', async () => {
    const { services, watcher, worker, first, set, fired } = await setUp()
    const monitor = services.monitors.startMonitor({ threadId: worker.id, description: 'Watch the build', cwd: tmpdir(), command: `"${process.execPath}" -e "setInterval(() => {}, 1000)"` })
    services.runEngine.markTerminal(first, 'completed')
    await settle()
    expect(fired()).toEqual([])
    expect(services.threadWakes.list(watcher.id).map((wake) => wake.wakeId)).toEqual([set.wakeId])
    // The agent stops it itself: no notice follows, and nothing else keeps the thread busy.
    services.monitors.stop(worker.id, monitor.id)
    await settle()
    expect(fired()).toEqual([[set.wakeId, 'Following up · "Port the parser" done']])
  }, 60_000)

  it('waits while the thread\'s own wake-up is to come, and fires when it is cancelled', async () => {
    const { services, worker, first, set, fired } = await setUp()
    const own = await services.threadWakes.add(worker.id, { brief: 'Check the nightly.', dueAt: new Date(Date.now() + 60 * 60_000).toISOString() })
    services.runEngine.markTerminal(first, 'completed')
    await settle()
    expect(fired()).toEqual([])
    services.threadWakes.cancel(worker.id, own.wakeId)
    await settle()
    expect(fired()).toEqual([[set.wakeId, 'Following up · "Port the parser" done']])
  }, 60_000)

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

  it('a background command that ends by itself leaves its notice for the thread to answer: the wake waits for that', async () => {
    const { services, watcher, worker, first, set, fired } = await setUp()
    const command = services.monitors.startBackground({ threadId: worker.id, description: 'Build', cwd: tmpdir(), command: `"${process.execPath}" -e "0"` })
    services.runEngine.markTerminal(first, 'completed')
    for (let i = 0; i < 200 && services.monitors.list(worker.id).some((view) => view.id === command.id); i++) await new Promise((resolve) => setTimeout(resolve, 25))
    expect(services.monitors.has(worker.id)).toBe(false)
    await settle()
    // Its end notice waits to start the thread's next turn, so the thread is not done yet.
    expect(services.runEngine.inbox.listForThread(worker.id).some((row) => row.status === 'pending')).toBe(true)
    expect(fired()).toEqual([])
    expect(services.threadWakes.list(watcher.id).map((wake) => wake.wakeId)).toEqual([set.wakeId])
  }, 60_000)

  it('fires as soon as the thread is archived, saying so', async () => {
    const { services, worker, set, fired } = await setUp()
    services.monitors.keepWorking({ threadId: worker.id, reason: 'Waiting on the build' })
    await services.orchestrator.archiveThread(worker.id, true)
    await settle()
    expect(fired()).toEqual([[set.wakeId, 'Following up · "Port the parser" archived']])
  }, 60_000)
})
