/**
 * Pictures on an engine stream (`src/mms/netEngine/session/viewFrames.ts`): packed into a head and parts under one
 * message each, put back together only whole, within the receiver's limits, and paced by the viewer's acks: a few on
 * their way on a fast link, one on a slow one, never more than a bounded few.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FramePacer, FrameAssembler, VIEW_MAX_IN_FLIGHT, ViewSender, sendFrame, type AssembledFrame } from '../../src/mms/netEngine/session/viewFrames'
import { encodeMessage, MessageReader, type EngineMessage } from '../../src/mms/netEngine/session/frame'

const PART = 16
const LIMITS = { maxParts: 4, maxBytes: 4 * PART }

/** The messages `sendFrame` writes, as they come off a stream. */
function sent(bytes: Uint8Array, at = 1): EngineMessage[] {
  const out: EngineMessage[] = []
  const reader = new MessageReader()
  sendFrame({ send: (header, parts) => void out.push(...reader.push(encodeMessage(header, parts))) }, bytes, { head: (pieces) => ({ t: 'head', at, pieces }), part: { t: 'part' } }, PART)
  return out
}

/** What an assembler gives for each message, as the receiver reads them. */
function receive(assembler: FrameAssembler<number>, messages: EngineMessage[]): Array<AssembledFrame<number>> {
  const whole: Array<AssembledFrame<number>> = []
  for (const message of messages) {
    const frame = message.header.t === 'head' ? assembler.start(message.header.at as number, message.header.pieces as number, message.parts[0]) : assembler.push(message.parts[0])
    if (frame) whole.push(frame)
  }
  return whole
}

const bytesOf = (length: number, fill = 7) => Buffer.alloc(length, fill)

describe('a picture sent in parts', () => {
  // Sizes around the part size: none, one byte, exactly one part, one over, and the receiver's most.
  it.each([
    [0, 1],
    [1, 1],
    [PART, 1],
    [PART + 1, 2],
    [4 * PART, 4]
  ])('of %i bytes crosses in %i message(s), each under the part size, and comes out whole', (length, messages) => {
    const picture = Buffer.from(Array.from({ length }, (_, at) => at % 251))
    const wire = sent(picture)
    expect(wire).toHaveLength(messages)
    expect(wire[0]!.header).toMatchObject({ t: 'head', pieces: messages })
    expect(wire.every((message) => message.parts.length === 1 && message.parts[0]!.byteLength <= PART)).toBe(true)
    const whole = receive(new FrameAssembler(LIMITS), wire)
    expect(whole).toHaveLength(1)
    expect(whole[0]!.meta).toBe(1)
    expect(Buffer.compare(whole[0]!.bytes, picture)).toBe(0)
  })
})

describe('a picture that is not whole', () => {
  it('is dropped when the next head comes before its last part, and the next picture comes out alone', () => {
    const first = sent(bytesOf(3 * PART, 1), 1)
    const second = sent(bytesOf(2 * PART, 2), 2)
    const whole = receive(new FrameAssembler(LIMITS), [...first.slice(0, 2), ...second])
    expect(whole.map((frame) => frame.meta)).toEqual([2])
    expect(whole[0]!.bytes.equals(bytesOf(2 * PART, 2))).toBe(true)
  })

  it('is dropped on reset, and its parts still to come complete nothing', () => {
    const assembler = new FrameAssembler<number>(LIMITS)
    const wire = sent(bytesOf(3 * PART), 1)
    expect(receive(assembler, wire.slice(0, 2))).toEqual([])
    expect(assembler.assembling).toBe(true)
    assembler.reset()
    expect(assembler.assembling).toBe(false)
    expect(receive(assembler, wire.slice(2))).toEqual([])
  })

  // A message with no binary part is not an empty part: the picture it belongs to is dropped, with its parts to come.
  it.each([
    ['its only part', 1],
    ['its first of three', 3]
  ])('is dropped when its head comes without %s', (_case, pieces) => {
    const assembler = new FrameAssembler<number>(LIMITS)
    expect(assembler.start(1, pieces, undefined)).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(receive(assembler, sent(bytesOf(3 * PART)).slice(1))).toEqual([])
  })

  it('is dropped when one of its parts comes without its bytes, and the parts after it complete nothing', () => {
    const assembler = new FrameAssembler<number>(LIMITS)
    const wire = sent(bytesOf(3 * PART), 1)
    expect(receive(assembler, wire.slice(0, 2))).toEqual([])
    expect(assembler.push(undefined)).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(receive(assembler, wire.slice(2))).toEqual([])
  })

  it('ignores a part with no picture in progress', () => {
    const assembler = new FrameAssembler<number>(LIMITS)
    expect(assembler.push(bytesOf(PART))).toBeUndefined()
    expect(receive(assembler, sent(bytesOf(PART), 3)).map((frame) => frame.meta)).toEqual([3])
  })
})

