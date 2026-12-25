/**
 * Issue #1160: `thread_read`, `thread_wait`, `thread_send`, `thread_steer` and `thread_interrupt` on a thread this
 * computer's agent launched on another computer, and a person's Stop of the launcher reaching it, over two real daemons
 * linked by Bridge. The caller's agent calls each tool through the app-tool registry over the caller orchestrator's own
 * host, so a call goes through the handler's branch, the reach check, the routed calls (marked as the agent's where they
 * change something) and the owner's handling. Tests that need a running turn hold it at a scripted provider.
 *
 * Inputs listed before the cases:
 * - reading: events and messages (with opaque readMore.args cursors), ids qualified; a thread the caller did not launch;
 * - waiting: the run ends there, it waits on a person there, nothing to
 *   wait for; a thread link in the run's final reply, read here and sent back;
 * - messaging: a send as the agent's, its replay with the same request id, a steer into a looser run;
 * - stopping: an agent-started run, a run a person there started, a person's Stop of the launcher with the link up and
 *   with the link down (kept, delivered after a restart), the launcher deleted;
 * - the working count of thread_create's cap: a run going there, a thread idle there, a computer that cannot be asked;
 * - reachability: offline (named from the call's own refusal, asked once: the routed client owns retries), a qualified
 *   id of a thread nobody here launched, approval_respond;
 * - a subagent there: named by its id here with that computer's id, and by the id there the delegation tools give.
 * - archiving (`thread_archive`, the app's Archive): an agent's archive and unarchive of a subagent's stand-in (there
 *   first, here once that computer took it; one archived here before), its thread there still working, that computer
 *   offline or its answer lost, that computer older than the marked archive (stand-in and qualified id); a thread there
 *   by its qualified id (launched, a person's with the default reach, still working); a person's Archive of the
 *   stand-in while its task runs there, with that computer offline (sent once it answers), with it older; a parent's
 *   archive, which does not reach its subagent's thread there;
 * - what that computer records of a webhook request that started the sender's work: a first message, one to an idle
 *   thread, one that waits behind a running turn, a note its turn never read, a subagent's task.
 */
import { exitOver } from '../../../access/openExit'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Starter } from '../../../../src/shared/accessByPerson'
import { parseQualifiedId, qualifyId } from '../../../../src/shared/threadRef'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import type { ComputerNames, RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import { RemoteLaunchedThreads, RemoteThreadRefusal, remoteReachRefusal } from '../../../../src/mms/orchestrator/RemoteLaunchedThreads'
import type { RemoteSubagents } from '../../../../src/mms/orchestrator/RemoteSubagents'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, refusalOf, type ReadRefusal } from '../../../run/appToolsFixture'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { pauseChainsAt, TEST_CHAIN_PAUSE } from '../../../run/chainFixture'
import { scheduledReceiptId, webhookOccurrenceKey } from '../../../../src/mms/scheduled/ScheduledJobStore'
import { enqueueMessage } from '../../../../src/mms/queue/ThreadMessageQueue'
import { rootedInWebhook, runEngineTreeFacts } from '../../../../src/mms/run/webhookProvenance'
import { bumpStopGenerations, currentStopGeneration } from '../../../../src/mms/run/stopGeneration'
import type { RemoteHeldSends } from '../../../../src/mms/orchestrator/remoteHeldSends'
import { cleanups, cleanupAll, holdTurn, homeOf, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let repo: { path: string; remote: string }
let seq = 0
/** What the owner's turns were handed. */
let turns: Array<{ input: Loose; permissionMode?: string; agent?: Loose }> = []

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim()
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-tools-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return path
}

const portOf = (): RemoteComputersPort & ComputerNames => (t.caller.orchestrator as unknown as { computerNames: RemoteComputersPort & ComputerNames }).computerNames
const remoteOf = (): RemoteLaunchedThreads => (t.caller.orchestrator as unknown as { remoteThreads: RemoteLaunchedThreads }).remoteThreads
const nameOf = (): string => portOf().computers()!.find((entry) => entry.node === t.node)!.name

beforeAll(async () => {
  t = await linked({ startDaemons: true })
  // These are about holding at the pause limit, which is off by default (Settings → Agents → Guardrails).
  pauseChainsAt(t.owner.runEngine)
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
  const path = folder()
  git(path, 'init', '-q')
  git(path, 'commit', '-q', '--allow-empty', '-m', 'root')
  const remote = `https://example.com/acme/${Math.random().toString(36).slice(2)}.git`
  git(path, 'remote', 'add', 'origin', remote)
  repo = { path, remote }
  const copy = folder()
  git(copy, 'clone', '-q', path, '.')
  git(copy, 'remote', 'set-url', 'origin', remote)
  t.owner.projects.openProject(copy)
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  turns = []
  policy.set(t.callerNode, { maxPermissionMode: 'accept_edits', agentReach: 'launched' })
})

/** Record what the worker gives the turn body, without starting a provider. */
function standInForTurns(): void {
  const open = (request: (typeof turns)[number]): Promise<unknown> => {
    turns.push(request)
    return Promise.resolve({ message: '', actions: [] })
  }
  vi.spyOn(t.owner.orchestrator as unknown as Loose, 'executeTurn').mockImplementation(((input: Loose, _reuse: boolean, _display: boolean, opts: Loose) =>
    open({ input, permissionMode: opts.permissionMode, agent: opts.agent })) as never)
}

/**
 * A thread on the caller with a live run in `mode`, and its agent's tools. `webhook`: a webhook request started the run;
 * `bot`: it is a bot's, and whether the bots say a webhook request started it.
 */
