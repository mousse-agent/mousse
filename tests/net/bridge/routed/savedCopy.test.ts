/**
 * Opening a thread of another computer that was read here before answers at once from the copy of its stream kept on
 * disk, while the live stream is attached; the live thread then replaces the copy in the windows. A thread the merged
 * lists do not show as shared, or show archived or with an expiry, is never shown from the copy, and its copy is
 * dropped.
 *
 * Inputs: a listed thread with a copy and a stream that has not answered yet; the same with an expiry; a copy whose
 * thread is private; a thread the lists do not show.
 */
import { describe, expect, it, vi } from 'vitest'
import { AttachedThreads, FRESHNESS_EVENT } from '../../../../src/mms/bridge/routed/attachedThreads'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'

type Loose = Record<string, any>
const NODE = newId('node') as NodeId
const snapshot = (messages: Loose[], thread: Loose = {}) => ({
  thread: { id: 't1', name: 'T', updatedAt: '2026-12-01T10:00:00.000Z', ...thread },
  messages,
  queue: [],
  pendingQuestions: [],
  activeTurn: { active: false, running: false }
})
const message = (id: string) => ({ id, role: 'user', content: id, timestamp: '2026-12-01T10:00:00.000Z' })

function fake(options: { row?: Loose; copy?: Loose; reachable?: boolean }) {
  const events: Loose[] = []
  const attaches: Loose[] = []
  const hub = {
    // The live stream: attached, but its snapshot only comes when the test delivers it.
    attach: vi.fn(async (_ref: Loose, update: Loose, error: Loose, _options: Loose, _delta: Loose, catchUp: Loose) => {
      const at = { update, error, catchUp }
      attaches.push(at)
      return { descriptor: { id: 'stream-1' }, close: () => undefined }
    }),
    replay: vi.fn(async (_ref: Loose, _options: Loose, update: (value: Loose) => void) => {
      if (!options.copy) return false
      update({ kind: 'snapshot', value: options.copy })
      return true
    }),
    dropCopy: vi.fn(async () => {
      options.copy = undefined
      return true
    })
  }
  const client = { closeStream: vi.fn(async () => undefined), openStream: vi.fn(), call: vi.fn(async () => ({})) }
  const attached = new AttachedThreads({
    services: { events: { emit: (event: Loose) => events.push(event.data) }, protocolSequence: () => events.length } as never,
    hub: hub as never,
    client: client as never,
    self: () => 'nod_self',
    computer: (node) => ({ node, name: 'Studio' }),
    onGit: () => undefined,
    listed: () => options.row,
    reachable: () => options.reachable !== false
  })
  const qualified = `${NODE}:t1`
  return { attached, hub, client, events, attaches, qualified }
}

