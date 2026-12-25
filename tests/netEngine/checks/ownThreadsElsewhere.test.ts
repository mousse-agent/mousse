/**
 * A thread started from this computer on another one is this computer's own when it is read back: over two real daemons
 * paired through the engine, where the other computer keeps this one under a private id this one never learns. Its work
 * tells this computer's windows, `thread_list` names it as the caller's, and the project it was started from stays this
 * computer's, and a message an agent here sent there names its thread. A thread somebody there started tells them nothing,
 * until it is written in from here.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppToolHost } from '../../../src/mms/run/mcp/appTools'
import { qualifyRoutedResult } from '../../../src/shared/bridge/routedIds'
import { parseQualifiedId } from '../../../src/shared/threadRef'
import { appToolRegistry, appTurn } from '../../run/appToolsFixture'
import { holdTurn } from '../../net/bridge/routed/routerFixture'
import { eventually, pairProfiles, type Pair } from './harness'

type Loose = Record<string, any>

describe('a thread started from here on another computer', () => {
  let pair: Pair
  let tool: (name: string, args: Loose) => Promise<Loose>
  /** The thread here that agent works in. */
  let launcher: string

  /** The tools of an agent whose turn runs in a thread of this computer. */
  async function agent(folder: string): Promise<typeof tool> {
    const { projects, threads, runEngine, orchestrator } = pair.caller
    const project = projects.openProject(folder)
    const thread = threads.createThread('Launcher', project.id, project.path, { permissionMode: 'auto' })
    const sent = await runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'launcher', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('the launcher has no run')
    launcher = thread.id
    runEngine.markStarting(sent.runId)
    runEngine.markRunning(sent.runId)
    vi.spyOn(orchestrator, 'runPermissionMode').mockReturnValue('auto')
    const { registry, turns, request } = appToolRegistry(runEngine, (orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost())
    turns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
    return async (name, args) => {
      const out = await registry.call(name, args, request({ threadId: thread.id, runId: sent.runId }))
      if (out.isError) throw new Error(out.text)
      return JSON.parse(out.text)
    }
  }

  /** The thread's id on its own computer. */
  const there = (id: string): string => parseQualifiedId(id)!.id

  /** What this computer's windows are told, and may notify from, when the thread there becomes `state`. */
  async function told(id: string, state: 'processing' | 'awaiting_input'): Promise<string[]> {
    const from = pair.events.length
    pair.owner.threadRuntimes.setActivity(there(id), state)
    await eventually(() => expect(pair.caller.remoteLists!.activity()[id]).toBe(state), 20_000)
    return pair.events.slice(from).filter((event) => event.type === 'activity' && event.data.threadId === id).map((event) => event.data.state)
  }

  beforeAll(async () => {
    pair = await pairProfiles()
    tool = await agent(pair.folder())
  }, 120_000)
  afterAll(() => pair?.close(), 60_000)

  /** A thread that agent starts on the other computer, by its id here. */
  async function started(title: string): Promise<string> {
    const project = pair.owner.projects.openProject(pair.folder())
    const { threadId } = await tool('thread_create', { kind: 'thread', computer: pair.ownerOnCaller, projectId: pair.q(project.id), title, clientRequestId: title })
    return threadId
  }

  it('by an agent, thread_list names it as the caller\'s, also before anything ran in it', async () => {
    const id = await started('Listed')
    const { threads } = await tool('thread_list', { computer: pair.ownerOnCaller })
    expect(threads).toMatchObject([{ id, startedByYou: true }])
  }, 60_000)

  it('its work tells the windows here, though nobody here opened it', async () => {
    const id = await started('Watched')
    expect(await told(id, 'awaiting_input')).toEqual(['awaiting_input'])
  }, 60_000)

  it('the project here it was started from stays one of this computer', async () => {
    const thread = pair.owner.threads.createThread('From a project', undefined, undefined, { startedFrom: { node: pair.callerOnOwner, projectId: 'local-project' } })
    const read = await pair.dispatch('threads.get', { threadId: pair.q(thread.id) })
    expect(read.thread.startedFrom.projectId).toBe('local-project')
  }, 60_000)

  it('one somebody there started tells the windows here only once it was written in from here', async () => {
    const thread = pair.owner.threads.createThread('Theirs', undefined, undefined, { started: true })
    expect(await told(pair.q(thread.id), 'processing')).toEqual([])
    pair.owner.threads.updateThreadMeta(thread.id, { sentFrom: { node: pair.callerOnOwner } }, { touch: false })
    expect(await told(pair.q(thread.id), 'awaiting_input')).toEqual(['awaiting_input'])
  }, 60_000)

  it('a message an agent here sent there names this computer\'s own thread as its sender, also one that waited there', async () => {
    await pair.owner.start()
    const turns = holdTurn(pair.owner, 'Done.')
    const id = await started('Asked')
    await tool('thread_send', { threadId: id, content: 'First.', clientRequestId: 'first' })
    await turns.entered
    await tool('thread_send', { threadId: id, content: 'Second.', clientRequestId: 'second' })
    turns.release()
    const sent = async (): Promise<Loose[]> => (await pair.dispatch('thread.snapshot', { threadId: id })).messages.filter((message: Loose) => message.role === 'user')
    await vi.waitFor(async () => expect(await sent()).toHaveLength(2), { timeout: 20_000 })
    const me = { node: pair.caller.net.runtime().identity.self()!.node, thread: launcher }
    expect((await sent()).map((message) => message.origin.from)).toMatchObject([me, me])
  }, 90_000)

  // What the other computer sends, by which computer started the thread, and sent the message, as this one is placed to it.
  it.each([
    ['this computer', 'here', { node: 'nod_me', projectId: 'p1' }],
    ['a third one this computer is paired with', 'nod_third', { node: 'nod_third', projectId: 'nod_third:p1' }],
    ['a third one it is not paired with', null, { node: 'nod_private', projectId: 'nod_private:p1' }]
  ])('started from %s, it names that computer as this one does', (_who, place, expected) => {
    const context = { node: 'nod_owner', self: 'nod_me', placeOf: () => place }
    const from = { node: 'nod_private', computer: 'cmp_starter' }
    const read = qualifyRoutedResult('threads.get', { thread: { id: 't1', startedFrom: { ...from, projectId: 'p1' }, sentFrom: from } }, context) as Loose
    expect(read.thread.startedFrom).toMatchObject(expected)
    expect(read.thread.sentFrom.node).toBe(expected.node)
    const origin = { kind: 'agent', from: { ...from, thread: 't2', title: 'Sender', webhookRooted: false } }
    const { messages } = qualifyRoutedResult('thread.snapshot', { threadId: 't1', messages: [{ id: 'm1', role: 'user', origin }] }, context) as Loose
    expect(messages[0].origin.from).toMatchObject({ node: expected.node, thread: 't2' })
  })
})