async function launcher(options: { mode?: 'auto' | 'full' | 'accept_edits' | 'ask'; localOnly?: boolean; webhook?: boolean; bot?: boolean } = {}) {
  const project = t.caller.projects.openProject(repo.path)
  const thread = t.caller.threads.createThread(`Launcher ${++seq}`, project.id, project.path, { permissionMode: options.mode ?? 'auto', ...(options.localOnly ? { localOnly: true } : {}) } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, ...(options.webhook
    ? { clientRequestId: scheduledReceiptId(`job-${seq}`, webhookOccurrenceKey('delivery-1')), source: 'schedule' }
    : { clientRequestId: `launcher-send-${seq}`, source: options.bot === undefined ? 'gui' : 'bot' }) })
  if (sent.status !== 'accepted') throw new Error('launcher run not accepted')
  if (options.bot !== undefined) t.caller.orchestrator.setBotAppTools({ bots: { host: { webhookRun: (runId: string) => (runId === sent.runId ? options.bot : undefined) } } } as never)
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  const mode = options.mode ?? 'auto'
  const { runPermissionMode } = t.caller.orchestrator
  const before = (vi.isMockFunction(runPermissionMode) && runPermissionMode.getMockImplementation()) || runPermissionMode.bind(t.caller.orchestrator)
  vi.spyOn(t.caller.orchestrator, 'runPermissionMode').mockImplementation((id) => (id === sent.runId ? mode : before(id)))
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns: appTurns, request } = appToolRegistry(t.caller.runEngine, host)
  appTurns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
  /** A refusal's `body` is the fields kept beside it with its words and how it may be retried; `text` is its words. */
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose; text: string; refusal?: ReadRefusal }> => {
    const out = await registry.call(name, args, request({ threadId: thread.id, runId: sent.runId }))
    const refusal = refusalOf(out)
    if (refusal) return { isError: true, body: { ...refusal.details, message: refusal.message, refused: refusal.refused }, text: refusal.message, refusal }
    let body: Loose = {}
    try {
      body = JSON.parse(out.text)
    } catch {
      // A refusal in words (an argument the tool does not take).
    }
    return { ...(out.isError ? { isError: true } : {}), body, text: out.text }
  }
  /** A thread launched on the owner by this launcher's agent; its id there, and the qualified id here. */
  const launch = async (firstMessage?: string) => {
    const out = await tool('thread_create', { kind: 'thread', computer: t.node, title: `Launched ${++seq}`, ...(firstMessage ? { message: firstMessage } : {}), clientRequestId: `launch-${seq}` })
    if (out.isError) throw new Error(JSON.stringify(out.body))
    if (firstMessage) expect(out.body).toMatchObject({ firstMessage: 'sent', runId: expect.any(String) })
    const far = t.caller.runEngine.remoteLaunches.listForLauncher(thread.id).at(-1)!.remoteThreadId!
    return { far, id: qualifyId(t.node, far), runId: out.body.runId as string | undefined }
  }
  /** How a runtime's gate reads the call before it runs (`resolveCall`). */
  const gate = (name: string, args: Record<string, unknown>) => registry.resolveCall(name, args, { threadId: thread.id, runId: sent.runId })
  return { thread, runId: sent.runId, tool, launch, gate }
}

/** A run there that a person on the owner started, running in `mode`. */
async function personRun(farThreadId: string, mode: 'accept_edits' | 'auto' | 'full' = 'accept_edits', starter: Starter = 'local'): Promise<string> {
  const person = await t.owner.runEngine.dispatch({ kind: 'send', starter, threadId: farThreadId, clientRequestId: `person-${++seq}`, source: 'gui' })
  if (person.status !== 'accepted') throw new Error('not accepted')
  t.owner.runEngine.markStarting(person.runId)
  t.owner.runEngine.markRunning(person.runId)
  const real = t.owner.runEngine.bindingForRun.bind(t.owner.runEngine)
  vi.spyOn(t.owner.runEngine, 'bindingForRun').mockImplementation((id) => (id === person.runId ? ({ policy: { permissionMode: mode } } as never) : real(id)))
  return person.runId
}

