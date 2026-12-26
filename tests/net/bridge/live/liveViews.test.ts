/**
 * What a device shows of another computer is what that computer would show it now, whatever happened in between
 * (`docs/plans/live-views.md`, rules 1 to 5, 7, 8 and 10): changes in any order, a connection that drops or moves to
 * another path, a restart, access taken and given back, and a device slower than the changes.
 */
import { describe, expect, it, vi } from 'vitest'
import type { LiveBatch, LivePosition } from '../../../../src/shared/bridge/live'
import { LiveReader, type LiveState } from '../../../../src/shared/bridge/liveReader'
import { NetError, type NodeId } from '../../../../src/shared/net'
import { ForReader, type LiveSink, type LiveSource } from '../../../../src/mms/bridge/live/LiveView'
import { LiveViews } from '../../../../src/mms/bridge/live/LiveViews'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import type { EngineConnection } from '../../../../src/mms/netEngine/session/transport'
import { fakeLink, sayHello } from '../../../netEngine/fakeLink'

interface Row {
  id: string
  text: string
  /** Only this device is told who wrote it. */
  by?: NodeId
  private?: boolean
}
type Shown = { rows: Array<{ id: string; text: string; by?: string }>; status: string }

/** The computer being read: rows in the order they were written, some of them private, and one status. */
class Owner implements LiveSource {
  rows: Row[] = []
  status = 'idle'
  sink?: LiveSink
  fullStates = 0

  watch(sink: LiveSink): () => void {
    this.sink = sink
    return () => (this.sink = undefined)
  }
  prepare(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }
  full(reader: NodeId): Shown {
    this.fullStates++
    return structuredClone({
      rows: this.rows.filter((row) => !row.private).map((row) => shownRow(row, reader)),
      status: this.status
    })
  }
  put(row: Row, options: { born?: boolean; text?: boolean } = {}): void {
    if (row.private) return
    const copy = { ...row }
    this.sink?.change(row.id, 'row', new ForReader((reader) => shownRow(copy, reader)), { inPlace: true, ...options })
  }
  remove(id: string): void {
    this.sink?.change(id, 'row.gone', { id }, { gone: true })
  }
  setStatus(status: string): void {
    this.status = status
    this.sink?.change('status', 'status', { status })
  }
}
const shownRow = (row: Row, reader: NodeId) => ({
  id: row.id,
  text: row.text,
  ...(row.by === reader ? { by: row.by } : {})
})

/** The other computer: it keeps what its batches told it, and nothing else. */
class Device {
  shown?: Shown
  states: LiveState[] = []
  batches: LivePosition[] = []
  told: string[] = []
  /** Rows it was told are gone and never had. */
  unknownGone: string[] = []
  private client?: EngineClient
  private online = true
  readonly reader: LiveReader
  constructor(
    readonly node: NodeId,
    private readonly connect: (node: NodeId) => Promise<EngineConnection>
  ) {
    this.reader = new LiveReader({
      online: () => this.online,
      open: async (handlers) => {
        if (this.client?.state() !== 'open')
          this.client = new EngineClient(await this.connect(node), {} as never)
        return this.client.view({ kind: 'lists' }, handlers)
      },
      apply: (batch) => this.apply(batch),
      notice: (change) => void this.told.push(change.type),
      changed: (state) => void this.states.push(state)
    })
  }
  private apply(batch: LiveBatch): void {
    this.batches.push(batch.at)
    if ('full' in batch) {
      this.shown = structuredClone(batch.full as Shown)
      return
    }
    for (const { type, data } of batch.changes) {
      if (type === 'status') this.shown!.status = (data as Shown).status
      else {
        const row = data as Shown['rows'][number]
        const at = this.shown!.rows.findIndex((each) => each.id === row.id)
        if (type === 'row.gone') {
          if (at < 0) this.unknownGone.push(row.id)
          else this.shown!.rows.splice(at, 1)
        } else if (at >= 0) this.shown!.rows[at] = row
        else this.shown!.rows.push(row)
      }
    }
  }
  drop(): void {
    this.client?.connection.close('link_lost')
  }
  async move(): Promise<void> {
    const client = this.client
    if (client?.state() !== 'open') return
    const old = await client.switchTo(await this.connect(this.node), 5_000).catch(() => undefined)
    old?.close('moved')
  }
  setOnline(online: boolean): void {
    this.online = online
    if (!online) this.drop()
    this.reader.statusChanged()
  }
}

