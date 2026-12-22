/**
 * An in-memory engine link for tests: one outbound connection on the calling computer and the inbound one it
 * reaches on the owner, with streams that carry bytes in order, a FIN or a reset, delivered on a later turn as a
 * network would. A reset drops what was written and not yet delivered, as a QUIC reset abandons unacknowledged data. Every message written is decoded and recorded, so a test can list what crossed.
 */
import type { NodeId } from '../../src/shared/net'
import { MessageReader, encodeMessage } from '../../src/mms/netEngine/session/frame'
import {
  Channel,
  type EngineConnection,
  type EngineLabel,
  type EngineStream
} from '../../src/mms/netEngine/session/transport'

export interface CrossedMessage {
  /** Which way it went: from the calling computer (`caller`) or from the owner. */
  from: 'caller' | 'owner'
  label: EngineLabel
  header: Record<string, unknown>
  /** The raw bytes of the message's parts. */
  parts: Uint8Array[]
}

type Event = { kind: 'data'; bytes: Uint8Array } | { kind: 'end'; reason?: string }

class FakeStream implements EngineStream {
  other!: FakeStream
  private readonly data: Array<(bytes: Uint8Array) => void> = []
  private readonly ends: Array<(reason?: string) => void> = []
  private readonly pending: Event[] = []
  private readonly reader = new MessageReader()
  private writable = true
  private ended = false
  /** Reset by this side: what it wrote and was not delivered yet is dropped. */
  private abandoned = false
  constructor(
    readonly label: EngineLabel,
    private readonly side: 'caller' | 'owner',
    private readonly crossed: CrossedMessage[]
  ) {}
  write(bytes: Uint8Array): void {
    if (!this.writable) throw new Error('written after its end')
    const copy = Uint8Array.from(bytes)
    for (const message of this.reader.push(copy))
      this.crossed.push({ from: this.side, label: this.label, header: message.header, parts: message.parts })
    setImmediate(() => {
      if (!this.abandoned) this.other.deliver({ kind: 'data', bytes: copy })
    })
  }
  done(): boolean {
    return !this.writable && this.ended
  }
  end(): void {
    if (!this.writable) return
    this.writable = false
    setImmediate(() => {
      if (!this.abandoned) this.other.deliver({ kind: 'end' })
    })
  }
  reset(reason = 'reset'): void {
    this.writable = false
    this.abandoned = true
    this.other.writable = false
    setImmediate(() => {
      this.other.deliver({ kind: 'end', reason })
      this.deliver({ kind: 'end', reason })
    })
  }
  onData(listener: (bytes: Uint8Array) => void): void {
    this.data.push(listener)
    this.flush()
  }
  onEnd(listener: (reason?: string) => void): void {
    this.ends.push(listener)
    this.flush()
  }
  deliver(event: Event): void {
    this.pending.push(event)
    this.flush()
  }
  private flush(): void {
    // Held until the reader listens, as bytes wait in a socket.
    if (!this.data.length) return
    for (const event of this.pending.splice(0)) {
      if (this.ended) return
      if (event.kind === 'data') for (const listener of this.data) listener(event.bytes)
      else {
        this.ended = true
        for (const listener of this.ends) listener(event.reason)
      }
    }
  }
}