describe('the thread tools on a thread launched on another computer (issue #1160)', () => {
  it('a message names a thread here so that its link opens there, and leaves an id no thread has', async () => {
    standInForTurns()
    const { thread, tool, launch } = await launcher()
    const { id } = await launch()
    const sent = await tool('thread_send', { threadId: id, content: `See mousse://thread/${thread.id}. Links look like mousse://thread/some-id.` })
    expect(sent.isError, sent.text).toBeUndefined()
    await vi.waitFor(() => expect(turns.length).toBeGreaterThan(0))
    expect(turns.at(-1)!.input.content).toContain(`See mousse://thread/${t.caller.computer.id()}:${thread.id}. Links look like mousse://thread/some-id.`)
  }, 120_000)

  it('a bot\'s retry under the same request id finds its first message after the bot was renamed (#2010)', async () => {
    standInForTurns()
    const { thread, runId, launch } = await launcher()
    const { far, id } = await launch()
    const target = remoteOf().reach({ threadId: thread.id, starter: 'local' }, id)
    if (!target.ok) throw new Error(target.message)
    const mark = { thread: thread.id, run: runId, title: thread.name, hops: 1, mode: 'auto', webhookRooted: false }
    const first = await remoteOf().send(target, { content: 'Ship it.' }, { clientRequestId: 'bot-send-1', mark, bot: { id: 'bot-pip', name: 'Pip' } })
    expect(first).toMatchObject({ status: 'sent', runId: expect.any(String), replayed: false })
    // Its name and face are display only: renamed, or sent without them (to a computer before they were taken), the
    // retry finds the first message.
    for (const bot of [{ id: 'bot-pip', name: 'Pippa' }, undefined]) {
      const again = await remoteOf().send(target, { content: 'Ship it.' }, { clientRequestId: 'bot-send-1', mark, ...(bot ? { bot } : {}) })
      expect(again, bot?.name ?? 'no bot').toMatchObject({ status: 'sent', runId: (first as { runId: string }).runId })
    }
    expect(t.owner.runEngine.listRuns(far, { limit: 10 })).toHaveLength(1)
    // What it says is still what the request is matched on.
    await expect(remoteOf().send(target, { content: 'Ship something else.' }, { clientRequestId: 'bot-send-1', mark, bot: { id: 'bot-pip', name: 'Pip' } })).rejects.toBeInstanceOf(RemoteThreadRefusal)
    expect(t.owner.runEngine.listRuns(far, { limit: 10 })).toHaveLength(1)
  }, 120_000)

  /** A launcher whose run is the last agent message in a row the limit allows, so its next message there is held. */
  async function atTheLimit() {
    const launched = await launcher()
    const store = t.caller.runEngine.store
    const real = store.getRun.bind(store)
    vi.spyOn(store, 'getRun').mockImplementation((runId) => {
      const run = real(runId)
      return run && runId === launched.runId ? { ...run, outcome: { ...run.outcome, agentHops: TEST_CHAIN_PAUSE } } : run
    })
    const { far, id } = await launched.launch()
    return { ...launched, far, id }
  }
  const follower = (): RemoteHeldSends => (t.caller.orchestrator as unknown as { remoteHeldSends: RemoteHeldSends }).remoteHeldSends
  /** The notes Mousse left in the sender's thread, as their words. */
  const notesIn = (threadId: string): string[] =>
    (t.caller.runEngine.store.db.statement("SELECT payload FROM inbox WHERE thread_id = ? AND kind = 'reconcile_notice'").all(threadId) as Array<{ payload: string }>)
      .map((row) => String((JSON.parse(row.payload) as { text?: unknown }).text ?? ''))

  it('a person\'s Stop of the sender while its message is held there keeps its notify from starting a turn (#2045)', async () => {
    standInForTurns()
    const { thread, tool, far, id } = await atTheLimit()
    const store = t.caller.runEngine.store
    expect((await tool('thread_send', { threadId: id, content: 'Notify me later.', clientRequestId: 'stopped-sender', notify: true })).body.status).toBe('held')
    const sentAt = currentStopGeneration(store, thread.id)
    // The person stops the sending thread here, then the person there chooses Continue.
    bumpStopGenerations(store, [thread.id], new Date().toISOString())
    const card = t.owner.orchestrator.getTurnState(far).chainHold!
    expect(await t.owner.orchestrator.answerChainHold(far, card.chainId, 'continue', { holdId: card.holdId })).toMatchObject({ sent: 1 })
    await follower().pass()
    // The watch counts the Stop: it holds the generation from when the message was sent, so its notice starts no turn.
    const watch = store.db.statement('SELECT watcher_stop_generation AS generation FROM thread_watches WHERE message_key = ?').get(`thread_send:${thread.id}:stopped-sender`)
    expect(watch).toEqual({ generation: sentAt })
    expect(currentStopGeneration(store, thread.id)).toBeGreaterThan(sentAt)
  }, 120_000)

  it('tells the sender when that computer cannot say what became of a held message, never dropping it silently (#2045)', async () => {
    standInForTurns()
    const { thread, tool, id } = await atTheLimit()
    expect((await tool('thread_send', { threadId: id, content: 'Ask an older computer.', clientRequestId: 'old-1' })).body.status).toBe('held')
    // Offline for now: asked again later, nothing said yet. Then too old to answer the read: the sender is told it cannot
    // be learned here, and where to look, and it is not asked again.
    const refusals = [new RemoteThreadRefusal('computer_offline', 'offline', nameOf()), new RemoteThreadRefusal('computer_outdated', `Update Mousse on ${nameOf()}.`, nameOf())]
    const asked: string[] = []
    const real = remoteOf().heldSend.bind(remoteOf())
    vi.spyOn(remoteOf(), 'heldSend').mockImplementation((target, key, mark, signal) => {
      if (!key.endsWith(':old-1')) return real(target, key, mark, signal)
      asked.push(key)
      return Promise.reject(refusals.shift()!)
    })
    await follower().pass()
    expect(notesIn(thread.id).filter((text) => text.includes('was held'))).toEqual([])
    await follower().pass()
    expect(notesIn(thread.id).filter((text) => text.includes('was held'))).toEqual([expect.stringContaining('Mousse cannot learn what the person there chose')])
    await follower().pass()
    expect(asked).toHaveLength(2)
  }, 120_000)

  it('refuses a steer into a run there that is looser than the agent', async () => {
    standInForTurns()
    const { tool, launch } = await launcher({ mode: 'accept_edits' })
    const { far, id } = await launch()
    policy.set(t.callerNode, { maxPermissionMode: 'full' })
    // Somebody else's reply is not joined at all; one this computer's owner began there is, in the agent's own mode.
    const run = await personRun(far, 'full', t.callerNode)
    expect((await tool('thread_send', { intent: 'note', threadId: id, runId: run, content: 'Faster.' })).refusal).toMatchObject({ code: 'mousse_conflict', details: { conflict: 'ceiling_exceeded' } })
  }, 120_000)

  it('a kept Stop is given up only once that computer is no longer one of the user\'s computers', async () => {
    const turn = holdTurn(t.owner, 'Built.')
    const { thread, launch } = await launcher()
    const { runId } = await launch('Build it.')
    expect(await turn.entered).toBe(runId)
    const port = portOf()
    const offline = t.statusIs('offline')
    await t.caller.orchestrator.stopThread(thread.id, 'user', { starter: 'local', clientRequestId: `person-stop-${++seq}` })
    const key = t.caller.runEngine.remoteLaunches.listForLauncher(thread.id)[0]!.creationKey
    await vi.waitFor(() => expect(t.caller.runEngine.remoteLaunches.get(key)!.stop).toMatchObject({ state: 'pending' }), { timeout: 20_000 })
    remoteOf().close()
    offline.restore()
    // That computer was removed from the device list: nothing can deliver the Stop any more.
    const listed = vi.spyOn(port, 'computers').mockReturnValue([])
    const fresh = new RemoteLaunchedThreads({
      records: t.caller.runEngine.remoteLaunches,
      names: () => port,
      exit: () => exitOver(port),
      denial: () => undefined,
      related: () => false,
      localOnly: () => false,
      note: (threadId, text) => (t.caller.orchestrator as unknown as Loose).noteAgentLaunch(threadId, text)
    })
    try {
      await fresh.pass()
      expect(t.caller.runEngine.remoteLaunches.get(key)!.stop).toMatchObject({ state: 'expired' })
      const notes = t.caller.orchestrator.getMessages(thread.id).filter((message) => message.role === 'system').map((message) => String(message.content))
      expect(notes.some((text) => text.includes('is no longer one of your computers'))).toBe(true)
    } finally {
      listed.mockRestore()
      turn.release()
      remoteOf().start()
    }
  }, 120_000)

  describe('a Stop that waits for that computer, when a later message is sent there (#3835)', () => {
    /** Work running there, and the person's Stop of its launcher waiting because that computer is offline. */
    async function waitingStop() {
      const turn = holdTurn(t.owner, 'Built.')
      const launched = await launcher()
      const { far, id, runId } = await launched.launch('Build it.')
      expect(await turn.entered).toBe(runId)
      const offline = t.statusIs('offline')
      const key = t.caller.runEngine.remoteLaunches.listForLauncher(launched.thread.id)[0]!.creationKey
      const stop = () => t.caller.runEngine.remoteLaunches.get(key)!.stop
      await t.caller.orchestrator.stopThread(launched.thread.id, 'user', { starter: 'local', clientRequestId: `person-stop-${++seq}` })
      await vi.waitFor(() => expect(stop()).toMatchObject({ state: 'pending', result: expect.stringContaining('undelivered') }), { timeout: 20_000 })
      const target = remoteOf().reach({ threadId: launched.thread.id, starter: 'local' }, id)
      if (!target.ok) throw new Error(target.message)
      const mark = { thread: launched.thread.id, run: launched.runId, title: launched.thread.name, hops: 1, mode: 'auto', webhookRooted: false }
      const send = () => remoteOf().send(target, { content: 'Build this too.' }, { clientRequestId: `later-${++seq}`, mark })
      return { ...launched, far, runId: runId!, offline, stop, send, turn }
    }

    it('it still goes out when the message is refused', async () => {
      const { runId, offline, stop, send } = await waitingStop()
      await expect(send()).rejects.toMatchObject({ code: 'computer_offline' })
      expect(stop()).toMatchObject({ state: 'pending', result: expect.stringContaining('undelivered') })
      offline.restore()
      await vi.waitFor(() => expect(stop()).toMatchObject({ state: 'sent' }), { timeout: 20_000 })
      expect(t.owner.runEngine.getRun(runId)?.outcome).toMatchObject({ stopRequested: true })
    }, 120_000)

    it('it still goes out when the message is held there for a person', async () => {
      const { stop, send, offline } = await waitingStop()
      const real = portOf().call.bind(portOf())
      vi.spyOn(portOf(), 'call').mockImplementation((node, method, params, options) =>
        method === 'orchestrator.send' ? Promise.resolve({ status: 'held', holdId: 'hold-1', note: 'Held.' }) : real(node, method, params, options))
      expect(await send()).toMatchObject({ status: 'held' })
      expect(stop()).toMatchObject({ state: 'pending' })
      offline.restore()
      await vi.waitFor(() => expect(stop()).toMatchObject({ state: 'sent' }), { timeout: 20_000 })
    }, 120_000)

    it.each([
      ['that computer takes it', false],
      ['nobody can tell whether it arrived', true]
    ])('it never ends the new work when %s', async (_name, unsure) => {
      const { thread, far, runId, offline, stop, send } = await waitingStop()
      // Nothing but the message goes there until it was sent.
      remoteOf().close()
      offline.restore()
      const real = portOf().call.bind(portOf())
      vi.spyOn(portOf(), 'call').mockImplementation(async (node, method, params, options) => {
        const answer = await real(node, method, params, options)
        if (unsure && method === 'orchestrator.send') throw new DomainRpcError('outcome_uncertain', 'It may have happened.')
        return answer
      })
      try {
        expect(await send()).toMatchObject({ status: unsure ? 'uncertain' : 'sent' })
      } finally {
        remoteOf().start()
      }
      await remoteOf().pass()
      expect(stop()).toMatchObject({ state: 'expired' })
      expect(t.owner.runEngine.getRun(runId)?.outcome?.stopRequested).toBeUndefined()
      expect(t.owner.orchestrator.listQueue(far)).toHaveLength(1)
      const notes = t.caller.orchestrator.getMessages(thread.id).filter((message) => message.role === 'system').map((message) => String(message.content))
      expect(notes.filter((text) => text.includes('did not send your Stop'))).toHaveLength(unsure ? 1 : 0)
      // Nothing of it runs into the next test.
      await t.owner.orchestrator.stopThread(far, 'user', { clearQueue: true, clientRequestId: `clear-${++seq}` })
    }, 120_000)
  })

  it('archiving the launcher leaves the thread it handed work to there running', async () => {
    const turn = holdTurn(t.owner, 'Built.')
    const { thread, launch } = await launcher()
    const { far, runId } = await launch('Build it.')
    expect(await turn.entered).toBe(runId)
    await t.caller.orchestrator.archiveThread(thread.id, true, { waitForStop: true, by: 'local' })
    expect(t.caller.runEngine.remoteLaunches.listForLauncher(thread.id)[0]!.stop).toBeNull()
    expect(t.owner.runEngine.getActiveRun(far)).toMatchObject({ runId, status: 'running' })
    turn.release()
  }, 120_000)

  describe('reachability: a refusal names which it is, with the computer', () => {
    it('a qualified id of a computer that is not one of the user\'s is refused, and nothing is asked', async () => {
      const { tool } = await launcher()
      const calls = vi.spyOn(portOf(), 'call')
      const out = await tool('thread_read', { threadId: qualifyId('nod_99999999999999999999999999', 'thread-x') })
      expect(out).toMatchObject({ isError: true, body: { ok: false, code: 'unknown_computer' } })
      expect(calls).not.toHaveBeenCalled()
      // No agent answers an approval on another computer.
      const own = t.thread('The owner\'s own')
      expect((await tool('request_answer', { kind: 'approval', threadId: t.qualified(own.id), requestId: 'q-1', answers: { a: 'allow_once' } })).refusal).toMatchObject({ code: 'mousse_scope_denied' })
    }, 120_000)

    it('a computer connecting is waited for, and one that needs an update is refused as such, sending nothing', async () => {
      const { tool, launch } = await launcher()
      const { id } = await launch()
      const status = t.statusIs('connecting')
      const read = tool('thread_read', { threadId: id })
      await vi.waitFor(() => expect(status.waiting()).toBeGreaterThan(0))
      status.becomes('online')
      const out = await read
      expect(out.isError, out.text).toBeUndefined()
      expect(out.body).toMatchObject({ threadId: id, view: 'events' })
      status.becomes('update')
      const before = t.owner.runEngine.listRuns(parseQualifiedId(id)!.id, { limit: 10 }).length
      const sent = await tool('thread_send', { threadId: id, content: 'Anything there?', clientRequestId: `needs-update-${++seq}` })
      expect(sent).toMatchObject({ isError: true, body: { code: 'computer_needs_update', computer: nameOf() } })
      expect(t.owner.runEngine.listRuns(parseQualifiedId(id)!.id, { limit: 10 })).toHaveLength(before)
    }, 120_000)
  })
})

