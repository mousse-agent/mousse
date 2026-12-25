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
import type { ComputerNames, RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { parseQualifiedId } from '../../../../src/shared/threadRef'
import { appToolRegistry, appTurn, refusalOf } from '../../../run/appToolsFixture'
import { cleanupAll, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let seq = 0

const portOf = (): RemoteComputersPort & ComputerNames => (t.caller.orchestrator as unknown as { computerNames: RemoteComputersPort & ComputerNames }).computerNames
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
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `caller-send-${seq}`, source: 'gui' })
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
  const sent = await t.owner.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `seed-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  t.owner.runEngine.markStarting(sent.runId)
  t.owner.runEngine.markRunning(sent.runId)
  t.owner.runEngine.markTerminal(sent.runId, 'completed')
  return { thread, id: t.qualified(thread.id) }
}

const forkArgs = (sourceThreadId: string, clientRequestId: string) => ({ sourceThreadId, title: 'Try another way', clientRequestId })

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
    expect(out.body).toMatchObject({ permissionMode: 'accept_edits', modeLimit: { asked: 'auto', got: 'accept_edits', by: nameOf() } })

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

  it('a fork held to its source\'s own mode is not put down to that computer\'s limit', async () => {
    policy.set(t.callerNode, { agentReach: 'launched', maxPermissionMode: 'accept_edits' })
    const { tool } = await caller()
    const source = await personThread()
    t.owner.threads.updateThreadMeta(source.thread.id, { permissionMode: 'ask' })
    const out = await tool('thread_fork', forkArgs(source.id, 'fork-source'))
    expect(out.body).toMatchObject({ permissionMode: 'ask' })
    expect(out.body).not.toHaveProperty('modeLimit')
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
