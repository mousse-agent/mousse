/**
 * Issue #2202, slice 8: `thread_fork` with `sourceThreadId` naming a thread on another computer forks it there, over two
 * real daemons linked by Bridge. The caller's agent calls the tool through the app-tool registry over the caller
 * orchestrator's own host, so a call goes through the handler's branch, the reach check, the marked `thread.fork`, that
 * computer's agent checks, and the launch record here.
 *
 * Inputs listed before the cases:
 * - what is forked there: a person's thread with a finished run;
 * - who asks: an ordinary thread (in `auto`); a private thread;
 * - what that computer allows this one: agents may change only the threads they started (the default), none; a device
 *   limit stricter than the caller's mode;
 * - what happens after: the fork is the caller's own there (archived as only an agent-started thread may be), a retry
 *   with the same clientRequestId, an answer lost and retried from a later run, the same key for another thread, a
 *   computer from before the marked fork, one whose version cannot be read;
 * - the source's lineage: a subagent of a thread held to a stricter mode.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { parseQualifiedId } from '../../../../src/shared/threadRef'
import { appToolRegistry, appTurn, refusalOf } from '../../../run/appToolsFixture'
import { cleanupAll, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let seq = 0

const portOf = (): RemoteComputersPort => (t.caller.orchestrator as unknown as { remoteComputers: RemoteComputersPort }).remoteComputers
const nameOf = (): string => portOf().computers()!.find((entry) => entry.node === t.node)!.name
const ownerThreads = () => t.owner.threads.listAllThreads().length

beforeAll(async () => {
  t = await linked()
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  policy.set(t.callerNode, { work: true, agentReach: 'launched', maxPermissionMode: 'full' })
})

/** A thread on the caller (or `options.thread` again) with a new live run in `auto`, and its agent's tools. */
async function caller(options: { localOnly?: boolean; thread?: { id: string } } = {}) {
  const thread = options.thread ?? t.caller.threads.createThread(`Caller ${++seq}`, undefined, undefined, { permissionMode: 'auto', ...(options.localOnly ? { localOnly: true } : {}) } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `caller-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('caller run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  // The run works in its thread's mode, as a real turn's binding says.
  const real = t.caller.orchestrator.runPermissionMode.bind(t.caller.orchestrator)
  vi.spyOn(t.caller.orchestrator, 'runPermissionMode').mockImplementation((id) => (id === sent.runId ? 'auto' : real(id)))
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, host)
  turns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose; text: string }> => {
    const out = await registry.call(name, args, request({ threadId: thread.id, runId: sent.runId }))
    const refusal = refusalOf(out)
    if (refusal) return { isError: true, body: { ...refusal.details, message: refusal.message }, text: refusal.message }
    let body: Loose = {}
    try {
      body = JSON.parse(out.text)
    } catch {
      // A refusal in words.
    }
    return { ...(out.isError ? { isError: true } : {}), body, text: out.text }
  }
  return { thread, tool, runId: sent.runId }
}

/** A thread a person on the owner started, with one finished run, so it can be forked. */
async function personThread() {
  const thread = t.owner.threads.createThread(`Person ${++seq}`, undefined, undefined, { started: true, permissionMode: 'full' } as never)
  const sent = await t.owner.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `seed-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  t.owner.runEngine.markStarting(sent.runId)
  t.owner.runEngine.markRunning(sent.runId)
  t.owner.runEngine.markTerminal(sent.runId, 'completed')
  return { thread, id: t.qualified(thread.id) }
}

const forkArgs = (sourceThreadId: string, clientRequestId: string) => ({ sourceThreadId, seedFrom: 'current_head', title: 'Try another way', clientRequestId })

describe('thread_fork of a thread on another computer (#2202)', () => {
  it('forks it there as the caller\'s own: started by that agent, held to that computer\'s limit, and its to change', async () => {
    policy.set(t.callerNode, { agentReach: 'launched', maxPermissionMode: 'accept_edits' })
    const { thread: me, tool } = await caller()
    const source = await personThread()

    const out = await tool('thread_fork', forkArgs(source.id, 'fork-1'))
    expect(out.isError, out.text).toBeUndefined()
    expect(out.body).toMatchObject({ computer: nameOf() })
    const ref = parseQualifiedId(out.body.threadId)!
    expect(ref.node).toBe(t.node)
    const fork = t.owner.threads.getThread(ref.id)!
    expect(t.owner.runEngine.delegations.getLineage(ref.id)).toMatchObject({ parentThreadId: source.thread.id })
    // Started there by this computer's agent, in the caller's mode narrowed to the limit that computer set for this one.
    expect(fork.startedFrom).toMatchObject({ node: t.callerNode, agent: { thread: me.id } })
    expect(t.owner.orchestrator.threadPermissionMode(ref.id)).toBe('accept_edits')

    // A retry answers the same fork, and nothing more is made there.
    const before = ownerThreads()
    expect((await tool('thread_fork', forkArgs(source.id, 'fork-1'))).body.threadId).toBe(out.body.threadId)
    expect(ownerThreads()).toBe(before)

    // Agents here may change only the threads they started there: the fork, never the person's thread it came from.
    expect((await tool('thread_read', { threadId: out.body.threadId, view: 'summary' })).body).toMatchObject({ scope: 'launched' })
    expect((await tool('thread_archive', { threadId: source.id })).body).toMatchObject({ code: 'outside_agent_reach' })
    const archived = await tool('thread_archive', { threadId: out.body.threadId })
    expect(archived.isError, archived.text).toBeUndefined()
    expect(t.owner.threads.getThread(ref.id)?.archivedAt).toBeTruthy()
  }, 120_000)

  it('writes the fork with its starter and narrowed mode as the thread is made, and keeps a stricter limit of the source\'s lineage', async () => {
    const { thread: me, tool } = await caller()
    // The source is a subagent of a thread held to Ask there: its forks inherit that ceiling, whatever its own mode says.
    const parent = await personThread()
    t.owner.threads.updateThreadMeta(parent.thread.id, { permissionMode: 'ask' }, { touch: false })
    const source = await personThread()
    const parentRun = t.owner.runEngine.listRuns(parent.thread.id, { limit: 1 })[0]!
    t.owner.runEngine.delegations.createLineage({ threadId: source.thread.id, parentThreadId: parent.thread.id, parentRunId: parentRun.runId, relationship: 'subagent' })
    const created = vi.spyOn(t.owner.threads, 'createThread')
    const patched = vi.spyOn(t.owner.threads, 'updateThreadMeta')
    const out = await tool('thread_fork', forkArgs(source.id, 'fork-lineage'))
    expect(out.isError, out.text).toBeUndefined()
    const forkId = parseQualifiedId(out.body.threadId)!.id
    // The thread's first write carries the agent and the mode; nothing patches them on afterwards.
    const first = created.mock.calls.find(([, , , opts]) => (opts as { id?: string } | undefined)?.id === forkId)
    expect(first?.[3]).toMatchObject({ permissionMode: 'ask', startedFrom: { node: t.callerNode, agent: { thread: me.id, mode: 'ask' } } })
    expect(patched.mock.calls.filter(([id, partial]) => id === forkId && 'startedFrom' in (partial as object))).toHaveLength(0)
    expect(t.owner.orchestrator.threadPermissionMode(forkId)).toBe('ask')
  }, 120_000)

  it('answers a lost fork on a retry from a later run with the same request, and refuses the same key for another thread', async () => {
    const first = await caller()
    const source = await personThread()
    const other = await personThread()
    const port = portOf()
    const real = port.call.bind(port)
    const sent: Array<Record<string, unknown>> = []
    // The fork is made there, and its answer is lost on the way back.
    const lost = vi.spyOn(port, 'call').mockImplementation(async (node, method, params, options) => {
      if (method === 'thread.fork') sent.push(structuredClone(params))
      const result = await real(node, method, params, options)
      if (method === 'thread.fork' && sent.length === 1) throw Object.assign(new Error('The other computer did not confirm this.'), { code: 'outcome_uncertain' })
      return result
    })
    expect((await first.tool('thread_fork', forkArgs(source.id, 'fork-lost'))).body).toMatchObject({ ok: false, status: 'uncertain' })
    const before = ownerThreads()
    t.caller.runEngine.markTerminal(first.runId, 'completed')
    // A later run of the same thread retries with the same clientRequestId: the same request goes, and the same fork comes back.
    const later = await caller({ thread: first.thread })
    const again = await later.tool('thread_fork', forkArgs(source.id, 'fork-lost'))
    expect(again.isError, again.text).toBeUndefined()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    expect((sent[0]!.agent as { run: string }).run).toBe(first.runId)
    expect(ownerThreads()).toBe(before)
    lost.mockRestore()
    // The same key for another thread is refused here, and nothing is sent.
    const calls = vi.spyOn(port, 'call')
    const reused = await later.tool('thread_fork', forkArgs(other.id, 'fork-lost'))
    expect(reused.isError).toBe(true)
    expect(reused.text).toMatch(/already used for a different thread_fork/)
    expect(calls.mock.calls.filter(([, method]) => method === 'thread.fork')).toHaveLength(0)
  }, 120_000)

  it('is refused there, with nothing made, when that computer lets no agent of this one work there', async () => {
    policy.set(t.callerNode, { agentReach: 'none' })
    const { tool } = await caller()
    const source = await personThread()
    const before = ownerThreads()
    const out = await tool('thread_fork', forkArgs(source.id, 'fork-none'))
    expect(out).toMatchObject({ isError: true, body: { code: 'outside_agent_reach', computer: nameOf() } })
    expect(ownerThreads()).toBe(before)
  }, 120_000)

  it('a private caller is refused, and nothing is asked', async () => {
    const source = await personThread()
    const calls = vi.spyOn(portOf(), 'call')
    const { tool } = await caller({ localOnly: true })
    expect((await tool('thread_fork', forkArgs(source.id, 'fork-private'))).body).toMatchObject({ code: 'private_thread' })
    expect(calls).not.toHaveBeenCalled()
  }, 120_000)

  it('a computer from before the agent\'s fork is asked to update, and never sent a person\'s fork', async () => {
    const { tool } = await caller()
    const source = await personThread()
    const client = t.client()
    const real = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (...args: Parameters<typeof real>) => ({ ...(await real(...args)), 'thread.fork': 2 }))
    const calls = vi.spyOn(portOf(), 'call')
    const before = ownerThreads()
    const out = await tool('thread_fork', forkArgs(source.id, 'fork-old'))
    expect(out).toMatchObject({ isError: true, body: { code: 'computer_outdated', computer: nameOf() } })
    expect(out.text).toMatch(/^Update Mousse on /)
    expect(calls.mock.calls.filter(([, method]) => method === 'thread.fork')).toHaveLength(0)
    expect(ownerThreads()).toBe(before)
  }, 120_000)

  it('never sends an agent\'s fork to a computer whose version cannot be read', async () => {
    const { tool } = await caller()
    const source = await personThread()
    vi.spyOn(t.client(), 'versions').mockResolvedValue(undefined)
    const calls = vi.spyOn(portOf(), 'call')
    const before = ownerThreads()
    const out = await tool('thread_fork', forkArgs(source.id, 'fork-unknown'))
    expect(out).toMatchObject({ isError: true, body: { code: 'computer_version_unknown', computer: nameOf() } })
    expect(out.text).toMatch(/can't check .*'s version of Mousse/)
    expect(calls.mock.calls.filter(([, method]) => method === 'thread.fork')).toHaveLength(0)
    expect(ownerThreads()).toBe(before)
  }, 120_000)
})