/**
 * Beyond launched threads (issue #1160, phase 4): thread_list and thread_search with computer, and the thread tools on a
 * thread of that computer this computer's agents did not launch.
 *
 * Inputs listed before the cases:
 * - who asks: an ordinary thread; a private thread; a thread another device started (reaching that device, or a third one);
 * - which computer: a name from computer_list; a name that is none; offline; not sharing its threads;
 * - what is there: a thread a person started; a private thread; a thread this thread launched; many long-named threads;
 * - what that computer lets this one's agents change: threads they started (the default), all threads, nothing;
 * - what is asked there: read, send, steer, Stop (a run an agent here started, a run a person there started).
 */
describe('thread_list, thread_search and any thread of an allowed computer (issue #1160)', () => {
  /** A thread a person on the owner started, with a row in its transcript. */
  const personThread = (name: string) => {
    const thread = t.owner.threads.createThread(name, undefined, undefined, { started: true } as never)
    ;(t.owner.orchestrator as unknown as Loose).noteAgentLaunch(thread.id, `Notes of ${name}`)
    return thread
  }

  it('with the default reach (threads they started), a send to a person\'s thread is refused by that computer, once, and says where it is changed', async () => {
    standInForTurns()
    const { tool } = await launcher()
    const theirs = personThread(`Person ${++seq}`)
    const calls = vi.spyOn(portOf(), 'call')
    const sent = await tool('thread_send', { threadId: t.qualified(theirs.id), content: 'Please run the tests.' })
    expect(sent).toMatchObject({ isError: true, body: { ok: false, code: 'outside_agent_reach', reach: 'launched', level: 'work', computer: nameOf(), refused: { retry: 'after_change' } } })
    expect(sent.body.message).toContain(`${nameOf()} gives this computer “Work on threads” access, which lets agents here change only the threads they started there.`)
    expect(sent.body.message).toContain('Settings → Devices')
    // Asked once, marked, and never again unmarked.
    const sends = calls.mock.calls.filter(([, method]) => method === 'orchestrator.send')
    expect(sends).toHaveLength(1)
    expect(sends[0]![2]).toHaveProperty('agent')
    expect(t.owner.runEngine.listRuns(theirs.id, { limit: 10 })).toHaveLength(0)
    expect(turns).toHaveLength(0)
  }, 120_000)

  it('with reach "nothing", no send or steer changes anything there', async () => {
    standInForTurns()
    policy.set(t.callerNode, { maxPermissionMode: 'accept_edits', agentReach: 'none' })
    const { tool } = await launcher()
    const theirs = personThread(`Person ${++seq}`)
    const person = await personRun(theirs.id)
    const sent = await tool('thread_send', { threadId: t.qualified(theirs.id), content: 'Hello.' })
    expect(sent).toMatchObject({ isError: true, body: { code: 'outside_agent_reach', reach: 'none', level: 'custom' } })
    expect(sent.body.message).toMatch(/any thread there/)
    const steered = await tool('thread_send', { intent: 'note', threadId: t.qualified(theirs.id), runId: person, content: 'Faster.' })
    expect(steered).toMatchObject({ isError: true, body: { code: 'outside_agent_reach', reach: 'none' } })
    expect(t.owner.runEngine.listRuns(theirs.id, { limit: 10 }).map((run) => run.runId)).toEqual([person])
    expect(turns).toHaveLength(0)
  }, 120_000)

  it('a private thread does not reach that computer; one another device started reaches it, whichever device that was', async () => {
    const secret = await launcher({ localOnly: true })
    expect((await secret.tool('thread_list', { computer: nameOf() })).body).toMatchObject({ code: 'private_thread' })
    expect((await secret.tool('thread_search', { computer: nameOf(), query: 'x' })).body).toMatchObject({ code: 'private_thread' })

    const relayed = await launcher()
    const theirs = personThread(`Person ${++seq}`)
    const list = () => relayed.tool('thread_list', { computer: nameOf() })
    const read = () => relayed.tool('thread_read', { threadId: t.qualified(theirs.id) })
    const startedFrom = (node: string) => t.caller.threads.updateThreadMeta(relayed.thread.id, { startedFrom: { node } }, { touch: false })
    // A third device started it: that computer decides what this one's agents may do there, so the work goes on.
    startedFrom('nod_third')
    const third = await list()
    expect(third.isError, third.text).toBeUndefined()
    const allowed = await read()
    expect(allowed.isError, allowed.text).toBeUndefined()
    // That computer started it.
    startedFrom(t.node)
    const listed = await list()
    expect(listed.isError, listed.text).toBeUndefined()
    const back = await read()
    expect(back.isError, back.text).toBeUndefined()
  }, 120_000)
})

