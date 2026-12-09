/**
 * A thread of another computer must not show an old transcript as if it were current. Its stream can be lost (the
 * computer has no place for it, the link drops) or stop being fed while it still looks attached (the owner let it go):
 * the copy stays on screen, windows are told it is a cached copy and since when, and the thread is read again, for as
 * long as it stays in view, until it is current.
 *
 * Inputs: stream lost and its computer busy for longer than the old few-second retry window; stream that looks
 * attached but its owner no longer holds; stream behind where its owner said it was; hub failing before its attach
 * returned; a computer that refuses this one (no retrying).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bridgeProtocolEvent } from '../../../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../../../src/main/mms/PresentationState'
import { AttachedThreads, FRESHNESS_EVENT } from '../../../../src/mms/bridge/routed/attachedThreads'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

type Loose = Record<string, any>
const NODE = newId('node') as NodeId
const T0 = Date.parse('2026-11-30T11:44:19.000Z')
const snapshot = (messages: Loose[]) => ({
  thread: { id: 't1', name: 'T', updatedAt: new Date(T0 - 60_000).toISOString() },
  messages,
  queue: [],
  pendingQuestions: [],
  activeTurn: { active: false, running: false }
})

/** AttachedThreads over a scripted hub: each attach is answered by the next item of `answers` (default: it attaches). */
function fake() {
  const events: Loose[] = []
  const attaches: Loose[] = []
  const answers: Array<'ok' | NetError | 'fail-before-return'> = []
  const calls: Loose[] = []
  let reads: Loose[] = []
  const hub = {
    attach: vi.fn(async (_ref: Loose, update: Loose, error: Loose, _options: Loose, _delta: Loose, catchUp: Loose) => {
      const answer = answers.shift() ?? 'ok'
      if (answer instanceof NetError) throw answer
      const at = { update, error, catchUp, closed: false, descriptor: { id: 'stream-1' } }
      attaches.push(at)
      if (answer === 'fail-before-return') error('internal')
      return { descriptor: at.descriptor, close: () => (at.closed = true) }
    }),
    replay: vi.fn(async () => false)
  }
  const client = {
    closeStream: vi.fn(async () => undefined),
    openStream: vi.fn(),
    call: vi.fn(async (_node: string, method: string, params: Loose) => {
      calls.push({ method, params })
      return reads.shift() ?? {}
    })
  }
  const attached = new AttachedThreads({
    services: { events: { emit: (event: Loose) => events.push(event.data) }, protocolSequence: () => events.length } as never,
    hub: hub as never,
    client: client as never,
    self: () => 'nod_self',
    computer: (node) => ({ node, name: 'Studio' }),
    onGit: () => undefined
  })
  const inside = attached as unknown as Loose
  const freshness = () => events.filter((event) => event.type === FRESHNESS_EVENT).map((event) => event.data)
  /** The last stream attached: delivers the snapshot and records, then says it has caught up. */
  const deliver = (messages: Loose[], seq: number) => {
    const at = attaches.at(-1)!
    at.catchUp(false)
    at.update({ kind: 'snapshot', value: snapshot(messages) }, { stream: 'stream-1', epoch: 5, seq })
    at.catchUp(true)
  }
  return {
    attached,
    inside,
    hub,
    client,
    events,
    attaches,
    answers,
    calls,
    freshness,
    deliver,
    reads: (next: Loose[]) => (reads = next),
    focus: () => attached.focus('window', NODE, 't1')
  }
}

const message = (id: string, at: number) => ({ id, role: 'user', content: id, timestamp: new Date(at).toISOString() })

