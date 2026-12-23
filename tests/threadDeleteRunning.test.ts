/**
 * Deleting a thread while its turn runs, through the real profile and protocol: the delete stops the turn (its queue
 * goes with the thread), leaves no provider turn running, and reports success. A delete that will be refused stops
 * nothing. A window's reads that arrive while the delete runs make it wait, not fail, and an unarchive meanwhile keeps
 * the thread. Other threads' work goes on through a delete, unless it touches the deleted thread's worktree or files,
 * or (for an expiry, which takes the worktree) its repository.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../src/mms/harness/adapter'
import type { ProviderDriverKind, ProviderRef } from '../src/shared/providerInstances'
import type { Thread } from '../src/shared/types'
import { testHarness } from '../src/mms/run/testkit/harness'
import { sharedThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { PI, piAdapter, waitFor } from './run/phase6Fixture'
import { PI_TEST_CAPABILITIES } from './support/piStub'
import { archived } from './support/archived'
import { readThreadWorkspaceRecord, ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { runInWorkScope } from '../src/mms/execution/workScope'
import type { ThreadWorkspaceMetadata } from '../src/shared/workspace'

vi.setConfig({ testTimeout: 60_000 })

/** A provider whose turns stream until each is stopped, as long turns do. Each turn reports its thread as its session. */
class SlowAdapter implements ProviderAdapter {
  private readonly running = new Map<string, Set<() => void>>()
  /** Asks the person a question from a turn whose prompt says `@@ASK`; the turn's end (its abort) withdraws it. */
  ask?: (threadId: string, signal: AbortSignal) => void
  constructor(readonly driver: ProviderDriverKind, readonly capabilities: ProviderCapabilities) {}
  configured(): boolean { return true }
  live(threadId?: string): number {
    if (threadId) return this.running.get(threadId)?.size ?? 0
    return [...this.running.values()].reduce((sum, set) => sum + set.size, 0)
  }
  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, _host: AdapterHost): Promise<TurnResult> {
    const providerRef: ProviderRef = { provider: input.llmProvider, model: input.model, sessionId: input.threadId }
    sink.providerRef(providerRef)
    const set = this.running.get(input.threadId) ?? new Set()
    this.running.set(input.threadId, set)
    let stop = () => {}
    const stopped = new Promise<void>((resolve) => { stop = resolve })
    set.add(stop)
    // As a real provider does: the shutdown at the end of a test ends a queued message's turn too.
    input.signal.addEventListener('abort', stop, { once: true })
    try {
      sink.text({ phase: 'delta', content: 'working', contentIndex: 0 })
      if (input.prompt.includes('@@ASK')) this.ask?.(input.threadId, input.signal)
      await stopped
      return { text: '', aborted: true, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
    } finally {
      set.delete(stop)
    }
  }
  /** Stops the turns of the thread `ref` names; without one, every turn (the end of a test). */
  async interrupt(ref?: ProviderRef): Promise<'interrupted' | 'not_active'> {
    const sets = ref?.sessionId ? [this.running.get(ref.sessionId) ?? new Set<() => void>()] : [...this.running.values()]
    const waiting = sets.flatMap((set) => [...set])
    for (const stop of waiting) stop()
    return waiting.length ? 'interrupted' : 'not_active'
  }
}

type Harness = Awaited<ReturnType<typeof lifecycleHarness>>

