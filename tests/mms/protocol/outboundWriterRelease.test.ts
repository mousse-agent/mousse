import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { OUTBOUND_SLICE_BYTES, OutboundWriter } from '../../../src/mms/protocol/outboundWriter'

/** A peer that always keeps up: every write is accepted at once and recorded as text, keeping no buffer alive. */
function keepingUpSocket(): Socket & { written: string[] } {
  const socket = new EventEmitter() as EventEmitter & { destroyed: boolean; writableLength: number; writableNeedDrain: boolean; written: string[]; write: (frame: Buffer) => boolean }
  Object.assign(socket, { destroyed: false, writableLength: 0, writableNeedDrain: false, written: [] })
  socket.write = (frame: Buffer) => {
    socket.written.push(frame.length > 64 ? `big:${frame.length}` : frame.toString())
    return true
  }
  return socket as unknown as Socket & { written: string[] }
}

const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

describe('outbound writer', () => {
  it('lets go of a written reply once the queue drains', async () => {
    setFlagsFromString('--expose_gc')
    const gc = runInNewContext('gc') as () => void
    const writer = new OutboundWriter(keepingUpSocket(), () => {})
    // Fewer than the old compaction threshold of 256 entries: the slot itself must be cleared.
    const sent = (): WeakRef<Buffer> => {
      const reply = Buffer.alloc(1024, 1)
      void writer.enqueue(reply.length, () => [reply])
      return new WeakRef(reply)
    }
    const ref = sent()
    await writer.enqueue(1, () => [Buffer.from('after')])
    await turn()
    gc()
    expect(ref.deref()).toBeUndefined()
    writer.close()
  })

  it('gives timers a turn during a burst to a peer that keeps up, and still writes every frame in order', async () => {
    const socket = keepingUpSocket()
    const writer = new OutboundWriter(socket, () => {})
    const frameBytes = 64 * 1024
    const count = Math.ceil((OUTBOUND_SLICE_BYTES * 3) / frameBytes)
    const sent = Array.from({ length: count }, (_, index) => writer.enqueue(frameBytes, () => [Buffer.from(`f${index}`), Buffer.alloc(frameBytes)])!)
    let writtenWhenTimerRan = -1
    setImmediate(() => { writtenWhenTimerRan = socket.written.length })
    await Promise.all(sent)
    expect(writtenWhenTimerRan).toBeGreaterThan(0)
    expect(writtenWhenTimerRan).toBeLessThan(count * 2)
    expect(socket.written.filter(frame => !frame.startsWith('big:'))).toEqual(Array.from({ length: count }, (_, index) => `f${index}`))
    writer.close()
  })
})
