/**
 * Corners of the router found in review: leases that end with a window's binding, ids in odd places, and the events a
 * CLI is not given.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MmsProtocolServer } from '../../../../src/mms/protocol/server'
import {
  outgoingMessageText,
  qualifyRoutedResult,
  unqualifyRoutedParams
} from '../../../../src/shared/bridge/routedIds'
import { newId } from '../../../../src/shared/net'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

type Loose = Record<string, any>
describe('leases and ids', () => {
  let t: Awaited<ReturnType<typeof linked>>
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('keeps a claimed item out of the queue it is also in', async () => {
    const thread = t.thread('Claimed')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    await t.dispatch('thread.snapshot', { threadId: id })
    t.owner.orchestrator.emit('queue-updated', { threadId: thread.id, items: [{ id: 'i1', content: 'a', state: 'pending' }] })
    const real = t.client().call.bind(t.client())
    const spy = vi.spyOn(t.client(), 'call').mockImplementation(async (node, method, params, options) => {
      const answer = await real(node, method, params, options)
      return (params as Loose).transcript === false
        ? { ...(answer as Loose), claimed: [{ id: 'i1', content: 'a', state: 'claimed' }, { id: 'i2', content: 'b', state: 'claimed' }] }
        : answer
    })
    try {
      // The queue reaches this computer on the owner's stream, a hop between two computers that takes
      // most of a second when the machine is busy.
      await vi.waitFor(async () => {
        const snap = await t.dispatch('thread.snapshot', { threadId: id })
        expect(snap.queue.map((row: Loose) => row.id)).toEqual(['i1'])
        expect(snap.claimed.map((row: Loose) => row.id)).toEqual(['i2'])
      }, { timeout: 10_000 })
    } finally {
      // Restored even when it fails, so a retry wraps the real method and not this spy.
      spy.mockRestore()
    }
  }, 60_000)

  it('ends a window’s leases when its binding ends', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const binding = new AbortController()
    const window = { ...t.connection('switching'), lifetime: binding.signal }
    await t.dispatch('threads.focus', { threadId: id }, window)
    const here = () => t.router.attached.state().find((row) => row.threadId === thread.id)
    expect(here()?.focused).toBe(true)
    // The window switches to another profile: its signal aborts.
    binding.abort()
    expect(here()?.focused).toBe(false)
    // A window whose binding has already ended gets no lease at all.
    await expect(t.dispatch('threads.focus', { threadId: id }, window)).resolves.toMatchObject({ focused: false })
  }, 60_000)

  it('routes the command line’s call on a thread of another computer as the person’s, and refuses a call that came from another computer', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    await t.dispatch('threads.rename', { threadId: id, name: 'Renamed from the shell' }, t.connection('c', 'cli'))
    expect(t.owner.threads.getThread(thread.id)?.name).toBe('Renamed from the shell')
    expect(
      await t.refused(t.dispatch('threads.rename', { threadId: id, name: 'From a third' }, t.connection('b', 'bridge')))
    ).toMatchObject({ code: 'forbidden' })
    expect(t.owner.threads.getThread(thread.id)?.name).toBe('Renamed from the shell')
  }, 60_000)

  it('finds a qualified id anywhere an id belongs, and keeps a local-only method with one from local storage', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    expect(
      unqualifyRoutedParams({ orderedIds: [id, 'plain'], nested: { sourceThreadId: id }, content: id })
    ).toMatchObject({
      params: { orderedIds: [thread.id, 'plain'], nested: { sourceThreadId: thread.id }, content: id },
      nodes: [t.node]
    })
    // The order of threads in the sidebar is local, but a qualified id in it must not reach local storage.
    expect(
      await t.refused(t.dispatch('threads.reorder', { orderedIds: [id] }, t.connection('c', 'cli')))
    ).toMatchObject({ code: 'not_available_remotely' })
    // A window's drag holds rows of both computers: this computer's are reordered here and the others are placed
    // among them, so it is not refused as mixed; an id that is no thread of this computer is refused as before.
    await expect(t.dispatch('threads.reorder', { threadIds: [id, 'plain'] })).rejects.toThrow(
      /every thread in its group/
    )
  }, 60_000)

  it('names the references in a sent message the way the owner does, and back', () => {
    const owner = newId('node'),
      self = newId('node')
    const block = (threadId: string) =>
      `[Mousse references data="${encodeURIComponent(JSON.stringify([{ id: 'r', kind: 'thread', title: 'T', threadId }]))}"]\n- thread: "T"\n  Thread ID: ${threadId}\n[/Mousse references]`
    const sent = outgoingMessageText(block('local-1') + block(`${owner}:theirs`), { node: owner, self })
    // This computer's thread is named with this computer; the owner's own is plain to the owner.
    expect(sent).toContain(`Thread ID: ${self}:local-1`)
    expect(sent).toContain('Thread ID: theirs')
    // And it comes back as it was: this computer's own thread is plain again.
    const back = qualifyRoutedResult('thread.messages', { messages: [{ id: 'm', content: sent }] }, { node: owner, self }) as Loose
    expect(back.messages[0].content).toContain('Thread ID: local-1')
    expect(back.messages[0].content).toContain(`Thread ID: ${owner}:theirs`)
  })

  it('gives a CLI the events of a thread on another computer only while it holds that thread in view', () => {
    const proto = MmsProtocolServer.prototype as unknown as Loose
    const accepts = proto.clientAcceptsEvent as (this: Loose, session: Loose, event: Loose) => boolean
    const remote = { type: 'thread.message', threadId: t.qualified('abc'), profileId: 'p' }
    // The session `cli-1` holds the thread in view (`threads.focus`); no other session holds anything.
    const inViewOf = (connectionId: string, threadId: string) => connectionId === 'cli-1' && threadId === remote.threadId
    const server = { opts: { mms: { profileId: 'p' } }, servicesByProfile: new Map([['p', { threadRouter: { inViewOf } }]]), inViewFor: proto.inViewFor }
    const session = (id: string, clientType: string) => ({ id, clientType, binding: { profileId: 'p' } })
    expect(accepts.call(server, session('w', 'gui'), remote)).toBe(true)
    expect(accepts.call(server, session('cli-1', 'cli'), remote)).toBe(true)
    expect(accepts.call(server, session('cli-2', 'cli'), remote)).toBe(false)
    expect(accepts.call(server, session('cli-1', 'cli'), { ...remote, threadId: t.qualified('other') })).toBe(false)
    // A bot event of the thread stays a window's; other clients get none.
    expect(accepts.call(server, session('cli-1', 'cli'), { ...remote, type: 'bots.message' })).toBe(false)
    expect(accepts.call(server, session('cli-1', 'test'), remote)).toBe(false)
    expect(accepts.call(server, session('cli-2', 'cli'), { ...remote, threadId: 'abc' })).toBe(true)
  })

  it("gives out a turn's changed rows of a thread on another computer without reading that thread here", () => {
    const proto = MmsProtocolServer.prototype as unknown as Loose
    const event = { type: 'thread.messages', threadId: t.qualified('abc'), profileId: 'p', sequence: 7, data: { messages: [{ id: 'm' }], partial: true } }
    // This computer has no such thread: reading it throws, which ended the stream the event came on.
    const getMessages = vi.fn(() => { throw new Error('Invalid lifecycle identity') })
    const session = (id: string, clientType: string, subscribeState: string) =>
      ({ id, clientType, subscribeState, authenticated: true, binding: { profileId: 'p' }, capabilities: new Set<string>(), eventBuffer: [] })
    // A window's browser connection (no events asked for), then a command line with the thread in view.
    const sessions = [session('browser', 'gui', 'none'), session('cli-1', 'cli', 'active')]
    const sent: unknown[] = []
    const server = Object.assign(Object.create(MmsProtocolServer.prototype) as Loose, {
      opts: { mms: { profileId: 'p' } },
      clients: new Map(sessions.map((each) => [each.id, each])),
      wholePageForms: new WeakMap(),
      servicesByProfile: new Map([['p', { orchestrator: { getMessages }, threadRouter: { inViewOf: () => true } }]]),
      deliverEventToClient: (client: Loose, given: Loose) => sent.push([client.id, given.data])
    })
    expect(() => proto.broadcastEvent.call(server, event)).not.toThrow()
    expect(sent).toEqual([['cli-1', event.data]])
    expect(getMessages).not.toHaveBeenCalled()
  })
})
