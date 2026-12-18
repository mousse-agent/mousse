/**
 * Issue #1160, docs/plans/agent-threads-architecture.md §4.2: an agent that sends with `notify` to a thread it launched on
 * another computer (`thread_send`, or `thread_create` with `computer`) is told when that work settles, as on one computer.
 * Two real daemons linked by Bridge; the caller's agent calls the tools through the app-tool registry over the caller
 * orchestrator's host. The owner's turns are stood in for (no provider runs), so a run's status there is what the test
 * sets on that computer's run engine. A notice is observed where Mousse hands it to the sender (`queueSettleNotice`:
 * its text, its structured item, its count and whether it may start a turn); the queue and the turn it starts from there
 * are the same as on one computer (`tests/run/threadSettleNoticeDaemon.test.ts`).
 *
 * Inputs listed before the cases:
 * - how the watch is made: `thread_create` with `computer` and a first message, `thread_send` to a launched thread;
 * - what happens there: the run ends with a long reply; it waits on a person first, then ends; a person edits the queued
 *   message there, so a new run carries it;
 * - what happens here: this daemon restarts (the watch resumes from its row); the link is down while the run ends;
 * - that computer refuses this device (blocked);
 * - the 24 hours pass;
 * - who hears: an idle launcher (the notice may start a turn, carrying the run's count there) and a
 *   subagent's thread (held).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { qualifyId } from '../../../../src/shared/threadRef'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import type { PlannedSettleNotice, SettleNotices } from '../../../../src/mms/orchestrator/settleNotices'
import { recordRunResultText } from '../../../../src/mms/run/delegation/hold'
import type { RunEngine } from '../../../../src/mms/run/RunEngine'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn } from '../../../run/appToolsFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let repo: { path: string }
let seq = 0
/** Every notice Mousse handed to a sender on the caller, in order. */
let delivered: Array<{ threadId: string; notice: PlannedSettleNotice; held: boolean }> = []

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim()
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-settle-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return path
}

const callerOrch = (): Loose => t.caller.orchestrator as unknown as Loose
const portOf = (): RemoteComputersPort => callerOrch().remoteComputers
const service = (): SettleNotices => callerOrch().settleNotices
const watchRow = (watchId: string): Loose => t.caller.runEngine.store.db.statement('SELECT * FROM thread_watches WHERE watch_id = ?').get(watchId) as Loose
const noticesFor = (threadId: string) => delivered.filter((entry) => entry.threadId === threadId)

/** What a restart of this daemon does to the watches: the service is made again and reads them from the run database alone. */
function restartWatches(): SettleNotices {
  service().stop()
  callerOrch().settleNotices = callerOrch().startSettleNotices(t.caller.runEngine as RunEngine)
  return service()
}

beforeAll(async () => {
  t = await linked()
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
  const path = folder()
  git(path, 'init', '-q')
  git(path, 'commit', '-q', '--allow-empty', '-m', 'root')
  const remote = `https://example.com/acme/${Math.random().toString(36).slice(2)}.git`
  git(path, 'remote', 'add', 'origin', remote)
  repo = { path }
  const copy = folder()
  git(copy, 'clone', '-q', path, '.')
  git(copy, 'remote', 'set-url', 'origin', remote)
  t.owner.projects.openProject(copy)
  // A watch that did not reach the computer tries again in a fifth of a second here, not in 5 s.
  callerOrch().remoteWatchRetryMs = 200
  restartWatches()
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  delivered = []
  policy.set(t.callerNode, { blocked: false, maxPermissionMode: 'accept_edits', agentReach: 'launched' })
})

/** The turns of both computers are stood in for; each notice handed to a sender here is recorded, then queued as usual. */
function standIn(): void {
  const done = (): Promise<unknown> => Promise.resolve({ message: '', actions: [] })
  for (const orch of [t.owner.orchestrator, t.caller.orchestrator] as unknown as Loose[]) {
    vi.spyOn(orch, 'startTurn').mockImplementation(done as never)
    vi.spyOn(orch, 'runTurnOnSession').mockImplementation(done as never)
  }
  const real = callerOrch().queueSettleNotice.bind(t.caller.orchestrator)
  vi.spyOn(callerOrch(), 'queueSettleNotice').mockImplementation(((threadId: string, notice: PlannedSettleNotice, held: boolean) => {
    delivered.push({ threadId, notice, held })
    return real(threadId, notice, held)
  }) as never)
}

