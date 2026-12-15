/**
 * The app's end of the helper channel (design §2): what it writes under the helper's credit, in what order, and
 * what closes it.
 */
import { acceptHello } from './fakeLink'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  AppChannel,
  creditFrame,
  dataFrame,
  FRAME_CREDIT,
  FRAME_DATA,
  FRAME_JSON,
  FrameReader,
  jsonFrame,
  type AppPipe,
  type HandleSink
} from '../../src/mms/netEngine/helper/appChannel'
import { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { engineLimits, HELPER_READ_AHEAD_BYTES } from '../../src/mms/netEngine/limits'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { encodeMessage } from '../../src/mms/netEngine/session/frame'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { Channel, type EngineConnection, type EngineStream } from '../../src/mms/netEngine/session/transport'
import type { NodeId, StreamId } from '../../src/shared/net'

/** A pipe whose helper side is the test: frames the app wrote, and frames pushed to the app. */
function pipe() {
  const written: Array<{ type: number; body: Buffer }> = []
  const reader = new FrameReader()
  let data: (bytes: Uint8Array) => void = () => undefined
  let closed = false
  const app: AppPipe = {
    write: (bytes) => {
      for (const frame of reader.push(bytes)) written.push({ type: frame.type, body: Buffer.from(frame.body) })
      return true
    },
    onDrain: () => undefined,
    onData: (listener) => void (data = listener),
    onClose: () => undefined,
    close: () => void (closed = true)
  }
  const data_ = (handle: number) =>
    written
      .filter((frame) => frame.type === FRAME_DATA && frame.body.readUInt32BE(0) === handle)
      .map((frame) => ({ bytes: frame.body.byteLength - 5, fin: (frame.body[4]! & 1) === 1 }))
  return { app, written, push: (bytes: Uint8Array) => data(bytes), data: data_, closed: () => closed }
}

const sink = (): HandleSink & { got: number; ended?: string } => {
  const out = {
    got: 0,
    ended: undefined as string | undefined,
    data: (bytes: Uint8Array) => void (out.got += bytes.byteLength),
    reset: (code: string) => void (out.ended = code)
  }
  return out
}

/** A person's answer to an approval: the only call that may take the last `appUserActionReserve` places. */
const ANSWER = 'routed.orchestrator.answerQuestions'

/** Opens as many calls as a connection holds: ordinary calls up to theirs, then answers in the answers' places. */
function fillWithCalls(connection: EngineConnection, count = engineLimits().appStreamsPerConnection): EngineStream[] {
  const { appStreamsPerConnection: cap, appUserActionReserve: answers } = engineLimits()
  return Array.from({ length: count }, (_, i) => connection.open('mousse.rpc', i < cap - answers ? 'projects.list' : ANSWER))
}

/** The handles the app reset, from the frames it wrote. */
const resets = (written: Array<{ type: number; body: Buffer }>) =>
  written
    .filter((frame) => frame.type === FRAME_JSON)
    .map((frame) => JSON.parse(frame.body.toString('utf8')) as { op?: string; handle?: number })
    .filter((message) => message.op === 'stream.reset')
    .map((message) => message.handle)

describe('the app channel', () => {
  it('sends a stream only as far as the helper’s credit, with FIN after every queued byte', () => {
    const p = pipe()
    const channel = new AppChannel(p.app)
    channel.bind(7, 'bulk', sink())
    channel.send(7, new Uint8Array(100 * 1024), true)
    expect(p.data(7)).toEqual([])
    p.push(creditFrame(7, 64 * 1024))
    expect(p.data(7)).toEqual([{ bytes: 64 * 1024, fin: false }])
    p.push(creditFrame(7, 36 * 1024))
    expect(p.data(7)).toEqual([
      { bytes: 64 * 1024, fin: false },
      { bytes: 36 * 1024, fin: true }
    ])
  })

  it('writes control first, then interactive data, then bulk', () => {
    const p = pipe()
    // A pipe that takes one frame and then wants a drain: each drain shows the writer's next choice.
    let drain: () => void = () => undefined
    const order: string[] = []
    const slow: AppPipe = {
      ...p.app,
      onDrain: (listener) => void (drain = listener),
      write: (bytes) => {
        p.app.write(bytes)
        const frame = p.written[p.written.length - 1]!
        order.push(frame.type === FRAME_DATA ? `data ${frame.body.readUInt32BE(0)}` : frame.type === FRAME_JSON ? 'json' : 'credit')
        return false
      }
    }
    const channel = new AppChannel(slow)
    channel.bind(1, 'bulk', sink())
    channel.bind(2, 'interactive', sink())
    p.push(Buffer.concat([creditFrame(1, 1024), creditFrame(2, 1024)]))
    channel.send(1, new Uint8Array(10))
    channel.send(2, new Uint8Array(10))
    void channel.request('stats').catch(() => undefined)
    for (let i = 0; i < 4; i += 1) drain()
    // The first bind's credit went at once; then the second's, the request, interactive data, bulk data.
    expect(order).toEqual(['credit', 'credit', 'json', 'data 2', 'data 1'])
  })

  it('closes on a malformed frame', () => {
    for (const malformed of [
      // A CREDIT of 0 bytes.
      Buffer.concat([Buffer.from([0, 0, 0, 9, FRAME_CREDIT]), Buffer.alloc(8)]),
      // DATA with a flag other than FIN.
      Buffer.concat([Buffer.from([0, 0, 0, 6, FRAME_DATA, 0, 0, 0, 1, 0x02])]),
      // An unknown frame type.
      Buffer.from([0, 0, 0, 1, 0x09])
    ]) {
      const p = pipe()
      const channel = new AppChannel(p.app)
      const one = sink()
      channel.bind(1, 'interactive', one)
      p.push(malformed)
      expect(channel.isOpen()).toBe(false)
      expect(p.closed()).toBe(true)
      expect(one.ended).toBeDefined()
    }
  })

  it('drops a frame for a handle it does not know, and counts it', () => {
    const p = pipe()
    const channel = new AppChannel(p.app)
    p.push(dataFrame(42, new Uint8Array(3), false))
    p.push(jsonFrame({ ev: 'stream.reset', handle: 42, code: 'cancelled' }))
    expect(channel.dropped).toBe(1)
    expect(channel.isOpen()).toBe(true)
  })
})

describe('what the app queues for the helper', () => {
  it('has a stream’s producer wait while its queue is full, and refuses a write past the hard cap', async () => {
    const p = pipe()
    const channel = new AppChannel(p.app)
    channel.bind(7, 'bulk', sink())
    const { appStreamQueueBytes, appStreamQueueMaxBytes } = engineLimits()
    channel.send(7, new Uint8Array(appStreamQueueBytes))
    expect(channel.hasRoom(7)).toBe(false)
    let roomy = false
    void channel.whenRoom(7).then(() => (roomy = true))
    await Promise.resolve()
    expect(roomy).toBe(false)
    // The helper's credit lets the queue out: the producer goes on.
    p.push(creditFrame(7, appStreamQueueBytes))
    await Promise.resolve()
    expect(roomy).toBe(true)
    expect(() => channel.send(7, new Uint8Array(appStreamQueueMaxBytes + 1))).toThrow(
      expect.objectContaining({ code: 'too_large' })
    )
  })

  it('refuses requests past the control queue’s bound while the pipe takes nothing', async () => {
    const p = pipe()
    const channel = new AppChannel({ ...p.app, write: (bytes) => (p.app.write(bytes), false) })
    const big = 'x'.repeat(engineLimits().appFrameMaxBytes - 1024)
    const answers = Array.from({ length: Math.ceil(engineLimits().appControlQueueBytes / big.length) + 1 }, () =>
      channel.request('stats', { pad: big }).then(
        () => 'answered',
        (error: { code?: string }) => error.code
      )
    )
    channel.close()
    expect(await Promise.all(answers)).toContain('rate_limited')
  })

  it('sends a blob to a slow reader a chunk at a time, as the stream takes them', async () => {
    const { blobChunkBytes } = engineLimits()
    const size = 4 * blobChunkBytes
    const written: number[] = []
    let open: () => void = () => undefined
    let data: (bytes: Uint8Array) => void = () => undefined
    const stream: EngineStream = {
      label: 'mousse.blob',
      write: (bytes) => void written.push(bytes.byteLength),
      end: () => undefined,
      reset: () => undefined,
      // Nothing more leaves until the reader takes what it has.
      ready: () => new Promise<void>((resolve) => (open = resolve)),
      onData: (listener) => void (data = listener),
      onEnd: () => undefined
    }
    let accept: (stream: EngineStream) => void = () => undefined
    const connection = {
      id: '1',
      peer: 'node' as NodeId,
      direction: 'inbound',
      onStream: (listener: (stream: EngineStream) => void) => void (accept = listener),
      onClose: () => undefined
    } as unknown as EngineConnection
    new EngineHost(connection, {
      caller: () => ({}) as never,
      name: () => 'Owner',
      canFetchBlob: () => true,
      blobs: { size: () => size, read: (_blob: unknown, _at: number, length: number) => new Uint8Array(length) }
    } as never)
    acceptHello(accept)
    accept(stream)
    data(encodeMessage({ t: 'get', stream: 's', blob: 'b' }))
    await new Promise((resolve) => setImmediate(resolve))
    // The `blob` header and one chunk; the rest waits for room.
    expect(written).toHaveLength(2)
    open()
    await new Promise((resolve) => setImmediate(resolve))
    expect(written).toHaveLength(3)
  })
})

describe('the helper, as the app sees it', () => {
  it('releases the streams of a connection that went down, with their credit', () => {
    const p = pipe()
    const ended: Array<string | undefined> = []
    new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) =>
        connection.onStream((stream) => stream.onEnd((reason) => ended.push(reason))),
      name: () => 'Desk'
    })
    const credit = (handle: number) =>
      p.written
        .filter((frame) => frame.type === FRAME_CREDIT && frame.body.readUInt32BE(0) === handle)
        .reduce((sum, frame) => sum + frame.body.readUInt32BE(4), 0)
    const { appStreamsPerConnection, appStreamCreditBytes } = engineLimits()
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'in', grant: 1 }))
    for (let handle = 1; handle <= appStreamsPerConnection; handle += 1)
      p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle, label: 'mousse.rpc', class: 'interactive' }))
    p.push(jsonFrame({ ev: 'conn.down', conn: 1, reason: 'closed' }))
    expect(ended).toHaveLength(appStreamsPerConnection)
    // The budget those streams held is free again for the next connection's.
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 1 }))
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 2, handle: 100, label: 'mousse.rpc', class: 'interactive' }))
    expect(credit(100)).toBe(appStreamCreditBytes)
  })

  it.each([
    ['the helper\'s default read-ahead', undefined, HELPER_READ_AHEAD_BYTES],
    ['a read-ahead the helper was started with', String(128 * 1024), 128 * 1024],
    ['a read-ahead above the stream share', String(128 * 1024), 128 * 1024, String(64 * 1024)]
  ])('reads a new stream while idle streams of other connections hold the whole budget, at %s', async (_what, set, readAhead, share?: string) => {
    vi.stubEnv('MOUSSE_NET_APP_READ_AHEAD_BYTES', set)
    if (share) vi.stubEnv('MOUSSE_NET_ENGINE_APP_STREAM_CREDIT_BYTES', share)
    onTestFinished(() => void vi.unstubAllEnvs())
    // The limits are read once per process: these modules are loaded again, under this test's environment.
    vi.resetModules()
    const { AppChannel } = await import('../../src/mms/netEngine/helper/appChannel')
    const { EngineHelper } = await import('../../src/mms/netEngine/helper/connections')
    const { engineLimits } = await import('../../src/mms/netEngine/limits')
    const p = pipe()
    new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => connection.onStream((stream) => stream.onEnd(() => undefined)),
      name: () => 'Desk'
    })
    const credit = (handle: number) =>
      p.written
        .filter((frame) => frame.type === FRAME_CREDIT && frame.body.readUInt32BE(0) === handle)
        .reduce((sum, frame) => sum + frame.body.readUInt32BE(4), 0)
    const { appStreamsPerConnection, appCallReserve, appStreamCreditBytes, appCreditBudgetBytes } = engineLimits()
    // Each connected computer's hello and subscriptions stay open and send nothing; together they take every byte.
    // Subscriptions take every place of a connection but the calls' own.
    const idle = Math.ceil(appCreditBudgetBytes / appStreamCreditBytes)
    let handle = 0
    for (let conn = 1; handle < idle; conn += 1) {
      p.push(jsonFrame({ ev: 'conn.up', conn, identity: 'ab', dir: 'in', grant: 1 }))
      for (let n = 0; n < appStreamsPerConnection - appCallReserve && handle < idle; n += 1)
        p.push(jsonFrame({ ev: 'stream.incoming', conn, handle: ++handle, label: 'mousse.sub', class: 'interactive' }))
    }
    let held = 0
    for (let idleHandle = 1; idleHandle <= handle; idleHandle += 1) held += credit(idleHandle)
    expect(held).toBeGreaterThanOrEqual(appCreditBudgetBytes)
    // The next computer's call still gets what the helper needs to read it.
    p.push(jsonFrame({ ev: 'conn.up', conn: 1000, identity: 'ab', dir: 'in', grant: 1 }))
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1000, handle: 5000, label: 'mousse.rpc', class: 'interactive' }))
    expect(credit(5000)).toBeGreaterThanOrEqual(readAhead)
  })

  it('resets a stream the helper names in the same read as its connection going down', async () => {
    const p = pipe()
    const channel = new AppChannel(p.app)
    let opened: EngineStream | undefined
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => {
        // Its reader is listening, as the session's always is.
        opened = connection.open('mousse.rpc')
        opened.onEnd(() => undefined)
      },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'in', grant: 1 }))
    const ask = p.written
      .filter((frame) => frame.type === FRAME_JSON)
      .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string })
      .find((message) => message.op === 'stream.open')
    expect(opened).toBeDefined()
    // The helper's answer naming handle 5 and its conn.down arrive in one read.
    p.push(
      Buffer.concat([
        jsonFrame({ re: ask!.id, handle: 5 }),
        jsonFrame({ ev: 'conn.down', conn: 1, reason: 'closed' })
      ])
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(resets(p.written)).toContain(5)
    // Handle 5 holds nothing here any more: what the helper still sends on it is dropped.
    p.push(dataFrame(5, new Uint8Array(3), false))
    expect(channel.dropped).toBe(1)
  })

  it('resets a stream it could not accept because the control queue was full', async () => {
    const p = pipe()
    const channel = new AppChannel({ ...p.app, write: (bytes) => (p.app.write(bytes), false) })
    const ended: Array<string | undefined> = []
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) =>
        connection.onStream((stream) => stream.onEnd((reason) => ended.push(reason))),
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'in', grant: 1 }))
    // The pipe takes nothing more: requests of halving sizes fill the control queue to within a bare request.
    const fill = (pad: number, times: number) => {
      for (let at = 0; at < times; at += 1) channel.request('stats', { pad: 'x'.repeat(pad) }).catch(() => undefined)
    }
    const big = engineLimits().appFrameMaxBytes - 1024
    fill(big, Math.ceil(engineLimits().appControlQueueBytes / big) + 1)
    for (let pad = big; pad >= 1; pad = Math.floor(pad / 2)) fill(pad, 3)
    fill(0, 3)
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 9, label: 'mousse.rpc', class: 'interactive' }))
    await new Promise((resolve) => setImmediate(resolve))
    expect(ended).toEqual(['rate_limited'])
    // Handle 9 and its credit are gone here: what the helper still sends on it is dropped.
    p.push(dataFrame(9, new Uint8Array(3), false))
    expect(channel.dropped).toBe(1)
    channel.close()
  })


  it('calls back over an inbound connection only when the helper says it carries calls both ways, else dials', async () => {
    for (const both of [true, false]) {
      const p = pipe()
      const helper = new EngineHelper(new AppChannel(p.app), {
        peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
        // This computer's client says hello over the reversed connection; an inbound one needs nothing here.
        attach: (connection) =>
          connection.direction === 'inbound'
            ? Promise.resolve()
            : new Promise((resolve, reject) =>
                connection.open('mousse.hello').onEnd((reason) => (reason ? reject(new Error(reason)) : resolve()))
              ),
        name: () => 'Desk'
      })
      const asked = (op: string) =>
        p.written
          .filter((frame) => frame.type === FRAME_JSON)
          .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string; conn?: number })
          .filter((message) => message.op === op)
      const settle = () => new Promise((resolve) => setImmediate(resolve))
      // The helper announces an inbound connection once the caller's HELLO agreed what it carries.
      p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'in', grant: 1, both }))
      p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 1, label: 'mousse.rpc', class: 'interactive' }))
      await settle()
      void helper.dial('ab').catch(() => undefined)
      await settle()
      if (both) {
        expect(asked('stream.open')).toMatchObject([{ conn: 1, label: 'mousse.hello' }])
        expect(asked('dial')).toHaveLength(0)
      } else {
        expect(asked('stream.open')).toHaveLength(0)
        expect(asked('dial')).toMatchObject([{ identity: 'ab' }])
      }
    }
  })

  it('says its name and profile in hello, and keeps whether networking is paused', async () => {
    const p = pipe()
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: () => undefined },
      attach: async () => undefined,
      name: () => 'Desk',
      profile: () => 'profile-1'
    })
    const seen: Array<string | undefined> = []
    helper.onPaused((reason) => seen.push(reason))
    const hello = helper.hello()
    const asked = JSON.parse(p.written[0]!.body.toString('utf8'))
    // The app offers 1.2; a 1.1 helper answers with its own minor.
    expect(asked).toMatchObject({ op: 'hello', proto: [1, 2], name: 'Desk', profile: 'profile-1' })
    p.push(jsonFrame({ re: asked.id, proto: [1, 1], identity: 'ab', paused: 'journal' }))
    await hello
    expect(helper.speaks(1)).toBe(true)
    expect(helper.paused).toBe('journal')
    p.push(jsonFrame({ ev: 'net.resumed' }))
    p.push(jsonFrame({ ev: 'net.paused', reason: 'disk' }))
    expect(helper.paused).toBe('disk')
    expect(seen).toEqual(['journal', undefined, 'disk'])
  })

  it('closes both halves on unsubscribe so repeated subscribe/unsubscribe never leaks past the stream cap', async () => {
    const cap = engineLimits().appStreamsPerConnection
    // Wire two real AppChannel/EngineHelper stacks through a strict helper pair that enforces `STREAMS_PER_CONNECTION`
    // across both halves: a stream keeps its slot until BOTH sides send FIN (or either resets).
    const clientPipe = pipe()
    const hostPipe = pipe()
    const clientChannel = new AppChannel(clientPipe.app)
    const hostChannel = new AppChannel(hostPipe.app)
    let clientConn!: EngineConnection
    let hostConn!: EngineConnection
    new EngineHelper(clientChannel, {
      peers: { byIdentity: () => ({ node: 'host' as NodeId, grant: '1', endpoint: 'host' }) },
      attach: async (connection) => void (clientConn = connection),
      name: () => 'Client'
    })
    new EngineHelper(hostChannel, {
      peers: { byIdentity: () => ({ node: 'client' as NodeId, grant: '1', endpoint: 'client' }) },
      attach: async (connection) => void (hostConn = connection),
      name: () => 'Host'
    })
    clientPipe.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'host', dir: 'out' }))
    hostPipe.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'client', dir: 'in', grant: 1 }))

    const head = { epoch: 1, seq: 0 }
    const store = {
      head: () => head,
      cursor: () => head,
      snapshotReason: () => undefined,
      read: () => ({ records: [] }),
      openSnapshot: () => ({ target: head, next: () => ({ records: [], done: true }), close: () => undefined })
    }
    new EngineHost(hostConn, {
      caller: () => ({ node: 'client' as NodeId }) as never,
      name: () => 'Host',
      assertReadable: () => undefined,
      store
    } as never)
    const client = new EngineClient(clientConn, { store: store as never, verify: () => undefined })

    interface RelayStream {
      handle: number
      clientFin: boolean
      hostFin: boolean
    }
    const open = new Map<number, RelayStream>()
    let nextHandle = 1
    let clientRead = 0
    let hostRead = 0
    let streamLimitErrors = 0

    const releaseIfBothFin = (handle: number): void => {
      const s = open.get(handle)
      if (s && s.clientFin && s.hostFin) open.delete(handle)
    }
    const pump = (): void => {
      let progressed = true
      while (progressed) {
        progressed = false
        while (clientRead < clientPipe.written.length) {
          progressed = true
          const frame = clientPipe.written[clientRead++]!
          if (frame.type === FRAME_JSON) {
            const msg = JSON.parse(frame.body.toString('utf8')) as {
              id: number
              op: string
              label?: string
              class?: string
              handle?: number
            }
            if (msg.op === 'stream.open') {
              if (open.size >= cap) {
                streamLimitErrors += 1
                clientPipe.push(jsonFrame({ re: msg.id, error: 'stream_limit', reason: 'too many open streams' }))
              } else {
                const handle = nextHandle++
                open.set(handle, { handle, clientFin: false, hostFin: false })
                clientPipe.push(Buffer.concat([jsonFrame({ re: msg.id, handle }), creditFrame(handle, 256 * 1024)]))
                hostPipe.push(
                  jsonFrame({
                    ev: 'stream.incoming',
                    conn: 1,
                    handle,
                    label: msg.label,
                    class: msg.class
                  })
                )
              }
            } else if (msg.op === 'stream.reset' && typeof msg.handle === 'number') {
              if (open.delete(msg.handle)) {
                hostPipe.push(jsonFrame({ ev: 'stream.reset', handle: msg.handle, code: 'cancelled' }))
              }
            }
          } else if (frame.type === FRAME_DATA) {
            const handle = frame.body.readUInt32BE(0)
            const fin = (frame.body.readUInt8(4) & 1) === 1
            const payload = frame.body.subarray(5)
            const s = open.get(handle)
            if (s) {
              if (fin) s.clientFin = true
              hostPipe.push(dataFrame(handle, payload, fin))
              releaseIfBothFin(handle)
            }
          }
        }
        while (hostRead < hostPipe.written.length) {
          progressed = true
          const frame = hostPipe.written[hostRead++]!
          if (frame.type === FRAME_JSON) {
            const msg = JSON.parse(frame.body.toString('utf8')) as { id: number; op: string; handle?: number }
            if (msg.op === 'stream.accept' && typeof msg.handle === 'number') {
              hostPipe.push(Buffer.concat([jsonFrame({ re: msg.id }), creditFrame(msg.handle, 256 * 1024)]))
            } else if (msg.op === 'stream.reset' && typeof msg.handle === 'number') {
              if (open.delete(msg.handle)) {
                clientPipe.push(jsonFrame({ ev: 'stream.reset', handle: msg.handle, code: 'cancelled' }))
              }
            }
          } else if (frame.type === FRAME_DATA) {
            const handle = frame.body.readUInt32BE(0)
            const fin = (frame.body.readUInt8(4) & 1) === 1
            const payload = frame.body.subarray(5)
            const s = open.get(handle)
            if (s) {
              if (fin) s.hostFin = true
              clientPipe.push(dataFrame(handle, payload, fin))
              releaseIfBothFin(handle)
            }
          }
        }
      }
    }

    // The connection's hello first: the owner serves nothing before it. Its stream is then reset, so it holds no slot.
    const greeting = new Channel(clientConn.open('mousse.hello'))
    let greeted = false
    greeting.onMessage((message) => void (greeted ||= message.header.t === 'hello'))
    greeting.send({ t: 'hello', proto: 1, name: 'test', features: [] })
    for (let step = 0; step < 8 && !greeted; step += 1) {
      pump()
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(greeted).toBe(true)
    greeting.reset('cancelled')
    for (let step = 0; step < 8 && open.size > 0; step += 1) {
      pump()
      await new Promise((resolve) => setImmediate(resolve))
    }

    // Run well past `STREAMS_PER_CONNECTION` (32) subscribe → unsubscribe cycles.
    for (let i = 0; i < cap + 12; i += 1) {
      let caughtUp = false
      const sub = client.subscribe(`str_sub_${i}` as StreamId, {
        onRecord: () => undefined,
        onCaughtUp: () => void (caughtUp = true),
        onError: (code) => {
          throw new Error(`unexpected subscription error: ${code}`)
        }
      })
      for (let step = 0; step < 8 && !caughtUp; step += 1) {
        pump()
        await new Promise((resolve) => setImmediate(resolve))
      }
      expect(caughtUp).toBe(true)
      sub.close()
      for (let step = 0; step < 8 && open.size > 0; step += 1) {
        pump()
        await new Promise((resolve) => setImmediate(resolve))
      }
      expect(open.size).toBe(0)
    }
    expect(streamLimitErrors).toBe(0)
    // Verify AppChannel did not retain finished receiving entries on either side.
    expect((clientChannel as unknown as { receiving: Map<number, unknown> }).receiving.size).toBe(0)
    expect((hostChannel as unknown as { receiving: Map<number, unknown> }).receiving.size).toBe(0)
    clientChannel.close()
    hostChannel.close()
  })

  it('does not underflow stream slots when queued opens are reset, and shares the cap across both directions', async () => {
    const cap = engineLimits().appStreamsPerConnection
    const p = pipe()
    const channel = new AppChannel(p.app)
    let outbound!: EngineConnection
    let reverseInbound!: EngineConnection
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => {
        if (connection.reversed) reverseInbound = connection
        else outbound = connection
      },
      name: () => 'Desk'
    })
    const opens = () =>
      p.written
        .filter((frame) => frame.type === FRAME_JSON)
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string; handle?: number })
        .filter((message) => message.op === 'stream.open')

    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out', both: true }))
    // Fill half the connection's cap with reverse inbound streams from the peer.
    const half = Math.floor(cap / 2)
    for (let h = 1; h <= half; h += 1) {
      p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: h, label: 'mousse.rpc', class: 'interactive', grant: 1 }))
    }
    expect(reverseInbound).toBeDefined()
    // Fill the remaining slots with outbound streams, then queue 5 more past the shared cap.
    const liveOut: EngineStream[] = []
    for (let i = 0; i < cap - half; i += 1) liveOut.push(outbound.open('mousse.rpc', i < cap - half - engineLimits().appUserActionReserve ? 'projects.list' : ANSWER))
    expect(opens()).toHaveLength(cap - half)
    const queued: EngineStream[] = []
    for (let i = 0; i < 5; i += 1) queued.push(outbound.open('mousse.rpc'))
    expect(opens()).toHaveLength(cap - half)

    // Cancelling all 5 queued streams must NOT decrement live slots or trigger any new `stream.open`.
    for (const stream of queued) stream.reset('deadline_exceeded')
    const extra = outbound.open('mousse.rpc', ANSWER)
    expect(opens()).toHaveLength(cap - half)

    // Bind the in-flight outbound opens, then reset one: exactly one waiting stream (`extra`) starts.
    const inflight = opens()
    for (let i = 0; i < inflight.length; i += 1) p.push(jsonFrame({ re: inflight[i]!.id, handle: 100 + i }))
    await new Promise((resolve) => setImmediate(resolve))
    liveOut[0]!.reset('cancelled')
    expect(opens()).toHaveLength(cap - half + 1)
    expect(extra).toBeDefined()
    channel.close()
  })

  it('ends an open that finds no place on this side refused after the refused-stream wait; one a place frees for in time opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    const { appStreamsPerConnection: cap, refusedStreamWaitMs: wait } = engineLimits()
    const p = pipe()
    const channel = new AppChannel(p.app)
    let outbound!: EngineConnection
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => void (outbound = connection),
      name: () => 'Desk'
    })
    const opens = () =>
      p.written
        .filter((frame) => frame.type === FRAME_JSON)
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string })
        .filter((message) => message.op === 'stream.open')
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    // Every place taken by streams that stay open (a thread's subscription holds its place as long as it is read).
    const live = fillWithCalls(outbound)
    const ends = (stream: EngineStream) => {
      const seen: Array<string | undefined> = []
      stream.onEnd((reason) => seen.push(reason))
      return seen
    }
    const waiting = outbound.open('mousse.rpc', ANSWER)
    const waitingEnds = ends(waiting)
    vi.advanceTimersByTime(wait - 1)
    expect(waitingEnds).toEqual([])
    vi.advanceTimersByTime(1)
    // Refused for want of a place on this side, so a call over it tries again quietly and then says busy, naming this
    // computer; nothing was sent to the helper for it.
    expect(waitingEnds).toEqual(['refused_here'])
    expect(opens()).toHaveLength(cap)

    // One that gets a place before the wait ends opens there and is not ended later.
    const served = outbound.open('mousse.rpc', ANSWER)
    const servedEnds = ends(served)
    for (const open of opens()) p.push(jsonFrame({ re: open.id, handle: 100 + open.id }))
    await new Promise((resolve) => setImmediate(resolve))
    live[0]!.reset('cancelled')
    expect(opens()).toHaveLength(cap + 1)
    vi.advanceTimersByTime(wait * 2)
    expect(servedEnds).toEqual([])
    channel.close()
  })

  it('resets a stream the helper names after its open ran out of time here, so it holds no place on either computer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    const p = pipe()
    const channel = new AppChannel(p.app)
    let outbound!: EngineConnection
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => void (outbound = connection),
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    const opens = () =>
      p.written
        .filter((frame) => frame.type === FRAME_JSON)
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string })
        .filter((message) => message.op === 'stream.open')
    const late = outbound.open('mousse.rpc')
    const ended: Array<string | undefined> = []
    late.onEnd((reason) => ended.push(reason))
    vi.advanceTimersByTime(engineLimits().appRequestDeadlineMs)
    await new Promise((resolve) => setImmediate(resolve))
    expect(ended).toEqual(['deadline_exceeded'])
    // The helper answers after all: the stream it opened is reset, and the place here is free again.
    p.push(jsonFrame({ re: opens()[0]!.id, handle: 77 }))
    expect(resets(p.written)).toEqual([77])
    // An answer to an open still waited for is kept.
    const kept = outbound.open('mousse.rpc')
    p.push(jsonFrame({ re: opens()[1]!.id, handle: 78 }))
    await new Promise((resolve) => setImmediate(resolve))
    expect(resets(p.written)).toEqual([77])
    kept.reset('cancelled')
    channel.close()
  })

  it('opens a bot stream at once with every thread place taken, and a thread open never takes a bot place', () => {
    const { appStreamsPerConnection: cap, botStreamsPerConnection: botCap } = engineLimits()
    const p = pipe()
    const channel = new AppChannel(p.app)
    let outbound!: EngineConnection
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => void (outbound = connection),
      name: () => 'Desk'
    })
    const opens = () =>
      p.written
        .filter((frame) => frame.type === FRAME_JSON)
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { op: string; label?: string; class?: string })
        .filter((message) => message.op === 'stream.open')
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    // Every thread place taken, and one more thread open waiting.
    fillWithCalls(outbound, cap + 1)
    expect(opens()).toHaveLength(cap)
    // Bot chat, a bot call and a bot's browser view still go out at once; the view as bulk.
    outbound.open('mousse.botsub')
    outbound.open('mousse.botrpc', 'bots.chat.send')
    outbound.open('mousse.botview')
    expect(opens().slice(cap).map((open) => `${open.label} ${open.class}`)).toEqual([
      'mousse.botsub interactive',
      'mousse.botrpc interactive',
      'mousse.botview bulk'
    ])
    // The bot places fill on their own; a thread open still waits for a thread place.
    for (let i = 3; i <= botCap; i += 1) outbound.open('mousse.botsub')
    expect(opens().filter((open) => open.label === 'mousse.rpc')).toHaveLength(cap)
    expect(opens().filter((open) => open.label?.startsWith('mousse.bot'))).toHaveLength(botCap)
    channel.close()
  })

  it('keeps places for calls that subscriptions and tunnels never take, here and for the other computer\'s opens', async () => {
    const { appStreamsPerConnection: cap, appCallReserve: reserve } = engineLimits()
    const p = pipe()
    const channel = new AppChannel(p.app)
    let outbound!: EngineConnection
    let inbound!: EngineConnection
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => void (connection.direction === 'outbound' ? (outbound = connection) : (inbound = connection)),
      name: () => 'Desk'
    })
    const opens = () =>
      p.written
        .filter((frame) => frame.type === FRAME_JSON)
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string; label?: string })
        .filter((message) => message.op === 'stream.open')
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 1 }))
    // Threads, terminals and lists read from that computer, and an editor tunnel: as many as long-lived streams may hold.
    const lasting: EngineStream[] = []
    for (let i = 0; i < cap - reserve - 1; i += 1) lasting.push(outbound.open('mousse.sub'))
    lasting.push(outbound.open('mousse.tunnel'))
    // One more waits: the places left are the calls'.
    const waiting = outbound.open('mousse.sub')
    expect(opens()).toHaveLength(cap - reserve)
    // Every call still opens at once, as many as the reserve holds.
    const answers = engineLimits().appUserActionReserve
    const calls = Array.from({ length: reserve }, (_, i) => outbound.open('mousse.rpc', i < reserve - answers ? 'projects.list' : ANSWER))
    expect(opens().filter((open) => open.label === 'mousse.rpc')).toHaveLength(reserve)
    // The connection is full now: an answer waits ahead of the subscription, and the place a call frees goes to it.
    const queuedCall = outbound.open('mousse.rpc', ANSWER)
    expect(opens()).toHaveLength(cap)
    // The connection the other computer dialled here keeps its own places: its subscriptions stop short the same way.
    for (let handle = 500; handle < 500 + cap - reserve; handle += 1)
      p.push(jsonFrame({ ev: 'stream.incoming', conn: 2, handle, label: 'mousse.sub' }))
    expect(resets(p.written)).toEqual([])
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 2, handle: 900, label: 'mousse.sub' }))
    expect(resets(p.written)).toEqual([900])
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 2, handle: 901, label: 'mousse.rpc' }))
    expect(resets(p.written)).toEqual([900])
    expect(inbound).toBeDefined()
    for (const open of opens()) p.push(jsonFrame({ re: open.id, handle: 100 + open.id }))
    await new Promise((resolve) => setImmediate(resolve))
    calls[0]!.reset('cancelled')
    expect(opens()).toHaveLength(cap + 1)
    expect(opens().at(-1)!.label).toBe('mousse.rpc')
    p.push(jsonFrame({ re: opens().at(-1)!.id, handle: 999 }))
    await new Promise((resolve) => setImmediate(resolve))
    // A subscription let go does not hand its place to the subscription waiting while that would take an answers'
    // place; once the answers are done it does.
    lasting[0]!.reset('cancelled')
    expect(opens()).toHaveLength(cap + 1)
    calls.at(-1)!.reset('cancelled')
    queuedCall.reset('cancelled')
    expect(opens()).toHaveLength(cap + 2)
    expect(opens().at(-1)!.label).toBe('mousse.sub')
    waiting.reset('cancelled')
    channel.close()
  })

  it("keeps a connection's hello out of the call places: every one of them still opens beside it", () => {
    const { appStreamsPerConnection: cap, controlStreamsPerConnection: controlCap } = engineLimits()
    const p = pipe()
    const channel = new AppChannel(p.app)
    let outbound!: EngineConnection
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => void (outbound = connection),
      name: () => 'Desk'
    })
    const opens = () =>
      p.written
        .filter((frame) => frame.type === FRAME_JSON)
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { op: string; label?: string })
        .filter((message) => message.op === 'stream.open')
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    outbound.open('mousse.hello')
    fillWithCalls(outbound)
    expect(opens().filter((open) => open.label === 'mousse.rpc')).toHaveLength(cap)
    // The control places fill on their own and never take a call's.
    for (let i = 1; i <= controlCap; i += 1) outbound.open('mousse.hello')
    expect(opens().filter((open) => open.label === 'mousse.hello')).toHaveLength(controlCap)
    channel.close()
  })

  it('resets a closed subscription stream after linger if an older peer never sends FIN on unsubscribe', async () => {
    vi.useFakeTimers()
    try {
      const resetsSeen: Array<string | undefined> = []
      const endsSeen: number[] = []
      let onEndListener: ((reason?: string) => void) | undefined
      const stream: EngineStream = {
        label: 'mousse.sub',
        write: () => undefined,
        end: () => void endsSeen.push(1),
        reset: (reason) => void resetsSeen.push(reason),
        onData: () => undefined,
        onEnd: (listener) => void (onEndListener = listener)
      }
      const connection: EngineConnection = {
        id: '1',
        peer: 'node' as NodeId,
        direction: 'outbound',
        open: () => stream,
        onStream: () => undefined,
        onClose: () => undefined,
        close: () => undefined,
        isOpen: () => true
      }
      const client = new EngineClient(connection, {
        store: { cursor: () => ({ epoch: 1, seq: 0 }) } as never,
        verify: () => undefined
      })
      const sub = client.subscribe('str_old_peer' as StreamId, {
        onRecord: () => undefined,
        onCaughtUp: () => undefined,
        onError: () => undefined
      })
      sub.close()
      expect(endsSeen).toHaveLength(1)
      expect(resetsSeen).toEqual([])
      expect(onEndListener).toBeDefined()
      vi.advanceTimersByTime(engineLimits().tunnelCloseLingerMs)
      expect(resetsSeen).toEqual(['cancelled'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries attaching a live outbound connection after a transient hello failure and stops on conn.down', async () => {
    vi.useFakeTimers()
    try {
      const p = pipe()
      const channel = new AppChannel(p.app)
      let attempts = 0
      let attached: EngineConnection | undefined
      new EngineHelper(channel, {
        peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
        attach: async (connection) => {
          attempts += 1
          if (attempts < 3) throw new Error('hello timed out')
          attached = connection
        },
        name: () => 'Desk'
      })
      p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
      await Promise.resolve()
      expect(attempts).toBe(1)
      expect(attached).toBeUndefined()
      // First retry after 1s still fails; second retry after 2s succeeds while conn 1 stays up.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(attempts).toBe(2)
      expect(attached).toBeUndefined()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(attempts).toBe(3)
      expect(attached?.isOpen()).toBe(true)

      // If conn.down arrives while a retry is pending, the retry is cancelled cleanly.
      attempts = 0
      attached = undefined
      p.push(jsonFrame({ ev: 'conn.down', conn: 1, reason: 'closed' }))
      p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'out' }))
      await Promise.resolve()
      expect(attempts).toBe(1)
      p.push(jsonFrame({ ev: 'conn.down', conn: 2, reason: 'closed' }))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(attempts).toBe(1)
      channel.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a failed attach while another connection to the same computer still waits for its hello', async () => {
    vi.useFakeTimers()
    try {
      const p = pipe()
      const channel = new AppChannel(p.app)
      let attempts = 0
      new EngineHelper(channel, {
        peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
        attach: async () => {
          attempts += 1
          if (attempts === 1) throw new Error('hello timed out')
          // The second connection's hello never answers.
          if (attempts === 2) await new Promise(() => {})
        },
        name: () => 'Desk'
      })
      p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
      p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'out' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(attempts).toBe(2)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(attempts).toBe(3)
      channel.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a value sent with a message, read slower than it comes', () => {
  it('gives the helper no more credit for its stream while the disk is behind, and its share again once it caught up', async () => {
    const p = pipe()
    // A disk that is behind once the first bytes come: they wait in memory until `caughtUp`.
    let backlog = 0
    let caughtUp!: () => void
    const write = {
      write: (bytes: Uint8Array) => void (backlog += bytes.byteLength + 8 * 1024 * 1024),
      backlog: () => backlog,
      drained: () => new Promise<void>((resolve) => (caughtUp = () => ((backlog = 0), resolve()))),
      commit: async () => 0,
      abort: () => undefined
    }
    new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) =>
        void new EngineHost(connection, {
          caller: () => ({ node: 'node' as NodeId, grant: '1' }),
          revoked: () => new AbortController().signal,
          now: () => Date.now(),
          name: () => 'Owner',
          stagedWrite: () => write
        } as never),
      name: () => 'Desk'
    })
    const credit = () =>
      p.written.filter((frame) => frame.type === FRAME_CREDIT && frame.body.readUInt32BE(0) === 5).reduce((sum, frame) => sum + frame.body.readUInt32BE(4), 0)
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'in', grant: 1 }))
    // The connection's hello first: the owner serves nothing before it.
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 3, label: 'mousse.hello', class: 'control' }))
    p.push(dataFrame(3, encodeMessage({ t: 'hello', proto: 1, name: 'test', features: [] }), false))
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 5, label: 'mousse.put', class: 'bulk' }))
    await new Promise((resolve) => setImmediate(resolve))
    const share = credit()
    expect(share).toBeGreaterThan(0)
    const part = new Uint8Array(32 * 1024)
    const head = encodeMessage({ t: 'stage.put', stage: `stg_${'a'.repeat(32)}`, offset: 0, bytes: 3 * part.length }, [])
    p.push(dataFrame(5, head, false))
    // What the header used is given back: nothing waits for the disk yet.
    expect(credit()).toBe(share + head.byteLength)
    const given = credit()
    p.push(dataFrame(5, encodeMessage({ t: 'bytes' }, [part]), false))
    p.push(dataFrame(5, encodeMessage({ t: 'bytes' }, [part]), false))
    // Behind: what the helper had credit for still came, and it got none back.
    expect(credit()).toBe(given)
    caughtUp()
    await new Promise((resolve) => setImmediate(resolve))
    expect(credit()).toBeGreaterThan(given)
  })
})