describe('a picture past the receiver’s limits', () => {
  // What a head may say: too many parts, none, or not a count. The parts that follow complete nothing either.
  it.each([
    ['more parts than the most', LIMITS.maxParts + 1],
    ['no parts', 0],
    ['a fraction of parts', 1.5],
    ['fewer than none', -1]
  ])('is dropped when its head says %s', (_case, pieces) => {
    const assembler = new FrameAssembler<number>(LIMITS)
    expect(assembler.start(1, pieces, bytesOf(1))).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(assembler.push(bytesOf(1))).toBeUndefined()
  })

  it('is dropped once its parts go over the most bytes, and the rest of its parts complete nothing', () => {
    const assembler = new FrameAssembler<number>({ maxParts: 4, maxBytes: 2 * PART })
    // Parts larger than the sender's usual size, so three of them pass the byte limit before the last.
    const big = bytesOf(PART + 1)
    expect(assembler.start(1, 3, big)).toBeUndefined()
    expect(assembler.push(big)).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(assembler.push(big)).toBeUndefined()
    // A picture within the limit after it comes out.
    expect(receive(assembler, sent(bytesOf(2 * PART), 2)).map((frame) => frame.meta)).toEqual([2])
  })
})

describe('pictures paced by the viewer’s acks', () => {
  afterEach(() => vi.useRealTimers())

  /** A pacer at 30 a second (33 ms apart) on a clock the test moves. */
  function paced(options: { maxInFlight?: number; ackTimeoutMs?: number } = {}) {
    let now = 1_000
    const pacer = new FramePacer({ fps: 30, now: () => now, ...options })
    let n = 0
    const send = () => { pacer.sent(++n); return n }
    const ack = (sent: number, afterMs = 0) => { now += afterMs; pacer.acked(sent) }
    /** One picture alone, then two side by side, the second waiting `waited` ms behind the first. */
    const learn = (rtt: number, waited = 0) => {
      ack(send(), rtt)
      const first = send()
      const second = send()
      ack(first, rtt)
      ack(second, waited)
    }
    /** `times` more pairs side by side, each second one waiting `waited` ms. */
    const pairs = (rtt: number, waited: number, times: number) => {
      for (let i = 0; i < times; i += 1) {
        const first = send()
        const second = send()
        ack(first, rtt)
        ack(second, waited)
      }
    }
    return { pacer, send, ack, learn, pairs, advance: (ms: number) => { now += ms } }
  }

  const ready = async (pacer: FramePacer): Promise<boolean> => {
    let done = false
    void pacer.ready().then(() => { done = true })
    await Promise.resolve()
    await Promise.resolve()
    return done
  }

  it('sends the first picture alone and the next two side by side, then one more at once for each that hardly waited, up to what the round trip holds at the view’s rate', async () => {
    const { pacer, send, ack, pairs } = paced()
    expect(pacer.window).toBe(1)
    ack(send(), 100)
    // The second and third go side by side, to learn the link.
    expect(pacer.window).toBe(2)
    const second = send()
    const third = send()
    expect(await ready(pacer)).toBe(false)
    ack(second, 100)
    ack(third)
    // The third hardly waited: two at once.
    expect(pacer.window).toBe(2)
    // 100 ms there and back at 30 a second holds three pictures, and one more goes: two more that hardly wait get there.
    pairs(100, 0, 1)
    expect(pacer.window).toBe(3)
    pairs(100, 0, 5)
    expect(pacer.window).toBe(4)
    for (let i = 0; i < 4; i += 1) {
      expect(await ready(pacer)).toBe(true)
      send()
    }
    expect(await ready(pacer)).toBe(false)
    // A short trip still keeps two on their way; a very long one is held to the bound.
    const lan = paced()
    lan.learn(1)
    lan.pairs(1, 0, 5)
    expect(lan.pacer.window).toBe(2)
    const far = paced()
    far.learn(1_500)
    far.pairs(1_500, 0, 10)
    expect(far.pacer.window).toBe(VIEW_MAX_IN_FLIGHT)
  })

  it('sends one fewer at once while pictures wait behind each other for over half an interval, down to one, and probes now and then until they no longer do', () => {
    const { pacer, send, ack, learn, pairs } = paced()
    learn(40)
    pairs(40, 0, 1)
    expect([pacer.slowLink, pacer.window]).toEqual([false, 3])
    // A picture that waits a little behind another (10 ms, over a quarter of the 33 ms interval) changes nothing.
    pairs(40, 10, 1)
    expect(pacer.window).toBe(3)
    // The link no longer carries the rate: pictures sent beside another wait 60 ms behind it. One fewer each time.
    pairs(40, 60, 1)
    expect(pacer.window).toBe(2)
    pairs(40, 60, 1)
    expect([pacer.slowLink, pacer.window]).toEqual([true, 1])
    // One at a time: pictures acked alone say nothing of the link, until one in eight goes beside another.
    for (let i = 0; i < 7; i += 1) {
      ack(send(), 40)
      expect(pacer.window).toBe(1)
    }
    ack(send(), 40)
    expect(pacer.window).toBe(2)
    // That probe waited too long: still slow, and the next probe is eight pictures away.
    const a = send()
    const b = send()
    ack(a, 40)
    ack(b, 30)
    expect([pacer.slowLink, pacer.window]).toEqual([true, 1])
    for (let i = 0; i < 8; i += 1) ack(send(), 40)
    // This one hardly waits: fast again.
    const c = send()
    const d = send()
    ack(c, 40)
    ack(d, 2)
    expect(pacer.slowLink).toBe(false)
    expect(pacer.window).toBeGreaterThan(1)
  })

  it('frees a picture never acked after the timeout and counts the link as slow; a late or unknown ack changes nothing', async () => {
    vi.useFakeTimers()
    const { pacer, learn, send } = paced({ ackTimeoutMs: 500 })
    learn(10)
    const waiting = send()
    send()
    expect([pacer.pending, pacer.slowLink]).toEqual([2, false])
    vi.advanceTimersByTime(500)
    expect([pacer.pending, pacer.window]).toEqual([0, 1])
    pacer.acked(waiting)
    pacer.acked(999)
    expect([pacer.pending, pacer.window]).toEqual([0, 1])
  })

  it('lets every waiting sender go when the view ends, and remembers nothing', async () => {
    const { pacer, send } = paced()
    send()
    let released = false
    void pacer.ready().then(() => { released = true })
    pacer.close()
    await Promise.resolve()
    expect(released).toBe(true)
    expect(pacer.pending).toBe(0)
    expect(await ready(pacer)).toBe(true)
  })

  it('numbers each picture in its head; an older viewer that never acks is held only by the stream’s own credit', async () => {
    const heads: Array<Record<string, unknown>> = []
    let room = 0
    const channel = { send: (header: Record<string, unknown>) => void heads.push(header), drained: async () => { room += 1 } }
    const old = new ViewSender(channel, PART)
    await old.picture(new Uint8Array(40), (pieces, n) => ({ t: 'head', pieces, n }), { t: 'part' })
    await old.picture(new Uint8Array(4), (pieces, n) => ({ t: 'head', pieces, n }), { t: 'part' })
    expect(heads.filter((header) => header.t === 'head')).toEqual([{ t: 'head', pieces: 3, n: 1 }, { t: 'head', pieces: 1, n: 2 }])
    expect([old.paced, room]).toEqual([false, 2])
    // A viewer that acks: its first picture goes alone, and the next may go once it is acked.
    const sender = new ViewSender(channel, PART)
    sender.pace(30)
    let first = false
    void sender.picture(new Uint8Array(4), (pieces, n) => ({ t: 'head', pieces, n }), { t: 'part' }).then(() => { first = true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(first).toBe(false)
    sender.ack('1')
    sender.ack(1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(first).toBe(true)
    sender.close()
  })
})