/** A subagent its parent started on the owner: its stand-in here, its task's run here, and its thread there. */
async function farSubagent(tool: Awaited<ReturnType<typeof launcher>>['tool']) {
  service().pause()
  const started = await tool('thread_create', { kind: 'subagent', title: `Far worker ${++seq}`, message: 'Work there', workspace: 'isolated', computer: nameOf(), clientRequestId: `far-${seq}` })
  if (started.isError) throw new Error(JSON.stringify(started.body))
  const launched = await service().launch(started.body.delegationId)
  if (launched.ok !== true) throw new Error(JSON.stringify(launched))
  const childThreadId = started.body.childThreadId as string
  const task = t.caller.runEngine.remoteSubagents.listForChildThread(childThreadId)[0]!
  return { childThreadId, childRunId: task.childRunId, far: launched.remoteThreadId, farRunId: launched.remoteRunId }
}
const service = (): RemoteSubagents => (t.caller.orchestrator as unknown as { remoteSubagents: RemoteSubagents }).remoteSubagents

describe('what the other computer records of a webhook request that started the sender\'s work', () => {
  it.each([['a webhook request', true], ['a person', false]] as const)('work of a run %s started', async (_who, webhook) => {
    const turn = holdTurn(t.owner, 'Built.')
    const { tool, launch } = await launcher({ webhook })
    /** What that computer keeps of it, and goes by when the run asks for one of its owner's actions. */
    const said = (runId: string) => {
      const kept = t.owner.runEngine.getRun(runId)!.outcome?.webhookRooted
      expect(t.owner.runEngine.getRun(runId)!.starter, 'whoever started the work there, it came from this computer').toBe(t.callerNode)
      expect(rootedInWebhook(runEngineTreeFacts(t.owner.runEngine), runId)).toBe(kept)
      return kept
    }
    expect(said((await launch('Start here.')).runId!), 'the first message').toBe(webhook)
    const { far, id } = await launch()
    const next = await tool('thread_send', { threadId: id, content: 'Go on.' })
    expect(said(next.body.runId), 'a message to an idle thread').toBe(webhook)
    // The same from one of the owner's bots, whose messages carry a mark of their own: what the bots say of its run.
    const pip = await launcher({ bot: webhook })
    const forBot = await pip.launch()
    const bot = vi.spyOn(t.caller.orchestrator as unknown as Loose, 'botSenderOf').mockReturnValue({ botId: 'bot-1', name: 'Alpha', activationId: 'activation-1' } as never)
    const fromBot = await pip.tool('thread_send', { threadId: forBot.id, content: 'Hi.' })
    bot.mockRestore()
    expect(said(fromBot.body.runId), 'a bot\'s message').toBe(webhook)
    // A run takes a note only once its turn has started, and another thread's may start first.
    await turn.holds(next.body.runId)
    const queued = await tool('thread_send', { threadId: id, content: 'And then this.', queue: true })
    expect(queued.body.delivery, JSON.stringify(queued.body)).toBe('queued')
    expect(said(queued.body.runId), 'a message that waits').toBe(webhook)
    // A message kept there with no run yet, such as a note its turn ended before it read, runs as its sender's.
    const waiting = t.owner.runEngine.queue.list(far).find((item) => item.runId === queued.body.runId)!
    const kept = enqueueMessage([], { starter: waiting.starter, threadId: far, content: waiting.content, source: 'steer-late', origin: waiting.origin }).items[0]!
    const late = await (t.owner.orchestrator as unknown as { ensureQueueItemRun(item: unknown): Promise<string> }).ensureQueueItemRun(kept)
    expect(said(late), 'a note kept with no run').toBe(webhook)
    expect(said((await farSubagent(tool)).farRunId), 'a subagent\'s task').toBe(webhook)
    const note = await tool('thread_send', { intent: 'note', threadId: id, runId: next.body.runId, content: 'Faster.' })
    expect(note.isError, note.text).toBeFalsy()
    turn.release()
    const ended = (runId: string) => vi.waitFor(() => expect(t.owner.runEngine.getRun(runId)!.status).toBe('completed'), { timeout: 20_000 })
    await Promise.all([next.body.runId, queued.body.runId, fromBot.body.runId].map(ended))
    // The turn ended without reading the note, so it became a turn of its own.
    const followUp = await vi.waitFor(() => {
      const run = t.owner.runEngine.listRuns(far, { limit: 20 }).find((row) => row.source === 'steer-followup')
      expect(run?.status).toBe('completed')
      return run!
    }, { timeout: 20_000 })
    expect(said(followUp.runId), 'a note its turn never read, sent into it').toBe(webhook)
  }, 120_000)
})