/** A thread on the caller with a live run, and its agent's tools. */
async function launcher() {
  const project = t.caller.projects.openProject(repo.path)
  const thread = t.caller.threads.createThread(`Launcher ${++seq}`, project.id, project.path, { permissionMode: 'auto' } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `launcher-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('launcher run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  const real = t.caller.orchestrator.runPermissionMode.bind(t.caller.orchestrator)
  vi.spyOn(t.caller.orchestrator, 'runPermissionMode').mockImplementation((id) => (id === sent.runId ? 'auto' : real(id)))
  const host = callerOrch().mcpToolHost() as AppToolHost
  const { registry, turns: appTurns, request } = appToolRegistry(t.caller.runEngine, host)
  appTurns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose; text: string }> => {
    const out = await registry.call(name, args, request({ threadId: thread.id, runId: sent.runId }))
    let body: Loose = {}
    try {
      body = JSON.parse(out.text)
    } catch {
      // A refusal in words.
    }
    return { ...(out.isError ? { isError: true } : {}), body, text: out.text }
  }
  /** A thread launched on the owner by this launcher's agent (with `notify` when asked). */
  const launch = async (message?: string, notify = false) => {
    const out = await tool('thread_create', { kind: 'thread', computer: t.node, title: `Launched ${++seq}`, ...(message ? { message } : {}), ...(notify ? { notify: true, userRequestedThread: true } : {}), clientRequestId: `launch-${seq}` })
    if (out.isError) throw new Error(out.text)
    const far = t.caller.runEngine.remoteLaunches.listForLauncher(thread.id).at(-1)!.remoteThreadId!
    return { far, id: qualifyId(t.node, far), runId: out.body.runId as string | undefined, body: out.body }
  }
  /** The launcher's own turn ends: a notice may then start a turn of its own. */
  const idle = () => t.caller.runEngine.markTerminal(sent.runId, 'completed')
  return { thread, runId: sent.runId, tool, launch, idle }
}

/** The run there starts, as its turn would. */
function running(runId: string): void {
  t.owner.runEngine.markStarting(runId)
  t.owner.runEngine.markRunning(runId)
}

/** The run there ends with `reply` as its final text, as its turn would. */
function finish(runId: string, reply?: string, status: 'completed' | 'failed' = 'completed'): void {
  if (reply) recordRunResultText(t.owner.runEngine.store, t.owner.runEngine.getRun(runId)!, reply)
  t.owner.runEngine.markTerminal(runId, status)
}

describe('notify on a thread launched on another computer (issue #1160)', () => {
  it('survives a restart of this daemon and a link that was down: the computer offline is never a false end', async () => {
    standIn()
    const { thread, launch, idle } = await launcher()
    const { runId, body } = await launch('Build it.', true)
    running(runId!)
    idle()
    // The link goes down, and this daemon restarts: the new service has only the watch's row.
    const offline = t.statusIs('offline')
    const port = portOf()
    const calls = vi.spyOn(port, 'call')
    const versions = vi.spyOn(port, 'versions')
    const asked = (): number => calls.mock.calls.length + versions.mock.calls.length
    const fresh = restartWatches()
    expect(fresh.remote!.following()).toContain(body.notify.watchId)
    // The run ends there while nobody can ask: no notice, the watch stays, and it keeps trying.
    finish(runId!, 'Built.')
    await vi.waitFor(() => expect(asked()).toBeGreaterThan(4), { timeout: 20_000 })
    expect(noticesFor(thread.id)).toHaveLength(0)
    expect(watchRow(body.notify.watchId)).toMatchObject({ state: 'active', end_notice: null })
    // The link is back.
    offline.restore()
    fresh.remoteReachable()
    await vi.waitFor(() => expect(noticesFor(thread.id)).toHaveLength(1), { timeout: 20_000 })
    expect(noticesFor(thread.id)[0]!.notice.item).toMatchObject({ event: 'ended', status: 'completed', runId })
    expect(noticesFor(thread.id)[0]!.notice.text).toContain('Built.')
  }, 120_000)
})