describe('a thread of another computer whose stream was lost', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps reading it again while it is in view, past the old few seconds, and says it shows a cached copy until then', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0 - 5_000)], 517)
    // A record came live: the copy was current at this moment.
    vi.setSystemTime(T0 + 1_000)
    f.attaches[0].update({ kind: 'event', type: 'thread.message', data: { message: message('m2', T0 + 1_000) } }, { stream: 'stream-1', epoch: 5, seq: 518 })
    const current = T0 + 1_000
    // The stream is lost, and the computer has no place for a new one for twelve minutes (its other streams go idle
    // after ten).
    for (let n = 0; n < 40; n += 1) f.answers.push(new NetError('rate_limited'))
    vi.setSystemTime(T0 + 60_000)
    f.attaches[0].error('rate_limited')
    expect(f.freshness().at(-1)).toEqual({ threadId: `${NODE}:t1`, cached: true, refreshing: true, since: current })
    await vi.advanceTimersByTimeAsync(12 * 60_000)
    const tries = f.hub.attach.mock.calls.length
    // Far more than the three attempts within six seconds that used to be all.
    expect(tries).toBeGreaterThan(10)
    // Never more than once a minute after the first few.
    expect(tries).toBeLessThan(25)
    // The time it was last current stays the same across every failed attempt; it is never "now".
    for (const told of f.freshness().slice(1)) expect(told).toMatchObject({ cached: true, since: current })
    // The computer has room again: the next attempt attaches, the stream catches up, and the copy is current.
    f.answers.length = 0
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.attaches).toHaveLength(2)
    f.deliver([message('m1', T0 - 5_000), message('m2', T0 + 1_000), message('m3', T0 + 700_000)], 530)
    expect(f.freshness().at(-1)).toEqual({ threadId: `${NODE}:t1`, cached: false })
    // Current again: nothing is tried any more.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(f.hub.attach.mock.calls.length).toBe(tries + 1)
  })

  it('stops trying when the thread leaves view, and does not retry a computer that refuses this one', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    f.answers.push(new NetError('rate_limited'), new NetError('rate_limited'), new NetError('rate_limited'))
    f.attaches[0].error('rate_limited')
    f.attached.unfocus('window', NODE, 't1')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // The attempt already scheduled finds it out of view and stops.
    expect(f.hub.attach.mock.calls.length).toBe(1)
    expect(f.freshness().at(-1)).toMatchObject({ cached: true, refreshing: false })

    const g = fake()
    await g.focus()
    g.deliver([message('m1', T0)], 1)
    g.attaches[0].error('forbidden')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(g.hub.attach.mock.calls.length).toBe(1)
    expect(g.freshness().at(-1)).toMatchObject({ cached: true, refreshing: false })
  })

  it('keeps backing off when the stream opens and is refused a place at once, each time', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    // From now on every stream opens, then its subscription is refused for want of a place.
    f.hub.attach.mockImplementation((async (_ref: Loose, _update: Loose, error: Loose) => {
      setTimeout(() => error('rate_limited'), 0)
      return { descriptor: { id: 'stream-1' }, close: () => undefined }
    }) as never)
    f.attaches[0].error('rate_limited')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    // About once a minute after the first few seconds, not once a second.
    expect(f.hub.attach.mock.calls.length).toBeGreaterThan(8)
    expect(f.hub.attach.mock.calls.length).toBeLessThan(20)
    expect(f.freshness().at(-1)).toMatchObject({ cached: true })
  })

  it('keeps no live-looking stream when the hub failed it before its attach returned', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    f.answers.push('fail-before-return')
    await f.focus()
    expect(f.attached.state()[0]).toMatchObject({ focused: true, attached: false })
    expect(f.attaches[0].closed).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.attached.state()[0]).toMatchObject({ attached: true })
  })
})

describe('a thread of another computer whose stream looks attached but is no longer fed', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is attached again when its computer no longer holds the stream, the copy shown as cached meanwhile', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 517)
    // The owner says where the stream is: it holds it, and the view has all of it.
    f.reads([{ streamHead: { stream: 'stream-1', epoch: 5, seq: 517 } }])
    const first = (await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)) as Loose
    expect(first.messages).toHaveLength(1)
    expect(f.hub.attach.mock.calls.length).toBe(1)
    // Current: the window that read it is told so.
    expect(f.freshness()).toEqual([{ threadId: `${NODE}:t1`, cached: false }])
    // Later the owner names no stream for this computer: it let it go, though this one still looks attached.
    vi.setSystemTime(T0 + 3_600_000)
    f.reads([{}])
    const second = (await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)) as Loose
    // The copy is still given, never dropped, and windows are told it is cached from when it was last current.
    expect(second.messages).toHaveLength(1)
    expect(f.freshness().at(-1)).toMatchObject({ cached: true, refreshing: true, since: T0 })
    expect(f.attaches[0].closed).toBe(true)
    expect(f.hub.attach.mock.calls.length).toBe(2)
    await vi.advanceTimersByTimeAsync(0)
    f.deliver([message('m1', T0), message('m2', T0 + 3_000_000)], 600)
    expect(f.freshness().at(-1)).toEqual({ threadId: `${NODE}:t1`, cached: false })
  })

  it('is attached again when it stays behind where its computer said it was', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 517)
    f.reads([{ streamHead: { stream: 'stream-1', epoch: 5, seq: 530 } }])
    await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)
    // Records on their way are given time to arrive.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.hub.attach.mock.calls.length).toBe(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(f.hub.attach.mock.calls.length).toBe(2)
    expect(f.freshness().at(-1)).toMatchObject({ cached: true })
  })

  it('does not take a missing stream position for a lost stream from a computer that never says one', async () => {
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    f.reads([{}, {}])
    await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)
    await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)
    expect(f.hub.attach.mock.calls.length).toBe(1)
  })
})