describe('archiving a subagent that runs on another computer, and a thread there by its qualified id', () => {
  const archivedThere = (farThreadId: string): boolean => Boolean(t.owner.threads.getThread(farThreadId)?.archivedAt)

  it('a subagent there is told to read its parent by an id that opens there', async () => {
    standInForTurns()
    const { thread, tool } = await launcher()
    await farSubagent(tool)
    expect(JSON.stringify(turns.at(-1)!.input)).toContain(`(thread_read ${t.caller.computer.id()}:${thread.id})`)
  }, 120_000)

  /** The task ends here and the passes take its Stop there, as they do once its run there is over. */
  async function finish(sub: Awaited<ReturnType<typeof farSubagent>>): Promise<void> {
    await t.caller.runEngine.settleRemoteRun(sub.childRunId, 'completed', undefined, 'Done.')
    await service().pass()
    await vi.waitFor(async () => {
      await service().pass()
      expect(t.caller.runEngine.remoteSubagents.listForChildThread(sub.childThreadId).every((task) => task.state === 'done')).toBe(true)
      expect(t.owner.runEngine.getActiveRun(sub.far)).toBeFalsy()
    }, { timeout: 20_000 })
  }

  const archivedHere = (threadId: string): boolean => Boolean(t.caller.threads.getThread(threadId)?.archivedAt)
  const archiveCalls = (calls: { mock: { calls: unknown[][] } }): unknown[][] => calls.mock.calls.filter(([, method]) => method === 'threads.archive')
  /** That computer as one from before the marked archive. */
  function olderPeer(): void {
    const client = t.client()
    const real = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...(await real(node, session)), 'threads.archive': 1 }))
  }

  it('thread_archive of a stand-in archives its thread there first, as the agent\'s, and here only once that computer took it; archived: false brings both back', async () => {
    standInForTurns()
    const { tool } = await launcher()
    const sub = await farSubagent(tool)
    await finish(sub)
    const port = portOf()
    const real = port.call.bind(port)
    const hereWhenSent: boolean[] = []
    const calls = vi.spyOn(port, 'call').mockImplementation(((node: string, method: string, params: Record<string, unknown>, options?: Loose) => {
      if (method === 'threads.archive') hereWhenSent.push(archivedHere(sub.childThreadId))
      return real(node, method, params, options as never)
    }) as never)
    const archived = await tool('thread_archive', { threadId: sub.childThreadId })
    expect(archived.isError, archived.text).toBeUndefined()
    expect(archived.body).toMatchObject({ threadId: sub.childThreadId, archived: true, changed: true, computer: nameOf(), remoteThreadId: qualifyId(t.node, sub.far), changedThere: true })
    expect(archivedHere(sub.childThreadId)).toBe(true)
    expect(archivedThere(sub.far)).toBe(true)
    const sent = archiveCalls(calls)
    expect(sent).toHaveLength(1)
    expect(sent[0]![2]).toMatchObject({ threadId: sub.far, archived: true, agent: expect.objectContaining({ title: expect.any(String) }) })
    expect(sent[0]![3]).toMatchObject({ idem: expect.stringContaining('thread_archive:') })
    expect(hereWhenSent).toEqual([false])

    const back = await tool('thread_archive', { threadId: sub.childThreadId, archived: false })
    expect(back.body).toMatchObject({ archived: false, changed: true, changedThere: true })
    expect(archivedHere(sub.childThreadId)).toBe(false)
    expect(archivedThere(sub.far)).toBe(false)
    expect(hereWhenSent).toEqual([false, true])
  }, 120_000)

  it('thread_archive of a stand-in whose thread there still works is refused, and nothing changes here', async () => {
    standInForTurns()
    const { tool } = await launcher()
    const sub = await farSubagent(tool)
    await finish(sub)
    // A person there works in it now.
    await personRun(sub.far)
    const refused = await tool('thread_archive', { threadId: sub.childThreadId })
    expect(refused).toMatchObject({ isError: true, body: { code: 'thread_running' } })
    expect(archivedHere(sub.childThreadId)).toBe(false)
    expect(archivedThere(sub.far)).toBe(false)
  }, 120_000)

  it('a lost answer, then a retry with the same clientRequestId: the first answer comes back, and nothing is archived there again', async () => {
    standInForTurns()
    const { tool, launch } = await launcher()
    const sub = await farSubagent(tool)
    await finish(sub)
    const launched = await launch()
    const port = portOf()
    const real = port.call.bind(port)
    for (const [threadId, far] of [[sub.childThreadId, sub.far], [launched.id, launched.far]] as const) {
      const lose = vi.spyOn(port, 'call').mockImplementation((async (node: string, method: string, params: Record<string, unknown>, options?: Loose) => {
        const result = await real(node, method, params, options as never)
        if (method === 'threads.archive') throw new DomainRpcError('outcome_uncertain', 'The link dropped before the answer.')
        return result
      }) as never)
      const clientRequestId = `archive-${++seq}`
      const lost = await tool('thread_archive', { threadId, clientRequestId })
      expect(lost.body, threadId).toMatchObject({ ok: false, status: 'uncertain', computer: nameOf() })
      expect(archivedThere(far)).toBe(true)
      if (threadId === sub.childThreadId) expect(archivedHere(sub.childThreadId)).toBe(false)
      lose.mockRestore()

      // A person there unarchives it before the retry: the retry learns the first answer and archives nothing again.
      await t.owner.orchestrator.archiveThread(far, false)
      const retry = await tool('thread_archive', { threadId, clientRequestId })
      expect(retry.isError, retry.text).toBeUndefined()
      expect(retry.body, threadId).toMatchObject({ archived: true })
      expect(archivedThere(far)).toBe(false)
      if (threadId === sub.childThreadId) expect(archivedHere(sub.childThreadId)).toBe(true)
    }
  }, 120_000)

  it('a person\'s Archive on its way there while an agent unarchives the stand-in: the unarchive goes after it, and both computers end unarchived', async () => {
    standInForTurns()
    const { tool } = await launcher()
    const sub = await farSubagent(tool)
    await finish(sub)
    const port = portOf()
    const real = port.call.bind(port)
    let reached!: () => void
    const atGate = new Promise<void>((resolve) => (reached = resolve))
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const order: boolean[] = []
    vi.spyOn(port, 'call').mockImplementation((async (node: string, method: string, params: Record<string, unknown>, options?: Loose) => {
      if (method === 'threads.archive' && params.archived === true) {
        reached()
        await gate
      }
      const result = await real(node, method, params, options as never)
      if (method === 'threads.archive') order.push(params.archived as boolean)
      return result
    }) as never)
    await t.caller.orchestrator.archiveThread(sub.childThreadId, true, { by: 'local' })
    const pass = service().pass()
    await atGate
    const unarchive = tool('thread_archive', { threadId: sub.childThreadId, archived: false })
    await new Promise((resolve) => setTimeout(resolve, 200))
    open()
    const [, out] = await Promise.all([pass, unarchive])
    expect(out.isError, out.text).toBeUndefined()
    expect(order).toEqual([true, false])
    expect(archivedHere(sub.childThreadId)).toBe(false)
    expect(archivedThere(sub.far)).toBe(false)
    expect(t.caller.runEngine.remoteArchive.get(sub.childThreadId)).toMatchObject({ archived: false, state: 'sent' })
  }, 120_000)

  it('the request for that computer is kept before the archive here: one that cannot be kept archives nothing, and one whose archive here never happened is dropped', async () => {
    standInForTurns()
    const { tool } = await launcher()
    const sub = await farSubagent(tool)
    await finish(sub)
    const want = vi.spyOn(t.caller.runEngine.remoteArchive, 'want').mockImplementation(() => {
      throw new Error('disk full')
    })
    await expect(t.caller.orchestrator.archiveThread(sub.childThreadId, true, { by: 'local' })).rejects.toThrow('disk full')
    expect(archivedHere(sub.childThreadId)).toBe(false)
    want.mockRestore()

    // The process ends between the two writes: the request is kept, the archive here never happens.
    const store = t.caller.threads
    const write = vi.spyOn(store, 'setThreadArchived').mockImplementationOnce(() => {
      throw new Error('process ended')
    })
    await expect(t.caller.orchestrator.archiveThread(sub.childThreadId, true, { by: 'local' })).rejects.toThrow('process ended')
    write.mockRestore()
    expect(t.caller.runEngine.remoteArchive.get(sub.childThreadId)).toMatchObject({ archived: true, state: 'pending' })
    const calls = vi.spyOn(portOf(), 'call')
    await service().pass()
    expect(archiveCalls(calls)).toHaveLength(0)
    expect(archivedThere(sub.far)).toBe(false)
    expect(t.caller.runEngine.remoteArchive.get(sub.childThreadId)).toMatchObject({ archived: false, state: 'sent' })
  }, 120_000)

  it('archiving a parent only stops its subagent there: its thread there stays open', async () => {
    standInForTurns()
    const { thread, tool } = await launcher()
    const sub = await farSubagent(tool)
    await finish(sub)
    await t.caller.orchestrator.archiveThread(thread.id, true, { by: 'local' })
    await service().pass()
    expect(archivedThere(sub.far)).toBe(false)
    expect(t.caller.runEngine.remoteArchive.get(sub.childThreadId)).toBeNull()
  }, 120_000)
})

