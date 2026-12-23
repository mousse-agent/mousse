/** One device reading one view over one stream (`ViewStream`): what is said or changed while a batch is on its way. */
import { describe, expect, it, vi } from 'vitest'
import type { LiveBatch } from '../../../../src/shared/bridge/live'
import { LiveReader } from '../../../../src/shared/bridge/liveReader'
import type { NodeId } from '../../../../src/shared/net'
import { LiveView, type LiveSink, type LiveSource } from '../../../../src/mms/bridge/live/LiveView'
import { ViewStream } from '../../../../src/mms/bridge/live/ViewStream'

const READER = 'device' as NodeId

/** A view of `state`, read over a stream that takes the next message only when `take` is called while `slow`. */
function reading(state: () => unknown = () => 'state', slow = false) {
  let sink!: LiveSink
  const source: LiveSource = {
    watch: (given) => {
      sink = given
      return () => undefined
    },
    full: () => state()
  }
  const view = new LiveView(source)
  const sent: Array<Record<string, unknown>> = []
  let taken: (() => void) | undefined
  let open = true
  const stream = new ViewStream({
    view,
    reader: READER,
    channel: {
      send: (header) => void sent.push(header as Record<string, unknown>),
      drained: () => (slow ? new Promise<void>((resolve) => (taken = resolve)) : Promise.resolve()),
      isOpen: () => open,
      end: () => void (open = false),
      reset: () => void (open = false),
      onEnd: () => undefined
    },
    check: () => undefined,
    gone: () => undefined
  })
  const turns = async (count = 5) => {
    for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    view,
    stream,
    sent,
    sink: () => sink,
    turns,
    take: async () => {
      taken?.()
      await turns()
    }
  }
}

describe('a stream of a live view', () => {
  it('numbers the whole state after what its source says while it is read, so none of that is sent twice', async () => {
    const r = reading(() => {
      // As the lists do: what waited to be told is told first, and is in the state.
      r.sink().change('row', 'row', 'new')
      return ['new']
    })
    r.stream.start()
    await r.turns()
    expect(r.sent).toEqual([{ t: 'batch', run: expect.any(String), seq: 1, full: true }])
  })

  it('sends a change that is said between its last look for one and the end of that look', async () => {
    const r = reading()
    r.stream.start()
    await r.turns()
    const isCurrent = r.view.isCurrent.bind(r.view)
    let said = false
    vi.spyOn(r.view, 'isCurrent').mockImplementation((at) => {
      const current = isCurrent(at)
      if (current && !said) {
        said = true
        queueMicrotask(() => r.sink().change('b', 'row', 'said in between'))
      }
      return current
    })
    r.sink().change('a', 'row', 'first')
    await vi.waitFor(() => expect(said).toBe(true))
    await r.turns()
    expect(r.sent.map((header) => header.seq)).toEqual([0, 1, 2])
  })

  it('does not finish a batch that was built before what the device may read changed', async () => {
    const large = 'x'.repeat(120 * 1024)
    for (const narrowed of [true, false]) {
      const r = reading(() => large, true)
      r.stream.start()
      await r.turns()
      expect(r.sent).toEqual([expect.objectContaining({ t: 'batch', more: true })])
      r.stream.recheck(narrowed)
      for (let part = 0; part < 4; part++) await r.take()
      if (narrowed) expect(r.sent.slice(1)).toEqual([{ t: 'end', error: expect.objectContaining({ code: 'cancelled' }) }])
      else expect(r.sent.at(-1)).toEqual({ t: 'batch', run: expect.any(String), seq: 0, full: true })
    }
  })

  it('keeps the newest notices for a device that takes nothing, and no more than a few hundred', async () => {
    const r = reading(() => 'state', true)
    r.stream.start()
    await r.turns()
    for (let n = 0; n < 1_000; n++) r.sink().notice(`n${n}`, `note.${n}`, n)
    for (let n = 0; n < 1_000; n++) {
      const before = r.sent.length
      await r.take()
      if (r.sent.length === before) break
    }
    const told = r.sent.filter((header) => header.t === 'notice')
    expect(told).toHaveLength(256)
    expect(told.at(-1)).toMatchObject({ type: 'note.999' })
  })
})

it('a device sent changes to something it does not have asks for the whole state, and is not live until it came', async () => {
  vi.useFakeTimers()
  try {
    const asked: unknown[] = []
    let say!: (batch: LiveBatch) => void
    const reader = new LiveReader({
      online: () => true,
      open: async (handlers) => {
        asked.push(handlers.after())
        say = handlers.batch
        return { close: () => undefined }
      },
      apply: () => undefined
    })
    reader.start()
    say({ at: { run: 'a', seq: 5 }, full: 'five' })
    say({ at: { run: 'b', seq: 6 }, changes: [{ type: 'row', data: 'of another run' }] })
    expect(reader.state).toBe('loading')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asked).toEqual([undefined, undefined])
    say({ at: { run: 'b', seq: 6 }, full: 'six' })
    expect(reader.state).toBe('live')
    reader.close()
  } finally {
    vi.useRealTimers()
  }
})
