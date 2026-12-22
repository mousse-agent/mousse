/**
 * The client's path switch (§3.6) at the level of its streams: every live view moves to the renewed
 * connection, including one opened while the others were being prepared there.
 */
import { describe, expect, it } from 'vitest'
import type { NetError, NodeId } from '../../src/shared/net'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { encodeMessage, MessageReader } from '../../src/mms/netEngine/session/frame'
import type {
  EngineConnection,
  EngineLabel,
  EngineStream
} from '../../src/mms/netEngine/session/transport'

/** A connection whose streams the test answers: what this side wrote on each, and a way to reply. */
function connection(id: string) {
  const streams: Array<{
    headers: Array<Record<string, unknown>>
    reply(header: Record<string, unknown>, text?: string): void
    /** Whether this side ended its half (FIN) or reset the stream: either gives its place back. */
    closed: boolean
  }> = []
  const closers: Array<(reason: string) => void> = []
  let open = true
  const conn: EngineConnection = {
    id,
    peer: 'node' as NodeId,
    direction: 'outbound',
    open(label: EngineLabel): EngineStream {
      const reader = new MessageReader()
      const headers: Array<Record<string, unknown>> = []
      let data: (bytes: Uint8Array) => void = () => undefined
      const ends: Array<(reason?: string) => void> = []
      const entry = { headers, reply: (header: Record<string, unknown>, text = '{}') => data(encodeMessage(header as never, header.t === 'batch' ? [Buffer.from(text)] : [])), closed: false }
      streams.push(entry)
      return {
        label,
        write: (bytes) => void headers.push(...reader.push(bytes).map((message) => message.header)),
        end: () => void (entry.closed = true),
        reset: () => void (entry.closed = true),
        onData: (listener) => void (data = listener),
        onEnd: (listener) => void ends.push(listener)
      }
    },
    onStream: () => undefined,
    onClose: (listener) => void closers.push(listener),
    close: (reason) => {
      open = false
      for (const close of closers.splice(0)) close(reason)
    },
    isOpen: () => open
  }
  const viewOf = (threadId: string) =>
    streams.find((s) => s.headers.some((h) => h.t === 'view' && h.threadId === threadId))
  return { conn, streams, viewOf }
}

const thread = (threadId: string) => ({ kind: 'thread' as const, threadId })
const batch = { t: 'batch', run: 'r', seq: 1, full: true }

function reader() {
  const errors: string[] = []
  const batches: string[] = []
  const handlers = (name: string) => ({
    after: () => undefined,
    batch: () => void batches.push(name),
    notice: () => undefined,
    ended: (error: NetError) => void errors.push(`${name} ${error.code}`)
  })
  return { handlers, errors, batches }
}

describe('path switch', () => {
  it('moves a view opened while the others were being prepared on the new path', async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {})
    const { handlers, errors, batches } = reader()
    client.view(thread('a'), handlers('a'))
    const switching = client.switchTo(next.conn, 5_000)
    expect(next.viewOf('a')).toBeDefined()
    // Opened during the handoff: it starts on the old path.
    client.view(thread('b'), handlers('b'))
    next.viewOf('a')!.reply(batch)
    await new Promise((resolve) => setImmediate(resolve))
    next.viewOf('b')?.reply(batch)
    await switching
    expect(client.connection).toBe(next.conn)
    expect(next.viewOf('b')).toBeDefined()
    expect(batches).toEqual(['a', 'b'])
    // The old path closing ends neither view.
    old.conn.close('path_replaced')
    expect(errors).toEqual([])
  })

  it('stays on the old path until the first batch on the new one arrived whole', async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {})
    const { handlers, errors, batches } = reader()
    client.view(thread('a'), handlers('a'))
    const switching = client.switchTo(next.conn, 5_000)
    next.viewOf('a')!.reply({ ...batch, more: true }, '{')
    await new Promise((resolve) => setImmediate(resolve))
    expect(client.connection).toBe(old.conn)
    expect(old.viewOf('a')!.closed).toBe(false)
    old.viewOf('a')!.reply(batch)
    expect(batches).toEqual(['a'])
    next.viewOf('a')!.reply(batch, '}')
    await switching
    expect(client.connection).toBe(next.conn)
    expect(batches).toEqual(['a', 'a'])
    expect(errors).toEqual([])
  })

  it("ends the new path's stream of a view closed while it was being moved", async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {})
    const { handlers, batches } = reader()
    const a = client.view(thread('a'), handlers('a'))
    const switching = client.switchTo(next.conn, 5_000)
    // Its window closes the thread while the owner has not answered on the new path yet.
    a.close()
    next.viewOf('a')!.reply(batch)
    await switching
    expect(client.connection).toBe(next.conn)
    // Nothing is left open on the new path: the place it took there is given back.
    expect(next.viewOf('a')!.closed).toBe(true)
    expect(batches).toEqual([])
  })

  it('ends every stream a failed switch opened on the new path, also one the owner answers after the failure', async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {})
    const { handlers, errors, batches } = reader()
    client.view(thread('a'), handlers('a'))
    client.view(thread('b'), handlers('b'))
    const switching = client.switchTo(next.conn, 5_000).catch((error: unknown) => error)
    // The owner refuses one view on the new path: nothing moves.
    next.viewOf('a')!.reply({ t: 'end', error: { code: 'forbidden' } })
    await expect(switching).resolves.toMatchObject({ code: 'forbidden' })
    expect(client.connection).toBe(old.conn)
    // The other one's answer comes after: its stream there ends too.
    next.viewOf('b')!.reply(batch)
    await new Promise((resolve) => setImmediate(resolve))
    expect(next.streams.map((stream) => stream.closed)).toEqual([true, true])
    // Both go on where they were.
    old.viewOf('a')!.reply(batch)
    expect(batches).toEqual(['a'])
    expect(errors).toEqual([])
  })
})