/** How long a dropped device may take to come back here. */
const BACK_MS = 60

function setup(devices: number) {
  const owner = new Owner()
  const refused = new Set<NodeId>()
  const left: NodeId[] = []
  const make = () =>
    new LiveViews({
      source: () => ({ source: owner, limits: { maxChanges: 6 } }),
      left: (_subject, reader) => void left.push(reader),
      backMs: BACK_MS
    })
  const world = { views: make() }
  const inbound = new Set<EngineConnection>()
  const connect = async (node: NodeId): Promise<EngineConnection> => {
    const link = fakeLink({ ownerOnCaller: 'owner' as NodeId, callerOnOwner: node, grant: 'grant', endpoint: 'e' })
    inbound.add(link.inbound)
    new EngineHost(link.inbound, {
      gate: () => undefined,
      allowed: () => ({ level: 'full', isMe: true }),
      check: () => undefined,
      caller: () => ({ node, grant: 'grant' }) as never,
      revoked: () => new AbortController().signal,
      name: () => 'owner',
      view: (caller: { node: NodeId }, channel: never, subject: never, after: never, current: () => void) =>
        world.views.open(subject, caller.node, channel, after, () => {
          current()
          if (refused.has(caller.node)) throw new NetError('stream_unknown')
        })
    } as never)
    await sayHello(link.outbound)
    return link.outbound
  }
  const readers = Array.from({ length: devices }, (_, at) => new Device(`device-${at}` as NodeId, connect))
  return {
    owner,
    refused,
    left,
    readers,
    leaves: (node: NodeId) => world.views.leaves({ kind: 'lists' }, node),
    recheck: () => world.views.recheck(true),
    /** The computer noticed that `node` is gone: it writes nothing for it any more. */
    gone: (node: NodeId) => !world.views.readBy(node).length,
    /** Mousse restarts there: every connection ends and what the views held is gone. */
    restart: () => {
      world.views.close()
      for (const connection of inbound) connection.close('restart')
      inbound.clear()
      world.views = make()
    }
  }
}

/** Resolves when every device says it is live and shows the newest state. */
async function settled(world: ReturnType<typeof setup>): Promise<void> {
  const until = Date.now() + 10_000
  const current = () =>
    world.readers.every(
      (device) =>
        device.reader.state === 'live' && JSON.stringify(device.shown) === JSON.stringify(world.owner.full(device.node))
    )
  while (!current() && Date.now() < until) {
    for (const device of world.readers) device.reader.retry()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A small fixed generator, so a failing seed can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff
    return Math.floor((state / 0x80000000) * below)
  }
}