describe('a window opening a thread whose stream could not be attached', () => {
  it('reads it with the failure of its own hold, once; another window, a new attempt and the computer coming back try again', async () => {
    const f = fake()
    const read = (lease: string) => f.attached.snapshot(NODE, 't1', `${NODE}:t1`, lease)
    const tries = () => f.hub.attach.mock.calls.length
    // Its hold fails; the read that follows takes that failure instead of a second attempt.
    f.answers.push(new NetError('peer_offline'))
    await f.focus()
    await expect(read('window')).rejects.toMatchObject({ code: 'computer_offline' })
    expect(tries()).toBe(1)
    // Used once: the next read tries again.
    f.answers.push(new NetError('peer_offline'))
    await expect(read('window')).rejects.toMatchObject({ code: 'computer_offline' })
    expect(tries()).toBe(2)
    // Another window's read is not given this window's failure, and its attempt ends this one's.
    f.answers.push(new NetError('peer_offline'), new NetError('peer_offline'), new NetError('peer_offline'))
    await f.focus()
    await expect(read('other')).rejects.toMatchObject({ code: 'computer_offline' })
    await expect(read('window')).rejects.toMatchObject({ code: 'computer_offline' })
    expect(tries()).toBe(5)
    // The computer comes back before the read: the stream it attached is read, not the old failure.
    f.answers.push(new NetError('peer_offline'))
    await f.focus()
    await f.attached.nodeOnline(NODE)
    f.deliver([message('m1', T0)], 1)
    f.reads([{}])
    expect(((await read('window')) as Loose).messages).toHaveLength(1)
    expect(tries()).toBe(7)
  })
})

describe('two windows opening the same thread while its computer cannot be reached', () => {
  it('try its stream once between them, and each read takes the failure its own hold waited for', async () => {
    const f = fake()
    const read = (lease: string) => f.attached.snapshot(NODE, 't1', `${NODE}:t1`, lease)
    f.answers.push(new NetError('peer_offline'))
    // The second hold joins the attempt the first started.
    await Promise.all([f.attached.focus('window', NODE, 't1'), f.attached.focus('second', NODE, 't1')])
    expect(f.hub.attach.mock.calls.length).toBe(1)
    await expect(read('second')).rejects.toMatchObject({ code: 'computer_offline' })
    await expect(read('window')).rejects.toMatchObject({ code: 'computer_offline' })
    expect(f.hub.attach.mock.calls.length).toBe(1)
  })
})

describe('the agents and tasks of a thread of another computer', () => {
  it('are never older in a snapshot than ones the stream brought while the owner answered', async () => {
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    // The owner reads its agents and tasks, then the answer is slow to arrive.
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    f.client.call.mockImplementationOnce(async () => {
      const read = { agents: [{ id: 'agent-old' }], tasks: [{ id: 'task-old' }] }
      await answered
      return read
    })
    const reading = f.attached.snapshot(NODE, 't1', `${NODE}:t1`, 'window')
    await vi.waitFor(() => expect(f.client.call).toHaveBeenCalled())
    // Meanwhile the stream brings newer agents (the windows already show them); the tasks did not change.
    f.attaches[0].update({ kind: 'event', type: 'agents.updated', data: { agents: [{ id: 'agent-new' }] } }, { stream: 'stream-1', epoch: 5, seq: 2 })
    answer()
    const snap = (await reading) as Loose
    expect(snap.agents.map((row: Loose) => row.id)).toEqual(['agent-new'])
    expect(snap.tasks.map((row: Loose) => row.id)).toEqual(['task-old'])
    // A later read asks after that update: the owner's answer is the newer one.
    f.reads([{ agents: [{ id: 'agent-later' }], tasks: [] }])
    expect(((await f.attached.snapshot(NODE, 't1', `${NODE}:t1`, 'window')) as Loose).agents.map((row: Loose) => row.id)).toEqual(['agent-later'])
  })
})

