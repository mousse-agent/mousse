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
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { AttachedThreads, FRESHNESS_EVENT } from '../../../../src/mms/bridge/routed/attachedThreads'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { cleanupAll } from './routerFixture'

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

  it('goes on when its computer lets this one in again before the old refusal has arrived, and asks once, not for ever', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 517)
    // Off and on again there: "on" is heard first, the old stream's refusal after it.
    await f.attached.nodeOnline(NODE)
    expect(f.hub.attach.mock.calls.length).toBe(1)
    f.attaches[0].error('forbidden')
    expect(f.freshness().at(-1)).toMatchObject({ cached: true, refreshing: true })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.hub.attach.mock.calls.length).toBe(2)
    f.deliver([message('m1', T0), message('m2', T0 + 1_000)], 600)
    expect(f.freshness().at(-1)).toEqual({ threadId: `${NODE}:t1`, cached: false })

    // Off, and it stays off: nothing asks again until the computer says so.
    f.attaches[1].error('forbidden')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(f.hub.attach.mock.calls.length).toBe(2)
    expect(f.freshness().at(-1)).toMatchObject({ cached: true, refreshing: false })
    // The same while a stream is still being opened: refused before "on", heard after it.
    let refuse!: (error: Error) => void
    f.hub.attach.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject }) as never)
    const online = f.attached.nodeOnline(NODE)
    await vi.advanceTimersByTimeAsync(0)
    await f.attached.nodeOnline(NODE)
    refuse(new NetError('forbidden', 'blocked'))
    await online
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.hub.attach.mock.calls.length).toBe(4)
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
})

describe('the subagent list of a thread of another computer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is read again by windows when the stream comes back, since the notes sent while it was away are lost', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    const notes = () => f.events.filter((event) => event.type === 'subagents.updated')
    expect(notes()).toHaveLength(1)
    // The stream is lost and attached again; its new snapshot comes with no subagent note of its own.
    f.attaches[0].error('internal')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.hub.attach.mock.calls.length).toBe(2)
    f.deliver([message('m1', T0)], 9)
    expect(notes()).toHaveLength(2)
    expect(notes().at(-1)).toMatchObject({ threadId: `${NODE}:t1`, data: { parentThreadId: `${NODE}:t1` } })
  })
})

describe('what changed in the folder of a thread of another computer', () => {
  const everything = ['folder', 'files', 'git', 'search']
  const told = (f: ReturnType<typeof fake>) =>
    f.events.filter((event) => event.type === 'files.changed').map((event) => event.data)

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is not read again by the window that opens it, only once its stream was lost, or replaced', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.focus()
    f.deliver([message('m1', T0)], 1)
    // The window has just read it all, and its computer says once itself that it watches the folder.
    expect(told(f)).toEqual([])
    f.attaches[0].error('internal')
    await vi.advanceTimersByTimeAsync(2_000)
    f.deliver([message('m1', T0)], 9)
    expect(told(f)).toEqual([{ threadId: `${NODE}:t1`, changed: everything }])
    // The link was lost for a moment: the same stream catches up again.
    f.deliver([message('m1', T0)], 12)
    expect(told(f)).toHaveLength(2)
  })

  it('is read again when the stream could not be opened at first: where the thread works could not be read either', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    f.answers.push(new NetError('internal'))
    await f.focus().catch(() => undefined)
    await vi.advanceTimersByTimeAsync(2_000)
    f.deliver([message('m1', T0)], 1)
    expect(told(f)).toEqual([{ threadId: `${NODE}:t1`, changed: everything }])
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
