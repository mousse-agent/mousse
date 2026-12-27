/**
 * The app's end of the helper channel (design §2): what it writes under the helper's credit, in what order, and
 * what closes it.
 */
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
import { EngineHelper, classOf, isDirectClient } from '../../src/mms/netEngine/helper/connections'
import { engineLimits, HELPER_READ_AHEAD_BYTES } from '../../src/mms/netEngine/limits'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { encodeMessage } from '../../src/mms/netEngine/session/frame'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { Channel, type EngineConnection, type EngineStream } from '../../src/mms/netEngine/session/transport'
import type { NodeId } from '../../src/shared/net'
import { translateNetError } from '../../src/mms/bridge/routed/computerErrors'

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
})

describe('the helper, as the app sees it', () => {
  it('keeps relay checks for inbound-only LAN, SSH and tunnel paths', () => {
    expect(isDirectClient({ direction: 'inbound', route: { kind: 'tcp', class: 'lan' } })).toBe(false)
    expect(isDirectClient({ direction: 'outbound', route: { kind: 'ssh', class: 'ssh' } })).toBe(false)
    expect(isDirectClient({ direction: 'outbound', route: { kind: 'ws', class: 'tunnel' } })).toBe(false)
  })

  it.each(['withdrawal', 'conn.down'])('signals a LAN callback after hello and handles %s', async end => {
    const p = pipe()
    const node = 'account' as NodeId
    let accept!: () => void
    const hello = new Promise<void>(resolve => { accept = resolve })
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: endpoint => ({ node, endpoint, grant: '2' }) },
      attach: connection => connection.direction === 'outbound' ? hello : Promise.resolve(),
      name: () => 'Desk'
    })
    helper.info = { proto: [1, 2], features: ['path-callback'] }
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 2, both: true,
      route: { kind: 'tcp', class: 'lan' } }))
    expect(helper.callBack('ab', node)).toBe(2)
    expect(p.written).toHaveLength(0)
    accept()
    await hello
    if (end === 'withdrawal') helper.dropCallBack('ab')
    else p.push(jsonFrame({ ev: 'conn.down', conn: 2 }))
    const signals = p.written.map(frame => JSON.parse(frame.body.toString('utf8')))
    expect(signals).toEqual((end === 'withdrawal' ? [true, false] : [true]).map(ready => expect.objectContaining({ op: 'path.callback', conn: 2, ready })))
    for (const signal of signals) p.push(jsonFrame({ re: signal.id, ready: signal.ready }))
  })

  // An Allow: the call that checks it (`served`) still runs as this computer starts to use the other one.
  it.each([true, false])('a cut call back is tried again when this computer uses the other one by then: %s', async uses => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    const p = pipe()
    const node = 'account' as NodeId
    const calls: Array<(error?: Error) => void> = []
    let used = false
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: endpoint => ({ node, endpoint, grant: '2', uses: used }) },
      attach: connection => connection.direction === 'inbound' ? Promise.resolve()
        : new Promise((resolve, reject) => calls.push(error => (error ? reject(error) : resolve()))),
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 2, both: true }))
    const served = helper.served('ab', node)
    used = uses
    // The dial joins the call that runs.
    if (uses) await expect(helper.dial('ab', node)).resolves.toEqual({ conn: 2, already: true })
    expect(calls).toHaveLength(1)
    calls[0]!(new Error('cut'))
    expect(await served).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls).toHaveLength(uses ? 2 : 1)
  })

  it('passes a restored preference to the first outbound session without a reopen event', async () => {
    const p = pipe()
    const attached: EngineConnection[] = []
    const node = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: endpoint => ({ node, endpoint, grant: '2' }) },
      attach: async connection => { attached.push(connection) },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 2, both: true }))
    expect(helper.callBack('ab', node)).toBe(2)
    const restoring = helper.dial('ab', node, 'automatic')
    const request = JSON.parse(p.written[0]!.body.toString('utf8'))
    expect(request.op).toBe('dial')
    p.push(jsonFrame({ ev: 'conn.up', conn: 3, identity: 'ab', dir: 'out', selectedPath: true }))
    p.push(jsonFrame({ re: request.id, conn: 3 }))
    await restoring
    expect(attached.find(connection => connection.id === '3')).toMatchObject({ peer: node, selectedPath: true })
  })

  it.each([true, false])('selects LAN for the callback pairing with conn.up first %s', async early => {
    const p = pipe()
    const account = 'account' as NodeId
    const attached: NodeId[] = []
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: (endpoint, grant, requested) => ({
        node: requested ?? (grant ? account : 'direct' as NodeId), grant: '2', endpoint
      }) },
      attach: async connection => { attached.push(connection.peer) },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 2, both: true }))
    expect(helper.callBack('ab', account)).toBe(2)
    const dial = helper.dial('ab', account, { way: 'lan' })
    const request = JSON.parse(p.written[0]!.body.toString('utf8'))
    expect(request).toMatchObject({ op: 'path.try', identity: 'ab', activate: true, way: 'lan' })
    const up = () => p.push(jsonFrame({ ev: 'conn.up', conn: 3, identity: 'ab', dir: 'out' }))
    if (early) up()
    p.push(jsonFrame({ re: request.id, conn: 3 }))
    await dial
    if (!early) up()
    expect(attached).toEqual([account, account, account])
  })

  it('moves a live owner onto a fresh dial even without a path.reopen event', async () => {
    const p = pipe()
    const attached: EngineConnection[] = []
    const direct = 'direct' as NodeId
    const account = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: {
        hasAlternates: () => true,
        byIdentity: (endpoint, _grant, requested) => ({ node: requested ?? direct, grant: '1', endpoint })
      },
      attach: async connection => { attached.push(connection) },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 10, identity: 'ab', dir: 'out' }))
    const dial = helper.dial('ab', account)
    const request = JSON.parse(p.written[0]!.body.toString('utf8'))
    p.push(jsonFrame({ ev: 'conn.up', conn: 11, identity: 'ab', dir: 'out' }))
    p.push(jsonFrame({ re: request.id, conn: 11, already: false }))
    await dial
    expect(attached.filter(c => c.id === '11').map(c => c.peer).sort()).toEqual([account, direct])
  })

  it('keeps both pairings attached across reuse and renewal of one helper connection', async () => {
    const p = pipe()
    const attached: EngineConnection[] = []
    const direct = 'direct' as NodeId
    const account = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: {
        hasAlternates: () => true,
        byIdentity: (endpoint, _grant, requested) => ({ node: requested ?? direct, grant: '1', endpoint })
      },
      attach: async connection => { attached.push(connection) },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 10, identity: 'ab', dir: 'out' }))
    const dial = helper.dial('ab', account)
    const request = JSON.parse(p.written[0]!.body.toString('utf8'))
    p.push(jsonFrame({ re: request.id, conn: 10, already: true }))
    await dial
    expect(attached.map(c => c.peer)).toEqual([direct, account])
    p.push(jsonFrame({ ev: 'conn.up', conn: 11, identity: 'ab', dir: 'out' }))
    p.push(jsonFrame({ ev: 'path.reopen', identity: 'ab', conn: 11, from: 10 }))
    p.push(jsonFrame({ ev: 'conn.down', conn: 10, reason: 'PATH_REPLACED' }))
    expect(attached.filter(c => c.isOpen()).map(c => [c.id, c.peer])).toEqual([['11', direct], ['11', account]])
  })

  it('retains the account pairing on a helper-initiated renewal', async () => {
    const p = pipe()
    const attached: NodeId[] = []
    const account = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: {
        hasAlternates: () => true,
        byIdentity: (endpoint, _grant, requested) => ({ node: requested ?? 'direct' as NodeId, grant: '1', endpoint })
      },
      attach: async connection => { attached.push(connection.peer) },
      name: () => 'Desk'
    })
    const dial = helper.dial('ab', account)
    const request = JSON.parse(p.written[0]!.body.toString('utf8'))
    p.push(jsonFrame({ re: request.id, conn: 10 }))
    await dial
    p.push(jsonFrame({ ev: 'conn.up', conn: 10, identity: 'ab', dir: 'out' }))
    p.push(jsonFrame({ ev: 'conn.up', conn: 11, identity: 'ab', dir: 'out' }))
    p.push(jsonFrame({ ev: 'path.reopen', identity: 'ab', conn: 11, from: 10 }))
    expect(attached).toEqual([account, account])
  })

  it('calls back on the pairing identified by the inbound grant', async () => {
    const p = pipe()
    const attached: NodeId[] = []
    const direct = 'direct' as NodeId
    const account = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: (endpoint, grant, requested) => ({
        node: grant === '2' ? account : requested ?? direct, grant: grant ?? '1', endpoint
      }) },
      attach: async connection => { attached.push(connection.peer) },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 2, both: true }))
    expect(helper.callBack('ab', direct)).toBeUndefined()
    expect(helper.callBack('ab', account)).toBe(2)
    expect(attached).toEqual([account, account])
  })

  it('never calls back on a relay’s bulk companion, whose dialler refuses every stream there', () => {
    const p = pipe()
    const attached: string[] = []
    const node = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: (endpoint) => ({ node, endpoint, grant: '2' }) },
      attach: async (connection) => void attached.push(`${connection.id} ${connection.direction}`),
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'in', grant: 2, both: true, route: { kind: 'relay', class: 'relay_bulk' } }))
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 2, handle: 7, label: 'mousse.rpc', class: 'bulk' }))
    expect(helper.callBack('ab', node)).toBeUndefined()
    expect(attached).toEqual(['2 inbound'])
  })

  it.each([false, true])('attaches the requested pairing by connection number, event first %s', async (early) => {
    const p = pipe()
    const attached: NodeId[] = []
    const direct = 'direct' as NodeId
    const account = 'account' as NodeId
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: (endpoint, _grant, requested) => ({ node: requested ?? direct, grant: '1', endpoint }) },
      attach: async connection => { attached.push(connection.peer) },
      name: () => 'Desk'
    })
    const dial = helper.dial('ab', account)
    const request = JSON.parse(p.written[0]!.body.toString('utf8'))
    const up = () => p.push(jsonFrame({ ev: 'conn.up', conn: 2, identity: 'ab', dir: 'out' }))
    if (early) up()
    p.push(jsonFrame({ re: request.id, conn: 2 }))
    await dial
    if (!early) up()
    p.push(jsonFrame({ ev: 'conn.up', conn: 3, identity: 'ab', dir: 'out' }))
    expect(attached).toEqual([account, direct])
  })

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

  it('uses a computer that connects before the helper answers hello only once it knows its own identity', async () => {
    const p = pipe()
    const attached: Array<{ conn: string; identity: unknown }> = []
    const helper: EngineHelper = new EngineHelper(new AppChannel(p.app), {
      peers: { byIdentity: (endpoint) => ({ node: 'node' as NodeId, grant: '1', endpoint }) },
      attach: async (connection) => void attached.push({ conn: connection.id, identity: helper.info.identity }),
      name: () => 'Desk'
    })
    const heard: unknown[] = []
    helper.onEvent((event) => heard.push(event.conn))
    const up = (conn: number) => p.push(jsonFrame({ ev: 'conn.up', conn, identity: 'ab', dir: 'in', grant: 1 }))
    const hello = helper.hello()
    up(1)
    up(2)
    p.push(jsonFrame({ ev: 'conn.down', conn: 2 }))
    expect(attached).toEqual([])
    const { id } = JSON.parse(p.written[0]!.body.toString('utf8')) as { id: number }
    // In one piece with the answer, as the helper may write them.
    p.push(Buffer.concat([
      jsonFrame({ re: id, proto: [1, 2], identity: 'cd' }),
      jsonFrame({ ev: 'conn.up', conn: 3, identity: 'ab', dir: 'in', grant: 1 })
    ]))
    await hello
    expect(attached.map((each) => each.identity)).toEqual(['cd', 'cd', 'cd'])
    expect(attached.map((each) => each.conn)).toEqual(['1', '2', '3'])
    expect(heard).toEqual([1, 2, 2, 3])
    expect(helper.holds('ab', 'in')).toBe(true)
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
    expect(helper.ready()).toBe(true)
    expect(helper.paused).toBe('journal')
    p.push(jsonFrame({ ev: 'net.resumed' }))
    p.push(jsonFrame({ ev: 'net.paused', reason: 'disk' }))
    expect(helper.paused).toBe('disk')
    expect(seen).toEqual(['journal', undefined, 'disk'])
  })

  it('closes both halves of a view that ends, so opening and closing one again and again never leaks past the stream cap', async () => {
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

    new EngineHost(hostConn, {
      gate: () => undefined,
      allowed: () => ({ level: 'full', isMe: true }),
      check: () => undefined,
      caller: () => ({ node: 'client' as NodeId }) as never,
      name: () => 'Host',
      view: async (_caller: unknown, channel: Channel) => {
        // As a view's stream does: it ends its half when the device ended the other.
        channel.onEnd(() => channel.end())
        channel.send({ t: 'batch', run: 'r', seq: 0, full: true }, [Buffer.from('{}')])
      }
    } as never)
    const client = new EngineClient(clientConn, {})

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

    // Run well past `STREAMS_PER_CONNECTION` views, one after another.
    for (let i = 0; i < cap + 12; i += 1) {
      let caughtUp = false
      const sub = client.view({ kind: 'thread', threadId: `t${i}` }, {
        after: () => undefined,
        batch: () => void (caughtUp = true),
        notice: () => undefined,
        ended: (error) => {
          throw new Error(`unexpected end of the view: ${error.code}`)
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

  it('tries a call again when the helper has no place for its stream, then says busy, never offline', async () => {
    const p = pipe()
    let opens = 0
    const app: AppPipe = {
      ...p.app,
      write: (bytes) => {
        const from = p.written.length
        p.app.write(bytes)
        for (const frame of p.written.slice(from)) {
          const message = frame.type === FRAME_JSON ? (JSON.parse(frame.body.toString('utf8')) as { id: number; op: string }) : undefined
          if (message?.op !== 'stream.open') continue
          opens += 1
          queueMicrotask(() => p.push(jsonFrame({ re: message.id, error: 'stream_limit', reason: 'too many open streams' })))
        }
        return true
      }
    }
    let outbound!: EngineConnection
    const channel = new AppChannel(app)
    onTestFinished(() => channel.close())
    new EngineHelper(channel, {
      peers: { byIdentity: () => ({ node: 'node' as NodeId, grant: '1', endpoint: 'ab' }) },
      attach: async (connection) => void (outbound = connection),
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    const failed = await new EngineClient(outbound, {}).rpc('threads.list', {}, { id: 'rpc_1' as never, deadlineMs: engineLimits().refusedStreamWaitMs + 500 }).catch((error: unknown) => error)
    expect(translateNetError(failed, 'The laptop')).toMatchObject({ code: 'rate_limited' })
    expect(opens).toBeGreaterThan(1)
    expect(outbound.isOpen()).toBe(true)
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
    const bots = () => opens().filter((open) => open.label?.startsWith('mousse.bot'))
    // Chats being read stop short of a quarter of them, so a call to a bot always finds one.
    const lasting = botCap - botCap / 4
    for (let i = 2; i <= lasting; i += 1) outbound.open('mousse.botsub')
    expect(bots()).toHaveLength(lasting + 1)
    for (let i = 1; i <= botCap / 4; i += 1) outbound.open('mousse.botrpc', 'bots.chat.send')
    expect(bots().filter((open) => open.label === 'mousse.botrpc')).toHaveLength(botCap / 4)
    expect(bots()).toHaveLength(botCap)
    expect(opens().filter((open) => open.label === 'mousse.rpc')).toHaveLength(cap)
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

  it('says so when something that stays open finds no place, and gives it the place that is given up for it', async () => {
    const { appStreamsPerConnection: cap, appCallReserve: reserve, botStreamsPerConnection: botCap } = engineLimits()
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
        .map((frame) => JSON.parse(frame.body.toString('utf8')) as { id: number; op: string; label?: string })
        .filter((message) => message.op === 'stream.open')
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'out' }))
    const views = Array.from({ length: cap - reserve }, () => outbound.open('mousse.sub'))
    for (const open of opens()) p.push(jsonFrame({ re: open.id, handle: 100 + open.id }))
    await new Promise((resolve) => setImmediate(resolve))
    let asked = 0
    outbound.onFull = () => {
      asked += 1
      views.shift()!.reset('cancelled')
    }
    // A bot's streams have places of their own, and a call has the ones kept for calls: neither asks for a view's.
    for (let i = 0; i <= botCap; i += 1) outbound.open('mousse.botsub')
    outbound.open('mousse.rpc', 'projects.list')
    expect(asked).toBe(0)
    outbound.open('mousse.tunnel')
    expect(asked).toBe(1)
    expect(opens().at(-1)!.label).toBe('mousse.tunnel')
    channel.close()
  })

  it('sends what opening a thread reads beside its view ahead of pictures and files', () => {
    expect(classOf('mousse.rpc', 'routed.thread.snapshot', { threadId: 't1', transcript: false })).toBe('interactive')
    expect(classOf('mousse.rpc', 'routed.thread.snapshot', { threadId: 't1' })).toBe('bulk')
    expect(classOf('mousse.rpc', 'routed.thread.messageImage', { threadId: 't1' })).toBe('bulk')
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
      const client = new EngineClient(connection, {})
      const sub = client.view({ kind: 'lists' }, {
        after: () => undefined,
        batch: () => undefined,
        notice: () => undefined,
        ended: () => undefined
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
          gate: () => undefined,
          allowed: () => ({ level: 'full', isMe: true }),
          check: () => undefined,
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

  it('keeps an inbound connection with no conn.up grant unattached until a valid granted stream matches the peer', async () => {
    const p = pipe()
    let known: { node: NodeId; grant: string; endpoint: string } | undefined
    const attached: Array<{ grant?: string; role?: string; streams: string[] }> = []
    const helper = new EngineHelper(new AppChannel(p.app), {
      peers: {
        byIdentity: (identity, grant) =>
          known && known.endpoint === identity && (grant === undefined || known.grant === grant) ? known : undefined
      },
      attach: async (connection) => {
        const seen = { grant: connection.grant, role: connection.role, streams: [] as string[] }
        attached.push(seen)
        connection.onStream((stream) => seen.streams.push(stream.label))
      },
      name: () => 'Desk'
    })
    p.push(jsonFrame({ ev: 'conn.up', conn: 1, identity: 'ab', dir: 'in' }))
    // Ungranted or unknown-label streams on an ungranted connection are refused and never attach it.
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 1, label: 'mousse.rpc', class: 'interactive' }))
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 2, label: 'mousse.unknown', class: 'interactive', grant: 7, role: 'view' }))
    // Valid granted stream arriving before the peer row is saved waits until claim.
    p.push(jsonFrame({ ev: 'stream.incoming', conn: 1, handle: 3, label: 'mousse.hello', class: 'interactive', grant: 7, role: 'view' }))
    await new Promise((resolve) => setImmediate(resolve))
    expect(resets(p.written)).toEqual([1, 2])
    expect(attached).toEqual([])
    known = { node: 'node' as NodeId, grant: '9', endpoint: 'ab' }
    helper.claim('ab')
    expect(attached).toEqual([])
    known = { node: 'node' as NodeId, grant: '7', endpoint: 'ab' }
    helper.claim('ab')
    await new Promise((resolve) => setImmediate(resolve))
    expect(attached).toEqual([{ grant: '7', role: 'view', streams: ['mousse.hello'] }])
  })
})
