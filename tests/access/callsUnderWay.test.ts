/**
 * Lowering a mode ends what the device has going at once (docs/plans/access-by-device.md, rule 7), here the calls being
 * answered and the long answers held to be fetched in pages, over both networks. The handlers are real methods
 * whose work the test holds, so what is seen is what every handler is told.
 */
import { afterAll, expect, it, vi } from 'vitest'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import type { RpcContext } from '../../src/mms/net/contracts'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import { linkedOverOldNet } from '../net/bridge/routed/oldNetFixture'
import { cleanupAll, linked } from '../net/bridge/routed/routerFixture'
import { allow, modesOf } from './modes'

afterAll(cleanupAll)

interface Session {
  rpc(method: string, params: unknown, opts: { id: RpcId; idem?: string; deadlineMs: number; onProgress?: (data: unknown) => void }): Promise<unknown>
}
/** The code and the reason `work` was refused with. */
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'answered', (error: { code?: string; details?: { reason?: string } }) => error.details?.reason ?? error.code)

/** A change, a read that needs Full, a numbered change, and a read a Read-only device can make. */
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

it.each(['engine', 'net'] as const)('no longer Full, over the %s networking: the calls that need it stop, and no other device’s', async (network) => {
  const t = network === 'engine' ? await linked() : await linkedOverOldNet()
  const modes = modesOf(t.owner)
  const session: Session = network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)
  allow(modes, t.callerNode, 'full')
  const callers: Array<[NodeId, Session]> = [[t.callerNode, session]]
  if ('fabric' in t) {
    // Another computer with Full beside it.
    const other = await t.computer('other')
    const { ownerOnCaller, callerOnOwner } = await t.fabric.pair(t.ownerComputer, other)
    await t.fabric.connect(other, ownerOnCaller)
    allow(modes, callerOnOwner, 'full')
    callers.push([callerOnOwner, other.mms.netEngine.client(ownerOnCaller)])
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
  allow(modes, t.callerNode, 'full')
  expect(stopped()).toEqual([])
  await going.get(`${t.callerNode} ${FETCH}`)!.context.progress('before')

  allow(modes, t.callerNode, 'read')
  expect(stopped()).toEqual([FETCH, STATUS, KEYS].map((name) => `${t.callerNode} ${name}`).sort())
  // One that doesn't notice says nothing more, and its answer is none.
  await going.get(`${t.callerNode} ${FETCH}`)!.context.progress('after')
  for (const { finish } of going.values()) finish()
  for (const [key, answer] of answers) {
    const [node, name] = key.split(' ')
    expect(await answer, key).toBe(node !== t.callerNode || name === LIST ? 'answered' : name === FETCH ? 'outcome_uncertain' : 'read_only')
  }
  expect(heard).toEqual(['before'])
  // The connection is the same one, and it still reads on it.
  vi.restoreAllMocks()
  expect(await refusal(session.rpc(LIST, {}, { id: newId('rpc'), deadlineMs: 15_000 }))).toBe('answered')
}, 120_000)

it('a call that names a device stops when that one is lowered, though the caller has Full still', async () => {
  const t = await linked()
  const other = await t.computer('another')
  const { callerOnOwner: named } = await t.fabric.pair(t.ownerComputer, other)
  const modes = modesOf(t.owner)
  for (const node of [t.callerNode, named]) allow(modes, node, 'full')
  const startedFrom = [t.owner.netEngine.endpointOf(named)]
  const going = hold(t.owner)
  const answers = Object.entries(CALLS).map(([name, params]) =>
    [name, refusal(t.caller.netEngine.client(t.node).rpc(name, { ...(params as object), startedFrom }, { id: newId('rpc'), ...(name === FETCH ? { idem: newId('rpc') } : {}), deadlineMs: 60_000 }))] as const)
  await vi.waitFor(() => expect(going.size).toBe(answers.length), { timeout: 15_000 })
  // What answers a call is told of both devices, and nothing of the names.
  for (const { context } of going.values()) expect(context.caller).toMatchObject({ node: t.callerNode, startedFrom: [named] })
  allow(modes, named, 'read')
  expect([...going].filter(([, { context }]) => context.signal.aborted).map(([key]) => key.split(' ')[1]).sort()).toEqual([FETCH, STATUS, KEYS].sort())
  for (const { finish } of going.values()) finish()
  for (const [name, answer] of answers) expect(await answer, name).toBe(name === LIST ? 'answered' : name === FETCH ? 'outcome_uncertain' : 'started_from')
  vi.restoreAllMocks()
}, 120_000)

it.each(['engine', 'net'] as const)('a long answer over the %s networking is let go of when its reader’s mode or projects change', async (network) => {
  const t = network === 'engine' ? await linked() : await linkedOverOldNet()
  const modes = modesOf(t.owner)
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
  allow(modes, t.callerNode, 'full')
  let pages = await held()
  allow(modes, t.callerNode, 'read')
  expect(await pages()).toEqual(gone)
  pages = await held()
  allow(modes, t.callerNode, 'read', ['another-project'])
  expect(await pages()).toEqual(gone)
}, 120_000)

it('takes names of devices only on the calls work makes, only as a list of names, and leaves this computer itself out', async () => {
  const t = await linked()
  allow(modesOf(t.owner), t.callerNode, 'full')
  const going = hold(t.owner)
  const session: Session = t.caller.netEngine.client(t.node)
  const ask = (name: string, startedFrom: unknown) => refusal(session.rpc(name, { startedFrom }, { id: newId('rpc'), deadlineMs: 15_000 }))
  expect(await ask('net.info', [])).toBe('bad_request')
  for (const names of ['nod', [7], Array(65).fill('x'), ['x'.repeat(257)]]) expect(await ask(LIST, names)).toBe('bad_request')
  // One this computer can't tell is Off, as any device without a mode.
  expect(await ask(LIST, ['somebody'])).toBe('started_from')
  expect(going.size).toBe(0)
  const own = ask(LIST, [t.ownerComputer.endpoint])
  await vi.waitFor(() => expect(going.size).toBe(1))
  const [call] = going.values()
  expect(call!.context.caller).toMatchObject({ node: t.callerNode, startedFrom: [] })
  call!.finish()
  expect(await own).toBe('answered')
  vi.restoreAllMocks()
}, 120_000)