async function profile() {
  const f = await lifecycleHarness()
  const adapter = new SlowAdapter('pi', PI_TEST_CAPABILITIES)
  f.services.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'deterministic' } })
  f.services.orchestrator.setHarness(testHarness({ profileHome: f.services.getProfileHomeDir(), adapters: [adapter] }))
  try {
    await f.services.start()
  } catch (error) {
    await f.close()
    throw error
  }
  const sends: Promise<unknown>[] = []
  const pending = (threadId: string) => f.services.runEngine.queue.list(threadId).filter((item) => item.state === 'pending').length
  adapter.ask = (threadId, signal) => {
    void f.services.questions.requestAnswers([{ id: 'layout', prompt: 'Which layout?', options: [{ id: 'table', label: 'Table' }, { id: 'list', label: 'List' }] }] as never, threadId, { signal }).catch(() => undefined)
  }
  /** Starts a long turn in `threadId`, and queues a second message behind it unless `queue` is false. */
  const run = async (threadId: string, queue = true, content = 'take your time') => {
    sends.push(f.rpc.request('orchestrator.send', { threadId, content }).catch(() => undefined))
    await waitFor(() => adapter.live(threadId) === 1, 'the turn to reach the provider')
    if (!queue) return
    sends.push(f.rpc.request('orchestrator.send', { threadId, content: 'and then this' }).catch(() => undefined))
    await waitFor(() => pending(threadId) === 1, 'the queued message')
  }
  const thread = async (name: string) => (await f.rpc.request<{ thread: Thread }>('threads.create', { name })).thread
  const close = async () => {
    // A turn that starts after one interrupt (a queued message, a held send let go) is stopped by the next.
    let settled = false
    const all = Promise.all(sends).then(() => { settled = true })
    while (!settled) {
      await adapter.interrupt()
      await Promise.race([all, new Promise((resolve) => setTimeout(resolve, 200))])
    }
    // The thread's last save sends its search index notice a second later. In tests the index runs in this process on
    // one shared engine that outlives the daemon, so it is closed here, or its file stays open and the folder cannot go.
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    await sharedThreadDbClient().call('closeEverything')
    await f.close()
  }
  return { f, adapter, run, pending, thread, close, sends }
}

function holdMcpStartup(services: MmsProfileServices) {
  const reachedMcp = Promise.withResolvers<void>()
  const releaseMcp = Promise.withResolvers<void>()
  const mcp = services.mcpServer
  const startMcp = mcp.start.bind(mcp)
  vi.spyOn(mcp, 'start').mockImplementationOnce(async () => {
    reachedMcp.resolve()
    await releaseMcp.promise
    await startMcp()
  })
  return { reached: reachedMcp.promise, release: releaseMcp.resolve }
}

it('holds concurrent profile bindings until the secondary profile starts its worker', async () => {
  const f = await lifecycleHarness()
  const peer = await f.connect()
  const host = f.main.getInstallationHost()!
  const mcp = holdMcpStartup(f.services)
  const bothLookedUp = Promise.withResolvers<void>()
  const getServices = host.getProfileServices.bind(host)
  let pendingLookups = 0
  let finishedLookups = 0
  vi.spyOn(host, 'getProfileServices').mockImplementation(async (...args) => {
    if (++pendingLookups === 2) bothLookedUp.resolve()
    const services = await getServices(...args)
    finishedLookups++
    return services
  })
  // Both clients can try to bind while a newly active profile is starting.
  host.startAfterReadyWork()
  const starting = f.services.start()
  let binding: Promise<Array<{ profile: { id: string } }>> | undefined
  try {
    await mcp.reached
    binding = Promise.all([f.rpc, peer].map((client) =>
      client.request<{ profile: { id: string } }>('profiles.bind', { profile: f.alice.id })))
    void binding.catch(() => undefined)
    await Promise.race([bothLookedUp.promise, binding])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finishedLookups).toBe(0)
    mcp.release()
    expect((await binding).map(({ profile }) => profile.id)).toEqual([f.alice.id, f.alice.id])
    expect(f.services.effectWorker?.signal).toBeDefined()
  } finally {
    mcp.release()
    try { await Promise.allSettled([starting, binding]) } finally { await f.close() }
  }
})

