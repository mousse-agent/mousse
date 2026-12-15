/**
 * A thread of another computer in view is checked against its owner when records may have been missed: after this
 * computer woke and the link still answers (`recheck`), and when it says Working but has brought nothing for a minute.
 * A stream behind its owner's head is attached again, so the reply that came meanwhile shows without a send.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachedThreads, QUIET_WORKING_MS } from '../../../../src/mms/bridge/routed/attachedThreads'
import { newId, type NodeId } from '../../../../src/shared/net'

type Loose = Record<string, any>
const NODE = newId('node') as NodeId
const T0 = Date.parse('2026-12-15T08:00:00.000Z')
const snapshot = (active: boolean) => ({
  thread: { id: 't1', name: 'T', updatedAt: new Date(T0 - 60_000).toISOString() },
  messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: new Date(T0 - 5_000).toISOString() }],
  queue: [],
  pendingQuestions: [],
  activeTurn: { active, running: active }
})

function fake() {
  const attaches: Loose[] = []
  const calls: Loose[] = []
  let reads: Loose[] = []
  const hub = {
    attach: vi.fn(async (_ref: Loose, update: Loose, error: Loose, _options: Loose, _delta: Loose, catchUp: Loose) => {
      const at = { update, error, catchUp, descriptor: { id: 'stream-1' } }
      attaches.push(at)
      return { descriptor: at.descriptor, close: () => undefined }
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
  const events: Loose[] = []
  const attached = new AttachedThreads({
    services: { events: { emit: (event: Loose) => events.push(event.data) }, protocolSequence: () => events.length } as never,
    hub: hub as never,
    client: client as never,
    self: () => 'nod_self',
    computer: (node) => ({ node, name: 'Studio' }),
    onGit: () => undefined
  })
  const deliver = (active: boolean, seq: number) => {
    const at = attaches.at(-1)!
    at.catchUp(false)
    at.update({ kind: 'snapshot', value: snapshot(active) }, { stream: 'stream-1', epoch: 5, seq })
    at.catchUp(true)
  }
  const snapshotsAsked = () => calls.filter((call) => call.method === 'thread.snapshot' && call.params.transcript === false)
  return { attached, hub, attaches, deliver, snapshotsAsked, reads: (next: Loose[]) => (reads = next) }
}

describe('checking a thread in view against its owner', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('attaches the stream again after a wake when the owner is ahead of it', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.attached.focus('window', NODE, 't1')
    f.deliver(false, 517)
    expect(f.hub.attach).toHaveBeenCalledTimes(1)
    // The owner finished a reply while this computer slept: its head is past what the stream brought.
    f.reads([{ streamHead: { stream: 'stream-1', epoch: 5, seq: 540 } }])
    await f.attached.recheck(NODE)
    expect(f.snapshotsAsked()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.hub.attach.mock.calls.length).toBeGreaterThan(1)
    f.attached.close()
  })

  it('leaves a current stream attached after a wake', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.attached.focus('window', NODE, 't1')
    f.deliver(false, 517)
    f.reads([{ streamHead: { stream: 'stream-1', epoch: 5, seq: 517 } }])
    await f.attached.recheck(NODE)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.hub.attach).toHaveBeenCalledTimes(1)
    f.attached.close()
  })

  it('checks a thread that says Working and brought nothing for a minute, and not before', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.attached.focus('window', NODE, 't1')
    f.deliver(true, 517)
    await vi.advanceTimersByTimeAsync(QUIET_WORKING_MS - 16_000)
    expect(f.snapshotsAsked()).toHaveLength(0)
    f.reads([{ streamHead: { stream: 'stream-1', epoch: 5, seq: 517 } }])
    await vi.advanceTimersByTimeAsync(31_000)
    expect(f.snapshotsAsked()).toHaveLength(1)
    // Once a minute at most while it stays quiet.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.snapshotsAsked()).toHaveLength(1)
    f.attached.close()
  })

  it('does not check a quiet thread that is not Working', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = fake()
    await f.attached.focus('window', NODE, 't1')
    f.deliver(false, 517)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(f.snapshotsAsked()).toHaveLength(0)
    f.attached.close()
  })
})