/**
 * A thread link pasted into a chat: a plain `mousse://thread/<id>` written on another computer, the same as an id, a
 * link that names its computer, and one that names this computer. Inputs, each a row below: a thread there (plain id,
 * its link, its qualified link); a thread here (plain id, its link, its id qualified with this computer, in a read and in
 * a wait); a thread here whose id the other computer's list holds too; a private thread here whose id it holds; an id
 * nobody has; a caller that is private; an id two computers list; a qualified id that computer has no thread for, and one
 * of a thread this computer launched there and that was deleted there. A summary there and the last turns there, counted
 * by how many calls to that computer are open at once.
 */
describe('a thread link pasted from another computer', () => {
  /** A thread a person on the owner started, once this computer's list of that computer's threads has it. */
  const listedThere = async (name: string, messages?: Loose[]) => {
    const thread = t.owner.threads.createThread(name, undefined, undefined, { started: true } as never)
    if (messages) t.owner.threads.saveThreadData(thread.id, { ...t.owner.threads.loadThreadData(thread.id), messages: messages as never })
    else (t.owner.orchestrator as unknown as Loose).noteAgentLaunch(thread.id, `Notes of ${name}`)
    const lists = (t.caller as unknown as { bridge: { lists: { reconcile(): Promise<void>; locate(id: string): string[] } } }).bridge.lists
    // Reconciled while it waits: an earlier test in this file turns that computer's sharing off and on again.
    await vi.waitFor(async () => {
      await lists.reconcile()
      expect(lists.locate(thread.id)).toEqual([t.qualified(thread.id)])
    }, { timeout: 30_000, interval: 500 })
    return thread
  }
  /** Every routed call this computer makes, and the most open at once. */
  const countCalls = () => {
    const port = portOf()
    const real = port.call.bind(port)
    const methods: string[] = []
    let open = 0
    let most = 0
    const spy = vi.spyOn(port, 'call').mockImplementation((async (node: string, method: string, params: Record<string, unknown>, options?: Loose) => {
      methods.push(method)
      most = Math.max(most, ++open)
      try {
        return await real(node, method, params, options)
      } finally {
        open -= 1
      }
    }) as never)
    return { methods, most: () => most, restore: () => spy.mockRestore() }
  }

  it('a thread here wins over one there with the same id, and a private one here is never looked for there', async () => {
    const { tool } = await launcher()
    const mine = t.caller.threads.createThread(`Mine ${++seq}`, undefined, undefined, { started: true } as never)
    const secret = t.caller.threads.createThread(`Secret ${++seq}`, undefined, undefined, { started: true, localOnly: true } as never)
    // That computer's list holds both ids as well.
    vi.spyOn(portOf(), 'locate').mockImplementation((id: string) => [qualifyId(t.node, id)])
    const calls = countCalls()
    const read = await tool('thread_read', { threadId: mine.id, view: 'summary' })
    expect(read.isError, read.text).toBeUndefined()
    expect(read.body).toMatchObject({ threadId: mine.id, title: mine.name })
    const hidden = await tool('thread_read', { threadId: `mousse://thread/${secret.id}`, view: 'summary' })
    expect(hidden.refusal?.refused).toMatchObject({ code: 'scope_denied' })
    expect(calls.methods).toEqual([])
    // Refused in the same words as an id that no computer lists: nothing says a thread here has it.
    vi.mocked(portOf().locate!).mockReturnValue([])
    const nobody = 'no-such-thread-0000'
    const unknown = await tool('thread_read', { threadId: nobody, view: 'summary' })
    const words = (out: typeof unknown, id: string) => JSON.stringify(out.refusal?.refused).replaceAll(id, '<id>')
    expect(words(hidden, secret.id)).toBe(words(unknown, nobody))
    expect((unknown.refusal?.refused as Loose).fix).toContain('thread_search with computer')
  }, 120_000)

  it('a private thread does not look there; an id two computers list is refused with both', async () => {
    const theirs = await listedThere(`Pasted ${++seq}`)
    const secret = await launcher({ localOnly: true })
    const calls = countCalls()
    const refused = await secret.tool('thread_read', { threadId: theirs.id, view: 'summary' })
    expect(refused.refusal?.refused).toMatchObject({ code: 'scope_denied' })
    expect(calls.methods).toEqual([])
    // An older subagent of a private thread carries no flag of its own: it is private by the thread its tree started from,
    // so it looks nowhere either, and is never told which computers list an id.
    const root = t.caller.threads.createThread(`Private root ${++seq}`, undefined, undefined, { started: true, localOnly: true } as never)
    const inherited = await launcher()
    t.caller.threads.updateThreadMeta(inherited.thread.id, { lineage: { parentThreadId: root.id, rootThreadId: root.id, relationship: 'subagent' } } as never, { touch: false })
    const locate = vi.spyOn(portOf(), 'locate').mockReturnValue([t.qualified(theirs.id), qualifyId('nod_33333333333333333333333333', theirs.id)])
    const below = await inherited.tool('thread_read', { threadId: theirs.id, view: 'summary' })
    expect(below.refusal?.refused).toMatchObject({ code: 'scope_denied' })
    expect(below.text).not.toContain(t.node)
    expect(locate).not.toHaveBeenCalled()
    expect(calls.methods).toEqual([])
    locate.mockRestore()

    const { tool } = await launcher()
    const second = 'nod_33333333333333333333333333'
    vi.spyOn(portOf(), 'locate').mockReturnValue([t.qualified(theirs.id), qualifyId(second, theirs.id)])
    const two = await tool('thread_read', { threadId: theirs.id })
    expect(two.refusal?.refused).toMatchObject({ code: 'invalid_arguments' })
    expect(two.body.candidates.map((entry: Loose) => entry.threadId)).toEqual([t.qualified(theirs.id), qualifyId(second, theirs.id)])
    expect(calls.methods).toEqual([])
  }, 120_000)

  it('pages remote messages with opaque readMore.args cursors and rejects stale continuation', async () => {
    const longText = `REMOTE:${'x'.repeat(4200)}:END`
    const theirs = await listedThere(`Paged ${++seq}`, [
      { id: 'r0', role: 'user', content: 'Prompt', timestamp: '2026-11-16T10:00:00.000Z' },
      { id: 'r1', role: 'assistant', content: longText, timestamp: '2026-11-16T10:00:01.000Z' },
      { id: 'r2', role: 'assistant', content: 'Tail', timestamp: '2026-11-16T10:00:02.000Z' }
    ])
    const { tool } = await launcher()
    const targetId = t.qualified(theirs.id)

    const page1 = await tool('thread_read', { threadId: targetId, view: 'messages', limit: 2 })
    expect(page1.isError, page1.text).toBeUndefined()
    expect(page1.body.messages.map((m: Loose) => m.id)).toEqual(['r0', 'r1'])
    expect(page1.body).toMatchObject({ complete: false, nextCursor: expect.any(String), readMore: { tool: 'thread_read', args: { threadId: targetId, view: 'messages', cursor: page1.body.nextCursor, limit: 2 } } })
    expect(page1.body).not.toHaveProperty('nextAfterIndex')
    const cut = page1.body.messages[1]
    expect(cut).toMatchObject({ truncated: true, readMore: { tool: 'thread_read', args: { threadId: targetId, view: 'messages', cursor: expect.any(String), limit: 1 } } })
    expect(cut).not.toHaveProperty('textHash')
    expect(cut).not.toHaveProperty('nextTextOffset')

    const rest = await tool('thread_read', cut.readMore.args)
    expect(rest.isError, rest.text).toBeUndefined()
    expect(cut.text + rest.body.messages[0].text).toBe(longText)

    const recent = await tool('thread_read', { threadId: targetId, view: 'recent', turns: 1 })
    expect(recent.isError, recent.text).toBeUndefined()
    expect(recent.body.readMore).toMatchObject({ tool: 'thread_read', args: { threadId: targetId, view: 'messages', cursor: expect.any(String) } })
    const fromRecent = await tool('thread_read', recent.body.readMore.args)
    expect(fromRecent.isError, fromRecent.text).toBeUndefined()
    expect(fromRecent.body.messages[0].index).toBe(recent.body.fromIndex)

    // Mutate the remote anchor message before continuing: the cursor must be refused as stale.
    const saved = t.owner.threads.loadThreadData(theirs.id)
    t.owner.threads.saveThreadData(theirs.id, {
      ...saved,
      messages: saved.messages.map((m: Loose, i: number) => (i === 1 ? { ...m, content: 'Changed remotely' } : m))
    })
    const stale = await tool('thread_read', page1.body.readMore.args)
    expect(stale.refusal).toMatchObject({ code: 'stale_cursor' })
    const staleRow = await tool('thread_read', cut.readMore.args)
    expect(staleRow.refusal).toMatchObject({ code: 'stale_cursor' })
  }, 120_000)
})