describe('a thread of another computer read here before', () => {
  it('answers at once from its saved copy, then the live thread replaces it and the copy is current', async () => {
    const t = fake({ row: { id: 't1' }, copy: snapshot([message('old')]) })
    const read = (await t.attached.snapshot(NODE, 't1', t.qualified)) as Loose
    expect(read.savedCopy).toBe(true)
    expect(read.offline).toBeUndefined()
    expect(read.messages.map((row: Loose) => row.id)).toEqual(['old'])
    // No routed read waited for the computer.
    expect(t.client.call).not.toHaveBeenCalled()
    const told = t.events.filter((event) => event.type === FRESHNESS_EVENT).at(-1)!.data
    expect(told).toMatchObject({ cached: true })
    await vi.waitFor(() => expect(t.attaches).toHaveLength(1))
    t.attached.focus('window', NODE, 't1')
    const live = t.attaches[0]!
    live.catchUp(false)
    live.update({ kind: 'snapshot', value: snapshot([message('old'), message('new')]) }, { stream: 'stream-1', epoch: 1, seq: 2 })
    live.catchUp(true)
    const replaced = t.events.filter((event) => event.type === 'thread.messages').at(-1)!.data
    expect(replaced.replace).toBe(true)
    expect(replaced.messages.map((row: Loose) => row.id)).toEqual(['old', 'new'])
    expect(t.events.filter((event) => event.type === FRESHNESS_EVENT).at(-1)!.data).toMatchObject({ cached: false })
  })

  it('never shows the copy of a thread with an expiry, and drops it', async () => {
    const t = fake({ row: { id: 't1', expiresAt: '2026-12-20T00:00:00.000Z' }, copy: snapshot([message('old')]) })
    const reading = t.attached.snapshot(NODE, 't1', t.qualified) as Promise<Loose>
    await vi.waitFor(() => expect(t.attaches).toHaveLength(1))
    expect(t.hub.dropCopy).toHaveBeenCalled()
    const live = t.attaches[0]!
    live.update({ kind: 'snapshot', value: snapshot([message('live')]) }, { stream: 'stream-1', epoch: 1, seq: 1 })
    const read = await reading
    expect(read.savedCopy).toBeUndefined()
    expect(read.messages.map((row: Loose) => row.id)).toEqual(['live'])
  })

  it('never shows the copy of a private thread, nor of one the lists do not show', async () => {
    for (const options of [
      { row: { id: 't1' }, copy: snapshot([message('old')], { localOnly: true }) },
      { row: undefined, copy: snapshot([message('old')]) }
    ]) {
      const t = fake(options)
      const reading = t.attached.snapshot(NODE, 't1', t.qualified) as Promise<Loose>
      await vi.waitFor(() => expect(t.attaches).toHaveLength(1))
      t.attaches[0]!.update({ kind: 'snapshot', value: snapshot([message('live')]) }, { stream: 'stream-1', epoch: 1, seq: 1 })
      const read = await reading
      expect(read.savedCopy).toBeUndefined()
      expect(read.messages.map((row: Loose) => row.id)).toEqual(['live'])
    }
  })
})

describe('a window that holds the thread before it reads it', () => {
  it('is not kept waiting by the stream: its hold and its read both answer from the saved copy', async () => {
    const t = fake({ row: { id: 't1' }, copy: snapshot([message('old')]) })
    // The stream's open never returns while the test runs.
    t.hub.attach.mockImplementation(() => new Promise(() => undefined))
    await t.attached.focus('window', NODE, 't1')
    const read = (await t.attached.snapshot(NODE, 't1', t.qualified, 'window')) as Loose
    expect(read.savedCopy).toBe(true)
    expect(read.messages.map((row: Loose) => row.id)).toEqual(['old'])
    expect(t.hub.attach).toHaveBeenCalledTimes(1)
  })
})

describe('a thread of a computer that cannot be reached', () => {
  it('is answered from its copy marked offline, not as a saved copy shown while the stream attaches', async () => {
    const t = fake({ row: { id: 't1' }, copy: snapshot([message('old')]), reachable: false })
    t.hub.attach.mockImplementation(async () => {
      throw new NetError('peer_offline')
    })
    const read = (await t.attached.snapshot(NODE, 't1', t.qualified)) as Loose
    expect(read.savedCopy).toBeUndefined()
    expect(read.offline).toMatchObject({ node: NODE })
    expect(read.messages.map((row: Loose) => row.id)).toEqual(['old'])
  })
})

describe('a thread that may not be shown from a copy, on a computer that cannot be reached', () => {
  it('drops its copy and is not shown from it', async () => {
    const t = fake({ row: { id: 't1', expiresAt: '2026-12-20T00:00:00.000Z' }, copy: snapshot([message('old')]), reachable: false })
    t.hub.attach.mockImplementation(async () => {
      throw new NetError('peer_offline')
    })
    await expect(t.attached.snapshot(NODE, 't1', t.qualified)).rejects.toMatchObject({ code: 'computer_offline' })
    expect(t.hub.dropCopy).toHaveBeenCalled()
  })
})