it('keeps a question from a turn that starts while the profile is activating', async () => {
  const f = await lifecycleHarness()
  const { services } = f
  const thread = services.threads.createThread('Question during activation')
  const asked = Promise.withResolvers<void>()
  const adapter = piAdapter(async (input) => {
    const answer = services.questions.requestAnswers(
      [{ id: 'layout', prompt: 'Which layout?', options: [{ id: 'table', label: 'Table' }] }],
      input.threadId,
      { signal: input.signal }
    )
    asked.resolve()
    return `Layout: ${(await answer).layout}`
  })
  services.settings.set({ provider: PI })
  services.orchestrator.setHarness(testHarness({ profileHome: services.getProfileHomeDir(), adapters: [adapter] }))
  const netStarting = Promise.withResolvers<void>()
  const releaseNet = Promise.withResolvers<void>()
  const startNet = services.net.start.bind(services.net)
  vi.spyOn(services.net, 'start').mockImplementationOnce(async () => {
    netStarting.resolve()
    await releaseNet.promise
    await startNet()
  })
  const starting = services.start()
  let sending: ReturnType<typeof services.orchestrator.send> | undefined
  try {
    await Promise.race([netStarting.promise, starting])
    sending = services.orchestrator.send('Pick a layout', false, { threadId: thread.id })
    void sending.catch(() => undefined)
    await Promise.race([asked.promise, sending])
    releaseNet.resolve()
    await starting
    const { pending } = await f.rpc.request<{ pending: Array<{ requestId: string }> }>('orchestrator.pendingQuestions', { threadId: thread.id })
    expect(pending).toHaveLength(1)
    await expect(f.rpc.request('orchestrator.answerQuestions', { requestId: pending[0].requestId, answers: { layout: 'table' } })).resolves.toEqual({ ok: true })
    await expect(sending).resolves.toMatchObject({ message: 'Layout: table' })
  } finally {
    releaseNet.resolve()
    await starting.catch(() => undefined)
    await f.close()
    await sending?.catch(() => undefined)
  }
})

it('closes a late MCP listener when a profile stops during worker startup', async () => {
  const f = await lifecycleHarness()
  const mcp = holdMcpStartup(f.services)
  const starting = f.services.start()
  const startupRefused = expect(starting).rejects.toMatchObject({ code: 'profile_draining' })
  const stopMcp = vi.spyOn(f.services.mcpServer, 'stop')
  try {
    await mcp.reached
    const stopping = f.services.stop()
    await waitFor(() => stopMcp.mock.calls.length > 0, 'shutdown to reach MCP cleanup')
    mcp.release()
    await Promise.all([startupRefused, stopping])
    expect(f.services.effectWorker).toBeNull()
    expect(f.services.mcpServer.running).toBe(false)
  } finally {
    mcp.release()
    await startupRefused
    await f.close()
  }
})

/** Delete answers with the thread moved aside into the trash; its data is deleted in the background right after. */
async function expectDeleted(services: MmsProfileServices, reply: { lifecycle: { state: string } }): Promise<void> {
  expect(reply.lifecycle.state).toBe('deleting')
  const { taskId } = reply.lifecycle as { taskId?: string }
  await services.deletesSettled()
  expect(services.threads.lifecycleStore.require(taskId!).state).toBe('purged')
}

/** Every Stop the profile makes: a refused delete makes none. */
const stopsFor = (services: MmsProfileServices) => vi.spyOn(services.orchestrator, 'stopThread')

