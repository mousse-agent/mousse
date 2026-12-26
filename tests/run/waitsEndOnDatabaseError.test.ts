/**
 * A wait whose database read fails ends with that error, and leaves nothing behind that reads again. An error thrown from
 * a timer instead reaches the service's handler for unexpected errors, which stops the service and every profile (#3768).
 *
 * Inputs: each wait (a run, a worktree's setup, a sent note); what meets the failing read (the poll, a change of the run,
 * the time running out, the caller going away); a closed database and a read that fails while the database stays open.
 * The last tests start the service and archive or remove a second profile while a wait of its is open.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { noteDelivery, postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import { waitOnRun, type RunWaitDeps } from '../../src/mms/run/runWait'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

/** What nothing caught: in the service, the first of these shuts it down. */
let uncaught: unknown[]
let previous: NodeJS.UncaughtExceptionListener[]
const onUncaught = (error: unknown): void => { uncaught.push(error) }
beforeEach(() => {
  uncaught = []
  previous = process.listeners('uncaughtException')
  process.removeAllListeners('uncaughtException')
  process.on('uncaughtException', onUncaught)
})
afterEach(() => {
  process.off('uncaughtException', onUncaught)
  for (const listener of previous) process.on('uncaughtException', listener)
  vi.restoreAllMocks()
})

/** How a wait ended, or `open` when it has not within two seconds. */
const endOf = (wait: Promise<unknown>): Promise<string> => Promise.race([
  wait.then((value) => `answered ${JSON.stringify(value)}`, (error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`),
  new Promise<string>((done) => { setTimeout(() => done('open'), 2_000) })
])

describe('a wait whose database read fails', () => {
  let f: DelegationFixture
  beforeEach(() => { f = delegationFixture() })
  afterEach(() => { f.dispose() })

  const FAR = 60_000
  it.each([
    { meets: 'the poll', pollMs: 10, timeoutMs: FAR, fail: (close: () => void) => close() },
    { meets: 'the time running out', pollMs: FAR, timeoutMs: 40, fail: (close: () => void) => close() },
    { meets: 'the caller going away', pollMs: FAR, timeoutMs: FAR, fail: (close: () => void, caller: AbortController) => { close(); caller.abort() } }
  ])('a run is waited for and the database closes: $meets ends the wait with the reason', async ({ pollMs, timeoutMs, fail }) => {
    const run = await f.runningRun('t')
    const caller = new AbortController()
    const ended = endOf(waitOnRun({ engine: f.engine, waitingOnPerson: () => 0, queued: () => 0, pollMs }, { threadId: 't', runId: run.runId, timeoutMs, resultMaxChars: 100, signal: caller.signal }))
    fail(() => f.db.close(), caller)
    expect(await ended).toBe('failed: Profile database is closed.')
    expect(uncaught).toEqual([])
  })

  it('a run is waited for and the read after its change fails: the wait ends with the reason and reads no more', async () => {
    const run = await f.runningRun('t')
    let broken = false
    let reads = 0
    const engine: RunWaitDeps['engine'] = {
      store: f.engine.store,
      getActiveRun: (id) => f.engine.getActiveRun(id),
      listRuns: (id, options) => f.engine.listRuns(id, options),
      getRun: (id) => {
        reads += 1
        if (broken) throw new Error('disk I/O error')
        return f.engine.getRun(id)
      }
    }
    const ended = endOf(waitOnRun({ engine, waitingOnPerson: () => 0, queued: () => 0, pollMs: 60_000 }, { threadId: 't', runId: run.runId, timeoutMs: 60_000, resultMaxChars: 100 }))
    broken = true
    f.finish(run.runId)
    expect(await ended).toBe('failed: disk I/O error')
    const after = reads
    await f.runningRun('t')
    expect(reads).toBe(after)
    expect(uncaught).toEqual([])
  })

  it('a sent note is waited for and the database closes: the wait ends with the reason', async () => {
    const { row } = postNote(f.engine, 'note-1', { kind: 'agent_note', senderThreadId: 'sender', senderRunId: 'sender-run', senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'hello', attention: 'needed', hops: 1 }, 't', 'local')
    const ended = endOf(noteDelivery(f.engine, { threadId: 't', inboxId: row.inboxId, attention: 'needed', strategy: () => null, signal: new AbortController().signal, waitMs: 60_000 }))
    f.db.close()
    expect(await ended).toBe('failed: Profile database is closed.')
    expect(uncaught).toEqual([])
  })
})

describe('a second profile goes away while one of its threads is waited on', () => {
  let root: string
  let main: MousseMainService
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-wait-profile-')))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, ownerKind: 'test' })
    await main.start()
  }, 30_000)
  afterEach(async () => {
    await main.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }, 30_000)

  it.each(['archive', 'remove'] as const)('%s: the wait for its worktree ends, and the service and the other profile go on', async (how) => {
    const host = main.getInstallationHost()!
    const profile = host.manager.create({ displayName: 'Second', slug: 'second' })
    const services = await main.getProfileServices(profile.id)
    const thread = services.threads.createThread('Waited on')
    const sent = await services.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'r-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    const ended = endOf(services.orchestrator.waitForSetup(thread.id, sent.runId))
    await host[how](profile.id, profile.revision)
    // Longer than one poll of the wait after the database closed.
    await new Promise((done) => setTimeout(done, 700))
    expect(uncaught).toEqual([])
    expect(await ended).toMatch(/^failed: /)
    expect(host.getLive(profile.id)).toBeUndefined()
    expect(main.threads.createThread('Works').name).toBe('Works')
  }, 30_000)
})