class FakeConnection implements EngineConnection {
  other!: FakeConnection
  private readonly streamListeners: Array<(stream: EngineStream) => void> = []
  private readonly waiting: EngineStream[] = []
  private readonly closeListeners: Array<(reason: string) => void> = []
  private readonly streams: FakeStream[] = []
  private open_ = true
  constructor(
    readonly id: string,
    readonly peer: NodeId,
    readonly direction: 'inbound' | 'outbound',
    private readonly side: 'caller' | 'owner',
    private readonly crossed: CrossedMessage[],
    readonly grant?: string,
    readonly endpoint?: string
  ) {}
  open(label: EngineLabel): EngineStream {
    if (!this.open_) throw new Error('the connection is closed')
    const mine = new FakeStream(label, this.side, this.crossed)
    const theirs = new FakeStream(label, this.other.side, this.crossed)
    mine.other = theirs
    theirs.other = mine
    this.streams.push(mine)
    this.other.streams.push(theirs)
    setImmediate(() => this.other.arrive(theirs))
    return mine
  }
  private arrive(stream: EngineStream): void {
    if (!this.open_) return
    if (!this.streamListeners.length) this.waiting.push(stream)
    for (const listener of this.streamListeners) listener(stream)
  }
  onStream(listener: (stream: EngineStream) => void): void {
    this.streamListeners.push(listener)
    for (const stream of this.waiting.splice(0)) listener(stream)
  }
  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener)
  }
  close(reason: string): void {
    if (!this.open_) return
    this.open_ = false
    this.other.open_ = false
    for (const stream of this.streams) stream.reset(reason)
    setImmediate(() => {
      for (const listener of this.closeListeners) listener(reason)
      for (const listener of this.other.closeListeners) listener(reason)
    })
  }
  isOpen(): boolean {
    return this.open_
  }
  /** Its streams on `label` that still hold a place here: not ended both ways. */
  held(label: EngineLabel): number {
    return this.streams.filter((stream) => stream.label === label && !stream.done()).length
  }
}

let count = 0

/**
 * A link from the calling computer to the owner. `ownerOnCaller` is the caller's local id for the owner and
 * `callerOnOwner` the owner's for the caller; `grant` is what the owner reports up for the caller.
 */
export function fakeLink(options: {
  ownerOnCaller: NodeId
  callerOnOwner: NodeId
  grant: string
  /** The caller's endpoint, as the owner's inbound connection reports it. */
  endpoint: string
  /** The owner's endpoint, as the caller's outbound connection reports it; none by default. */
  ownerEndpoint?: string
  crossed?: CrossedMessage[]
}): { outbound: EngineConnection; inbound: EngineConnection; crossed: CrossedMessage[]; cut(reason?: string): void; held(label: EngineLabel): { caller: number; owner: number } } {
  const crossed = options.crossed ?? []
  const id = `link-${++count}`
  const outbound = new FakeConnection(id, options.ownerOnCaller, 'outbound', 'caller', crossed, undefined, options.ownerEndpoint)
  const inbound = new FakeConnection(
    id,
    options.callerOnOwner,
    'inbound',
    'owner',
    crossed,
    options.grant,
    options.endpoint
  )
  outbound.other = inbound
  inbound.other = outbound
  return {
    outbound,
    inbound,
    crossed,
    cut: (reason = 'link_lost') => outbound.close(reason),
    held: (label) => ({ caller: outbound.held(label), owner: inbound.held(label) })
  }
}

/**
 * Says a plain hello on `connection` (the calling side) and waits for the answer: the owner serves nothing else on a
 * connection before its hello is done (`EngineHost`'s gate).
 */
export function sayHello(connection: EngineConnection, name = 'test'): Promise<void> {
  const channel = new Channel(connection.open('mousse.hello'))
  return new Promise<void>((resolve, reject) => {
    channel.onMessage((message) => {
      if (message.header.t === 'hello') resolve()
      else reject(new Error(`hello refused: ${JSON.stringify(message.header)}`))
    })
    channel.onEnd((reason) => reject(new Error(`hello ended: ${reason ?? ''}`)))
    channel.send({ t: 'hello', proto: 1, name, features: [] })
  })
}

/** `sayHello` without waiting: streams opened after it wait at the owner until the hello is done. */
export function helloFirst(connection: EngineConnection): void {
  void sayHello(connection).catch(() => undefined)
}

/**
 * For a host built on a hand-made connection (`onStream` captured as `accept`): hands it a `mousse.hello` stream with a
 * plain hello, which opens its gate. What the host answers is dropped.
 */
export function acceptHello(accept: (stream: EngineStream) => void): void {
  let deliver: ((bytes: Uint8Array) => void) | undefined
  accept({
    label: 'mousse.hello',
    write: () => undefined,
    end: () => undefined,
    reset: () => undefined,
    ready: () => Promise.resolve(),
    onData: (listener: (bytes: Uint8Array) => void) => void (deliver = listener),
    onEnd: () => undefined
  } as unknown as EngineStream)
  deliver?.(encodeMessage({ t: 'hello', proto: 1, name: 'test', features: [] }))
}