describe('live views', () => {
  it.each(Array.from({ length: 24 }, (_, at) => at + 1))('every device ends up showing the full state (seed %i)', async (seed) => {
    const next = random(seed)
    const world = setup(3)
    const { owner, readers, refused } = world
    for (const device of readers) device.reader.start()
    const steps: string[] = []
    let made = 0
    const row = (): Row | undefined => owner.rows[next(owner.rows.length || 1)]
    const actions: Array<[string, () => void | Promise<void>]> = [
      ['new row', () => {
        const added: Row = { id: `r${++made}`, text: 'new', ...(next(3) ? {} : { by: readers[next(3)]!.node }) }
        owner.rows.push(added)
        owner.put(added, { born: true })
      }],
      ['new private row', () => void owner.rows.push({ id: `r${++made}`, text: 'secret', private: true })],
      ['text', () => {
        const target = row()
        if (!target) return
        target.text += next(10)
        owner.put(target, { text: true })
      }],
      ['update', () => {
        const target = row()
        if (!target) return
        target.text = `set ${next(1000)}`
        owner.put(target)
      }],
      ['made private', () => {
        const target = row()
        if (!target || target.private) return
        target.private = true
        owner.remove(target.id)
      }],
      ['gone', () => {
        const target = row()
        if (!target) return
        owner.rows.splice(owner.rows.indexOf(target), 1)
        if (!target.private) owner.remove(target.id)
      }],
      ['status', () => owner.setStatus(`s${next(1000)}`)],
      ['undo', () => {
        owner.rows.splice(-1 - next(2))
        owner.sink?.restart()
      }],
      ['dropped', () => readers[next(3)]!.drop()],
      ['moved', () => void readers[next(3)]!.move().catch(() => undefined)],
      ['offline', () => readers[next(3)]!.setOnline(false)],
      ['online', () => {
        for (const device of readers) device.setOnline(true)
      }],
      ['restart', () => {
        if (!next(3)) world.restart()
      }],
      ['access', () => {
        const { node } = readers[next(3)]!
        if (!refused.delete(node)) refused.add(node)
        world.recheck()
      }]
    ]
    for (let step = 0; step < 120; step++) {
      // Mostly rows, so several change between two messages and while a device is away.
      const [name, run] = actions[next(2) ? next(4) : next(actions.length)]!
      steps.push(name)
      await run()
      // Sometimes many changes in one go, sometimes time for a few messages to cross.
      for (let turn = next(5); turn > 0; turn--) await new Promise((resolve) => setImmediate(resolve))
      for (const device of readers) if (device.reader.state !== 'live') device.reader.retry()
      for (const device of readers)
        expect(device.shown?.rows.some((each) => each.text === 'secret'), steps.join(', ')).not.toBe(true)
    }
    refused.clear()
    for (const device of readers) device.setOnline(true)
    await settled(world)
    for (const device of readers) {
      expect(device.reader.state, steps.join(', ')).toBe('live')
      expect(device.shown, steps.join(', ')).toEqual(owner.full(device.node))
      // Never older than what it showed: within one history the number only rises.
      for (const [at, batch] of device.batches.entries())
        if (at && device.batches[at - 1]!.run === batch.run)
          expect(batch.seq).toBeGreaterThanOrEqual(device.batches[at - 1]!.seq)
      device.reader.close()
    }
  })

  const turns = async (count: number) => {
    for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve))
  }
  const until = async (done: () => boolean) => {
    while (!done()) await turns(1)
  }

  it.each([
    ['nothing changed', 0, 0],
    ['fewer changes than are kept', 3, 0],
    ['more changes than are kept', 9, 1]
  ])('comes back after being away, %s', async (_name, changes, fullStates) => {
    const world = setup(1)
    const { owner } = world
    const [device] = world.readers
    owner.rows = Array.from({ length: 10 }, (_, at) => ({ id: `r${at}`, text: 'before' }))
    device!.reader.start()
    await until(() => device!.reader.state === 'live')
    const before = owner.fullStates
    device!.setOnline(false)
    await until(() => world.gone(device!.node))
    for (const row of owner.rows.slice(0, changes)) {
      row.text = 'after'
      owner.put(row)
    }
    device!.setOnline(true)
    await until(() => device!.reader.state === 'live')
    expect(owner.fullStates - before).toBe(fullStates)
    expect(device!.shown).toEqual(owner.full(device!.node))
    device!.reader.close()
  })

  it('takes a device to have left what it lets go of, and after a dropped connection only when it does not come back', async () => {
    const world = setup(2)
    const [first, second] = world.readers
    for (const device of [first!, second!]) device.reader.start()
    await until(() => world.readers.every((device) => device.reader.state === 'live'))
    first!.setOnline(false)
    await until(() => world.gone(first!.node))
    first!.setOnline(true)
    await until(() => first!.reader.state === 'live')
    await new Promise((resolve) => setTimeout(resolve, 2 * BACK_MS))
    expect(world.left).toEqual([])
    second!.setOnline(false)
    await until(() => world.gone(second!.node))
    expect(world.left).toEqual([])
    first!.reader.close()
    await vi.waitFor(() => expect(world.left).toEqual([second!.node, first!.node]))
  })

  it('gives a device whose connection drops twice the whole time to come back the second time', async () => {
    const world = setup(1)
    const [device] = world.readers
    device!.reader.start()
    const live = () => until(() => device!.reader.state === 'live')
    const drop = () => { device!.setOnline(false); return until(() => world.gone(device!.node)) }
    await live()
    await drop()
    device!.setOnline(true)
    await live()
    await new Promise((resolve) => setTimeout(resolve, 0.6 * BACK_MS))
    await drop()
    const dropped = performance.now()
    await vi.waitFor(() => expect(world.left).toEqual([device!.node]), { interval: 1 })
    expect(performance.now() - dropped).toBeGreaterThan(0.9 * BACK_MS)
  })

  it('takes a device to have left what it acted on and does not read, unless it soon does', async () => {
    const world = setup(2)
    const [reads, late] = world.readers
    for (const { node } of world.readers) world.leaves(node)
    reads!.reader.start()
    await vi.waitFor(() => expect(world.left).toEqual([late!.node]))
    await new Promise((resolve) => setTimeout(resolve, BACK_MS))
    expect(world.left).toEqual([late!.node])
  })

  it('says nothing of a row that came and went while the device was away', async () => {
    const world = setup(1)
    const { owner } = world
    const [device] = world.readers
    owner.rows.push({ id: 'a', text: 'one' })
    device!.reader.start()
    await until(() => device!.reader.state === 'live')
    device!.setOnline(false)
    await until(() => world.gone(device!.node))
    owner.put({ id: 'c', text: 'came' }, { born: true })
    owner.remove('c')
    device!.setOnline(true)
    await until(() => device!.reader.state === 'live')
    expect(device!.shown!.rows).toEqual([{ id: 'a', text: 'one' }])
    expect(device!.unknownGone).toEqual([])
    device!.reader.close()
  })

  it('keeps messages in the order they were written when an earlier one was updated last', async () => {
    const world = setup(1)
    const { owner } = world
    const [device] = world.readers
    device!.reader.start()
    await until(() => device!.reader.state === 'live')
    owner.rows.push({ id: 'first', text: '1' }, { id: 'second', text: '2' })
    for (const row of [owner.rows[0]!, owner.rows[1]!, owner.rows[0]!]) owner.put(row, { born: true })
    await until(() => device!.shown!.rows.length === 2)
    expect(device!.shown!.rows.map((row) => row.id)).toEqual(['first', 'second'])
    device!.reader.close()
  })

  it('does not go back when the path it moved to starts behind the old one', async () => {
    const shown: unknown[] = []
    let say!: (batch: LiveBatch) => void
    const reader = new LiveReader({
      online: () => true,
      open: async (handlers) => {
        say = handlers.batch
        return { close: () => undefined }
      },
      apply: (batch) => void shown.push('full' in batch ? batch.full : batch.changes.map((change) => change.data))
    })
    reader.start()
    say({ at: { run: 'a', seq: 5 }, full: 'five' })
    say({ at: { run: 'a', seq: 3 }, changes: [{ type: 'row', data: 'three' }] })
    say({ at: { run: 'a', seq: 7 }, changes: [{ type: 'row', data: 'seven' }] })
    expect(shown).toEqual(['five', ['seven']])
    reader.close()
  })

  it('ends a view the device may no longer read, at once or with the next change, and does not ask again', async () => {
    const world = setup(3)
    const [told, changed, noted] = world.readers
    for (const device of world.readers) device.reader.start()
    await until(() => world.readers.every((device) => device.reader.state === 'live'))
    const batches = world.readers.map((device) => device.batches.length)
    world.refused.add(told!.node)
    world.recheck()
    await until(() => told!.reader.state === 'refused')
    expect(changed!.reader.state).toBe('live')
    world.refused.add(changed!.node)
    world.owner.setStatus('not for you')
    await until(() => changed!.reader.state === 'refused')
    batches[2] = noted!.batches.length
    world.refused.add(noted!.node)
    world.owner.sink?.notice('n', 'secret.note', {})
    await until(() => noted!.reader.state === 'refused')
    await turns(20)
    for (const [at, device] of world.readers.entries()) {
      expect(device.batches).toHaveLength(batches[at]!)
      expect(device.told).toEqual([])
      expect(device.reader.error?.code).toBe('stream_unknown')
      device.reader.close()
    }
  })
})