describe('a window that missed when its cached copy became current', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is told the copy is current again when it reads the thread, while a copy still out of date stays cached', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    f.answers.push(new NetError('rate_limited'))
    f.attaches[0].error('rate_limited')
    expect(f.freshness().at(-1)).toMatchObject({ cached: true })
    // Read while the stream is still lost: the copy is given, and still said to be cached.
    f.answers.push(new NetError('rate_limited'))
    f.reads([{}])
    const cached = (await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)) as Loose
    expect(cached.messages).toHaveLength(1)
    expect(f.freshness().at(-1)).toMatchObject({ cached: true })
    // The stream comes back and is current; the window misses the event that said so (a gap in its events).
    await vi.advanceTimersByTimeAsync(60_000)
    f.deliver([message('m1', T0), message('m2', T0 + 30_000)], 2)
    expect(f.freshness().at(-1)).toEqual({ threadId: `${NODE}:t1`, cached: false })
    const told = f.freshness().length
    // Its catch-up reads the thread: it is told again, though nothing changed here.
    f.reads([{}])
    await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)
    expect(f.freshness().slice(told)).toEqual([{ threadId: `${NODE}:t1`, cached: false }])
  })

  it('is told the copy is current by a daemon that never told it otherwise (it restarted)', async () => {
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    expect(f.freshness()).toEqual([])
    f.reads([{}])
    await f.attached.snapshot(NODE, 't1', `${NODE}:t1`)
    expect(f.freshness()).toEqual([{ threadId: `${NODE}:t1`, cached: false }])
    // Live records tell windows nothing more.
    f.attaches[0].update({ kind: 'event', type: 'thread.message', data: { message: message('m2', T0 + 1_000) } }, { stream: 'stream-1', epoch: 5, seq: 2 })
    expect(f.freshness()).toHaveLength(1)
  })
})

describe('a thread of another computer, end to end', () => {
  let t: Awaited<ReturnType<typeof linked>>
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('reads the newest transcript again by itself once its computer has room, however long it had none', async () => {
    const thread = t.thread('Stale')
    const id = t.qualified(thread.id)
    const session = t.owner.orchestrator.getOrCreateSession(thread.id)
    const say = (messageId: string) => {
      const row = { id: messageId, role: 'user', content: messageId, timestamp: new Date().toISOString() }
      session.messages.push(row as never)
      t.owner.orchestrator.emit('thread-message', { threadId: thread.id, message: row })
    }
    say('one')
    await t.dispatch('threads.focus', { threadId: id })
    const opened = await t.dispatch('thread.snapshot', { threadId: id })
    expect(opened.messages.map((row: Loose) => row.id)).toEqual(['one'])
    const from = t.events.length
    const told = () => t.events.slice(from).filter((event) => event.type === FRESHNESS_EVENT).map((event) => event.data as Loose)
    const shown = () =>
      t.events
        .slice(from)
        .filter((event) => event.threadId === id && event.type === 'thread.messages')
        .flatMap((event) => ((event.data as Loose).messages as Loose[]).map((row) => row.id))
    // The owner lets the stream go, and before this computer can open it again the owner's 32 thread streams are all
    // taken by other computers that read them: nothing can be closed to make room, so every attempt is refused as busy.
    const owner = t.ownerThreads()
    owner.closePrivate({ reader: t.callerNode, kind: 'thread', subject: thread.id })
    const fillers = Array.from({ length: 32 }, (_, n) => t.thread(`Filler ${n}`).id)
    const others = [newId('node'), newId('node')] as NodeId[]
    const read = new Set(fillers.map((subject, n) => owner.openPrivate({ reader: others[n % 2], kind: 'thread', subject }).id))
    const options = (owner as unknown as { options: { isRead?: (stream: never, holder?: string) => boolean } }).options
    const isRead = options.isRead
    options.isRead = (stream, holder) => read.has(stream) || !!isRead?.(stream, holder)
    say('two')
    // Longer than the few seconds of attempts there used to be.
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    expect(t.router.attached.state().find((row) => row.threadId === thread.id)).toMatchObject({ attached: false })
    expect(told().at(-1)).toMatchObject({ threadId: id, cached: true, refreshing: true })
    expect(shown()).not.toContain('two')
    // A place frees up. Nobody opens the thread again: it is read again by itself.
    owner.closePrivate({ reader: others[0], where: (spec) => fillers.includes(spec.subject) })
    options.isRead = isRead
    await vi.waitFor(() => expect(shown()).toContain('two'), { timeout: 30_000, interval: 200 })
    await vi.waitFor(() => expect(told().at(-1)).toEqual({ threadId: id, cached: false }), { timeout: 5_000 })
    // Each freshness reaches the windows on their own channel, whichever thread is selected.
    const sent: Array<[string, unknown]> = []
    for (const data of told()) bridgeProtocolEvent({ type: FRESHNESS_EVENT, data, threadId: id } as never, (channel, payload) => sent.push([channel, payload]), new PresentationState())
    expect(sent.map(([channel]) => channel)).toEqual(told().map(() => 'threads:freshness'))
    expect(sent.at(-1)![1]).toEqual({ threadId: id, cached: false })
    const later = await t.dispatch('thread.snapshot', { threadId: id })
    expect(later.messages.map((row: Loose) => row.id)).toEqual(['one', 'two'])
  }, 90_000)
})