/** A Git repository opened as a project of the profile, for threads with worktrees. */
function project(f: Harness): { repo: string; projectId: string } {
  const repo = join(f.root, `repo-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'owner@example.test')
  git('config', 'user.name', 'Owner')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
  return { repo, projectId: f.services.projects.openProject(repo).id }
}

/** A thread of the project with a worktree of its own. */
async function worktreeThread(f: Harness, at: { repo: string; projectId: string }, name: string): Promise<{ thread: Thread; workspace: ThreadWorkspaceMetadata }> {
  const thread = f.services.threads.createThread(name, at.projectId, at.repo, { worktreeEnabled: true, started: true })
  const workspace = await new ThreadWorkspaceManager(f.services.threads.getThreadDir(thread.id)).provision(thread.id, 'main', at.repo, undefined, undefined, undefined, { nameFrom: name })
  return { thread, workspace }
}

/** Records that `threadId` works in `workspace`'s folder (its own worktree, or another thread's): what a delete reads. */
function worksIn(f: Harness, threadId: string, workspace: ThreadWorkspaceMetadata): void {
  writeFileSync(join(f.services.threads.getThreadDir(threadId), 'workspace.json'), JSON.stringify({ ...workspace, threadId }))
}

/** A subagent of `parentId` that works in its parent's folder (`shared`): it has no workspace record of its own. */
function sharedSubagent(f: Harness, parentId: string, sharedPath: string): Thread {
  return f.services.threads.createThread('shared subagent', undefined, undefined, {
    started: true,
    lineage: { parentThreadId: parentId, rootThreadId: parentId, relationship: 'subagent' },
    ownerThreadId: parentId,
    workspaceBinding: { policy: 'shared', sharedPath }
  })
}

/** Nothing of `threadId` was touched: listed, active, and its turn running (or not) with its queue as it was. */
function untouched(p: Awaited<ReturnType<typeof profile>>, threadId: string, queued = 1, running = 1): void {
  expect(p.f.services.threads.getThread(threadId)).toBeDefined()
  expect(p.f.services.threads.lifecycleStore.get(threadId)?.state ?? 'active').toBe('active')
  expect(p.adapter.live(threadId)).toBe(running)
  expect(p.pending(threadId)).toBe(queued)
}

describe('a delete is refused, stopping nothing, while anything runs in the thread', () => {
  it('its own turn runs: the turn and its queue go on, and nothing moves', async () => {
    const p = await profile()
    try {
      const target = await p.thread('still running')
      const subagent = p.f.services.threads.createThread('its subagent', undefined, undefined, { started: true, lineage: { parentThreadId: target.id, rootThreadId: target.id, relationship: 'subagent' } })
      await p.run(target.id)
      archived(p.f.services.threads, target.id)
      const folder = p.f.services.threads.getThreadDir(target.id)
      const stops = stopsFor(p.f.services)
      // Its send, waiting for the turn, is work of the thread the delete would remove.
      await expect(p.f.rpc.request('threads.delete', { threadId: target.id })).rejects.toThrow(/work in this thread or its subagent threads is still active/)
      expect(stops).not.toHaveBeenCalled()
      untouched(p, target.id)
      expect(existsSync(join(folder, 'meta.json'))).toBe(true)
      expect(p.f.services.threads.getThread(subagent.id)).toBeDefined()
      expect(p.f.services.threads.lifecycleStore.get(subagent.id)?.state ?? 'active').toBe('active')
    } finally {
      await p.close()
    }
  })

  it('a turn of its subagent runs: the delete is refused and the subagent goes on', async () => {
    const p = await profile()
    try {
      const target = await p.thread('parent at rest')
      const subagent = p.f.services.threads.createThread('working subagent', undefined, undefined, { started: true, lineage: { parentThreadId: target.id, rootThreadId: target.id, relationship: 'subagent' } })
      await p.run(subagent.id, false)
      archived(p.f.services.threads, target.id)
      await expect(p.f.rpc.request('threads.delete', { threadId: target.id })).rejects.toThrow(/work in this thread or its subagent threads is still active/)
      untouched(p, target.id, 0, 0)
      expect(p.adapter.live(subagent.id)).toBe(1)
    } finally {
      await p.close()
    }
  })

  it('a thread it launched still runs', async () => {
    const p = await profile()
    try {
      const creator = await p.thread('creator')
      const launched = p.f.services.threads.createThread('launched by it', undefined, undefined, { started: true, createdByThreadId: creator.id })
      await p.run(launched.id, false)
      archived(p.f.services.threads, creator.id)
      await expect(p.f.rpc.request('threads.delete', { threadId: creator.id })).rejects.toThrow(/a thread it launched is still running/)
      untouched(p, creator.id, 0, 0)
      expect(p.adapter.live(launched.id)).toBe(1)
      expect(p.f.services.threads.getThread(launched.id)).toBeDefined()
    } finally {
      await p.close()
    }
  })
})

describe('other threads keep working through a delete', () => {
  it('deletes a thread while another streams: the other keeps streaming, and its queue stays', async () => {
    const p = await profile()
    try {
      const target = await p.thread('to delete')
      const other = await p.thread('still working')
      await p.run(other.id)
      archived(p.f.services.threads, target.id)
      const stops = stopsFor(p.f.services)
      const reply = await p.f.rpc.request<{ lifecycle: { state: string } }>('threads.delete', { threadId: target.id })
      await expectDeleted(p.f.services, reply)
      expect(p.f.services.threads.getThread(target.id)).toBeUndefined()
      // The other thread's turn was never stopped.
      expect(stops.mock.calls.filter(([threadId]) => threadId === other.id)).toEqual([])
      untouched(p, other.id)
      expect(p.f.services.orchestrator.isTurnActive(other.id)).toBe(true)
      // Its thread still reads and writes: a window's read answers, and another message joins the queue.
      const read = await p.f.rpc.request<{ thread: Thread }>('threads.get', { threadId: other.id })
      expect(read.thread.id).toBe(other.id)
      p.sends.push(p.f.rpc.request('orchestrator.send', { threadId: other.id, content: 'one more' }).catch(() => undefined))
      await waitFor(() => p.pending(other.id) === 2, 'the next message to be queued')
      expect(p.adapter.live(other.id)).toBe(1)
    } finally {
      await p.close()
    }
  })

  it('deletes a shared subagent while its parent works in the worktree they share, and the worktree stays', async () => {
    const p = await profile()
    try {
      const at = project(p.f)
      const { thread: parent, workspace } = await worktreeThread(p.f, at, 'parent')
      const child = sharedSubagent(p.f, parent.id, workspace.worktreePath)
      expect(readThreadWorkspaceRecord(p.f.services.threads.getThreadDir(child.id))).toBeUndefined()
      await p.run(parent.id, false)
      archived(p.f.services.threads, child.id)
      const reply = await p.f.rpc.request<{ lifecycle: { state: string } }>('threads.delete', { threadId: child.id })
      await expectDeleted(p.f.services, reply)
      expect(p.f.services.threads.getThread(child.id)).toBeUndefined()
      // The parent's turn, its worktree and its record of it are as they were.
      expect(p.adapter.live(parent.id)).toBe(1)
      expect(existsSync(join(workspace.worktreePath, 'a.txt'))).toBe(true)
      expect(readThreadWorkspaceRecord(p.f.services.threads.getThreadDir(parent.id))?.worktreePath).toBe(workspace.worktreePath)
    } finally {
      await p.close()
    }
  })
})

describe('a delete is refused, stopping nothing, while other work touches what it deletes', () => {
  it('another thread works in its worktree', async () => {
    const p = await profile()
    try {
      const at = project(p.f)
      const { thread: target, workspace } = await worktreeThread(p.f, at, 'to delete')
      const other = await p.thread('in its worktree')
      await p.run(other.id, false)
      worksIn(p.f, other.id, workspace)
      archived(p.f.services.threads, target.id)
      const stops = stopsFor(p.f.services)
      await expect(p.f.rpc.request('threads.delete', { threadId: target.id })).rejects.toThrow(/another thread is working in its worktree/)
      expect(stops).not.toHaveBeenCalled()
      untouched(p, target.id, 0, 0)
      expect(p.adapter.live(other.id)).toBe(1)
    } finally {
      await p.close()
    }
  })

  it('a send with no thread yet (`__unbound__`) is in flight, even one made from another thread\'s work', async () => {
    const p = await profile()
    let release = () => {}
    let send: Promise<unknown> | undefined
    try {
      const target = await p.thread('to delete')
      const other = await p.thread('makes the send')
      archived(p.f.services.threads, target.id)
      const hold = new Promise<void>((resolve) => { release = resolve })
      const orchestrator = p.f.services.orchestrator
      vi.spyOn(orchestrator as unknown as { sendOwned: () => Promise<unknown> }, 'sendOwned').mockImplementation(async () => { await hold; return {} })
      vi.spyOn(orchestrator, 'getBoundThreadId').mockReturnValue(null)
      send = runInWorkScope({ threadIds: [other.id] }, () => orchestrator.send({ content: 'hello' } as never))
      await waitFor(() => orchestrator.getOwnedWork().some((entry) => entry.label === 'send'), 'the send to be in flight')
      // The profile's, never the scope of the work that made it.
      const sends = orchestrator.getOwnedWork().filter((entry) => entry.label === 'send')
      expect(sends.map((entry) => entry.scope)).toEqual([null])
      const stops = stopsFor(p.f.services)
      await expect(p.f.rpc.request('threads.delete', { threadId: target.id })).rejects.toThrow(/profile execution is still active/)
      expect(stops).not.toHaveBeenCalled()
      untouched(p, target.id, 0, 0)
    } finally {
      release()
      await send?.catch(() => undefined)
      vi.restoreAllMocks()
      await p.close()
    }
  })
})