describe('a refusal of that computer\'s agent reach, as the agent reads it (issue #1160)', () => {
  // Rows: the reach in the refusal's details, and a computer from before that detail, which says it only in words.
  it.each([
    ['launched, in details', { reach: 'launched' }, 'Agents on that computer may change only the threads they started here.', 'launched'],
    ['none, in details', { reach: 'none' }, 'This computer does not let agents on that computer work here.', 'none'],
    ['launched, in words only', undefined, 'Agents on that computer may change only the threads they started here.', 'launched'],
    ['none, in words only', undefined, 'This computer does not let agents on that computer work here.', 'none']
  ] as const)('%s', (_name, details, message, reach) => {
    const refusal = remoteReachRefusal(new DomainRpcError('agent_reach', message, details), 'Linux box', 'the message')
    expect(refusal).toMatchObject({ code: 'outside_agent_reach', computer: 'Linux box', details: { reach } })
    expect(refusal.message).toContain(reach === 'none' ? 'any thread there' : 'only the threads they started')
    expect(refusal.message).toContain('Settings → Devices')
  })
})

// Last in this file: it restarts the caller's daemon, and no test after it uses the linked pair.
describe('the app\'s Archive of a stand-in across a real restart', () => {
  it('kept while that computer is offline, it is sent by the restarted daemon once that computer answers', async () => {
    standInForTurns()
    const service = (t.caller.orchestrator as unknown as { remoteSubagents: RemoteSubagents }).remoteSubagents
    service.pause()
    const { tool } = await launcher()
    const started = await tool('thread_create', { kind: 'subagent', title: `Far worker ${++seq}`, message: 'Work there', workspace: 'isolated', computer: nameOf(), clientRequestId: `far-${seq}` })
    if (started.isError) throw new Error(JSON.stringify(started.body))
    const launched = await service.launch(started.body.delegationId)
    if (launched.ok !== true) throw new Error(JSON.stringify(launched))
    const childThreadId = started.body.childThreadId as string
    const task = t.caller.runEngine.remoteSubagents.listForChildThread(childThreadId)[0]!
    await t.caller.runEngine.settleRemoteRun(task.childRunId, 'completed', undefined, 'Done.')
    await vi.waitFor(async () => {
      await service.pass()
      expect(t.caller.runEngine.remoteSubagents.listForChildThread(childThreadId).every((row) => row.state === 'done')).toBe(true)
    }, { timeout: 20_000 })

    const offline = t.statusIs('offline')
    await t.caller.orchestrator.archiveThread(childThreadId, true, { by: 'local' })
    await service.pass()
    expect(t.caller.runEngine.remoteArchive.get(childThreadId)).toMatchObject({ state: 'pending' })
    offline.restore()
    vi.restoreAllMocks()

    const home = homeOf.get(t.caller)!
    await t.caller.stop()
    const restarted = await MousseMainService.create({ homeDir: home, repoRoot: home, headless: true })
    cleanups.push(() => restarted.stop())
    // Kept across the restart: read before it starts, as from then on that computer may answer at any moment.
    expect(restarted.threads.getThread(childThreadId)?.archivedAt).toBeTruthy()
    expect(restarted.runEngine.remoteArchive.get(childThreadId)).toMatchObject({ archived: true, state: 'pending' })
    expect(t.owner.threads.getThread(launched.remoteThreadId)?.archivedAt).toBeFalsy()
    restarted.netEngine.launcher = t.caller.netEngine.launcher
    await restarted.start()
    await restarted.netEngine.startHelper()
    await t.fabric.connect({ ...t.callerComputer, mms: restarted }, t.node)
    // Its own passes send it, once the link is up again.
    await vi.waitFor(() => expect(Boolean(t.owner.threads.getThread(launched.remoteThreadId)?.archivedAt)).toBe(true), { timeout: 60_000, interval: 500 })
    // Recorded here once that computer's answer arrives, a moment after it archived the thread.
    await vi.waitFor(() => expect(restarted.runEngine.remoteArchive.get(childThreadId)).toMatchObject({ state: 'sent' }))
  }, 180_000)
})
