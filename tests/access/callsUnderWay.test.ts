/**
 * Taking a level away ends what that person has going at once (docs/plans/access-by-person.md, rule 8), here the calls
 * being answered and the long answers held to be fetched in pages, over both networks. The handlers are real methods
 * whose work the test holds, so what is seen is what every handler is told.
 */
import { afterAll, expect, it, vi } from 'vitest'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import type { RpcContext } from '../../src/mms/net/contracts'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import { linkedOverOldNet } from '../net/bridge/routed/oldNetFixture'
import { cleanupAll, linked } from '../net/bridge/routed/routerFixture'
import { letGoOf, letThem, mine, peopleOf } from './people'

afterAll(cleanupAll)

interface Session {
  rpc(method: string, params: unknown, opts: { id: RpcId; idem?: string; deadlineMs: number; onProgress?: (data: unknown) => void }): Promise<unknown>
}
/** The code and the reason `work` was refused with. */
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'answered', (error: { code?: string; details?: { reason?: string } }) => error.details?.reason ?? error.code)

/** A change, a read that needs Full, a numbered change, and a read anybody who may read can make. */
const FETCH = routedNetMethod('git.fetch'), STATUS = routedNetMethod('git.status'), KEYS = routedNetMethod('pty.write'), LIST = routedNetMethod('threads.list')
const CALLS: Record<string, unknown> = {
  [FETCH]: { threadId: 'thread' },
  [STATUS]: { threadId: 'thread' },
  [KEYS]: { threadId: 'thread', ptyId: 'pty', seq: 1, data: 'x' },
  [LIST]: {}
}

/** Holds the work of `CALLS` on `owner`: each call by `<device> <method>`, until `finish`. */
function hold(owner: MousseMainService) {
  const going = new Map<string, { context: RpcContext; finish: () => void }>()
  for (const name of Object.keys(CALLS))
    vi.spyOn(owner.net.runtime().rpc.methodInfo(name)!, 'handle').mockImplementation((_params, context) =>
      new Promise((resolve) => going.set(`${context.caller.node} ${name}`, { context, finish: () => resolve({ ok: true, result: null }) })))
  return going
}

it.each(['engine', 'net'] as const)('no longer Full, over the %s networking: the calls that need it stop, and nobody else’s', async (network) => {
  const t = network === 'engine' ? await linked() : await linkedOverOldNet()
  const people = peopleOf(t.owner)
  const session: Session = network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)
  letThem(people, t.callerNode, 'full')
  await letGoOf(people, t.callerNode)
  const callers: Array<[NodeId, Session]> = [[t.callerNode, session]]
  if ('fabric' in t) {
    // The owner's own computer beside it.
    const own = await t.computer('own')
    const { ownerOnCaller, callerOnOwner } = await t.fabric.pair(t.ownerComputer, own)
    await t.fabric.connect(own, ownerOnCaller)
    mine(people, callerOnOwner)
    await letGoOf(people, callerOnOwner)
    callers.push([callerOnOwner, own.mms.netEngine.client(ownerOnCaller)])
  }
  const going = hold(t.owner)
  const heard: unknown[] = []
  const answers = new Map(callers.flatMap(([node, from]) => Object.entries(CALLS).map(([name, params]) => [
    `${node} ${name}`,
    refusal(from.rpc(name, params, { id: newId('rpc'), ...(name === FETCH ? { idem: newId('rpc') } : {}), deadlineMs: 60_000, onProgress: (data) => heard.push(data) }))
  ] as const)))
  await vi.waitFor(() => expect([...going.keys()].sort()).toEqual([...answers.keys()].sort()), { timeout: 15_000 })
  const stopped = () => [...going].filter(([, { context }]) => context.signal.aborted).map(([key]) => key).sort()

  // A change that takes nothing away stops nothing.
  people.change(people.personOf(t.callerNode).id, { name: 'Sam' })
  expect(stopped()).toEqual([])
  await going.get(`${t.callerNode} ${FETCH}`)!.context.progress('before')

  letThem(people, t.callerNode, 'read')
  expect(stopped()).toEqual([FETCH, STATUS, KEYS].map((name) => `${t.callerNode} ${name}`).sort())
  // One that doesn't notice says nothing more, and its answer is none.
  await going.get(`${t.callerNode} ${FETCH}`)!.context.progress('after')
  for (const { finish } of going.values()) finish()
  for (const [key, answer] of answers) {
    const [node, name] = key.split(' ')
    expect(await answer, key).toBe(node !== t.callerNode || name === LIST ? 'answered' : name === FETCH ? 'outcome_uncertain' : 'read_only')
  }
  expect(heard).toEqual(['before'])
  // The connection is the same one, and they still read on it.
  vi.restoreAllMocks()
  expect(await refusal(session.rpc(LIST, {}, { id: newId('rpc'), deadlineMs: 15_000 }))).toBe('answered')
}, 120_000)

it('given to somebody else with Full: every call under way stops, and the change’s answer is none', async () => {
  const t = await linked()
  const people = peopleOf(t.owner)
  letThem(people, t.callerNode, 'full')
  await letGoOf(people, t.callerNode)
  const going = hold(t.owner)
  const answers = Object.entries(CALLS).map(([name, params]) =>
    [name, refusal(t.caller.netEngine.client(t.node).rpc(name, params, { id: newId('rpc'), ...(name === FETCH ? { idem: newId('rpc') } : {}), deadlineMs: 60_000 }))] as const)
  await vi.waitFor(() => expect(going.size).toBe(answers.length), { timeout: 15_000 })
  people.place([t.callerNode], { name: 'Sam', level: 'full' })
  expect([...going.values()].map(({ context }) => context.signal.aborted)).toEqual(answers.map(() => true))
  for (const { finish } of going.values()) finish()
  expect(await answers.find(([name]) => name === FETCH)![1]).toBe('outcome_uncertain')
  vi.restoreAllMocks()
}, 120_000)

it.each(['engine', 'net'] as const)('a long answer over the %s networking is let go of when its reader’s level or projects change', async (network) => {
  const t = network === 'engine' ? await linked() : await linkedOverOldNet()
  const people = peopleOf(t.owner)
  const session: Session = network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)
  const ask = (method: string, params: unknown) => session.rpc(method, params, { id: newId('rpc'), deadlineMs: 15_000 }) as Promise<any>
  const thread = t.thread('Plan')
  t.owner.orchestrator.getOrCreateSession(thread.id).messages = [{ id: 'm1', role: 'user', content: 'x'.repeat(200 * 1024), timestamp: new Date().toISOString() }] as never
  /** Each way this network has to read the thread: its answer, how a page of it is asked for, and what one let go of says. */
  const ways: Array<[read: string, page: string, gone: string]> = [
    [routedNetMethod('thread.snapshot'), routedNetMethod('page'), 'page_expired'],
    ...(network === 'net' ? [['thread.snapshot', 'reply.page', 'snapshot_required'] as [string, string, string]] : [])
  ]
  /** Reads the thread as it is now, and says what asks for the first page of each answer. */
  const held = async () => {
    const ids = await Promise.all(ways.map(async ([read]) => (await ask(read, { threadId: thread.id })).paged.id as string))
    const pages = () => Promise.all(ways.map(([, page], at) =>
      ask(page, { id: ids[at], index: 0 }).then((said) => said.error?.code ?? 'answered', (error) => error.code)))
    expect(await pages()).toEqual(ways.map(() => 'answered'))
    return pages
  }
  const gone = ways.map(([, , code]) => code)
  letThem(people, t.callerNode, 'full')
  await letGoOf(people, t.callerNode)
  let pages = await held()
  letThem(people, t.callerNode, 'read')
  expect(await pages()).toEqual(gone)
  pages = await held()
  letThem(people, t.callerNode, 'read', ['another-project'])
  expect(await pages()).toEqual(gone)
}, 120_000)
